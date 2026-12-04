/**
 * Shaky-connection collaboration: idempotent mutation replays, one CRDT
 * field, ephemeral presence, and reconnect backoff.
 */

import { TripleClient, reconnectDelay, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { defineRegistry } from "../sdk/shared/fnquery.ts";
import { Schema } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";

const AppSchema = Schema.configure();

const User = AppSchema.from({ name: Schema.string() });
const Doc = AppSchema.from({
  title: Schema.string(),
  body: Schema.collabText(),
  owner: Schema.ref(User),
});
const app = AppSchema.build({ user: User, doc: Doc });
const schema = app.schema;

const bump = app.mutation(async (db, _ctx, args: { id: Ref<typeof Doc> }) => {
  const doc = await db.docs.get(args.id);
  const next = (doc?.title === "one" ? 2 : 1);
  await db.docs.update(args.id, { title: next === 1 ? "one" : "two" });
  return next;
});

const titleOf = app.query(async (db, _ctx, args: { id: Ref<typeof Doc> }) => {
  const doc = await db.docs.get(args.id);
  return doc?.title ?? null;
});

const bodyOf = app.query(async (db, _ctx, args: { id: Ref<typeof Doc> }) => {
  const doc = await db.docs.get(args.id);
  return doc?.body ?? "";
});

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

function seed(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "Ada";
  tx.edit(User, "user_b").name = "Bea";
  const doc = tx.edit(Doc, "doc_1");
  doc.title = "Draft";
  doc.owner = { _id: "user_a" };
  server.commit(tx);
}

function clientFor(server: TripleServer, actor: string): TripleClient {
  const transport: Transport = {
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    fn: async (message) =>
      message.watch ? server.functions.watch(message, actor) : server.functions.run(message, actor),
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, actor);
    },
    mutate: async (message) => server.mutations.run(message, actor),
    collab: async (message) => server.collab(message, actor),
    presence: async (message) => ({ peers: server.presence(actor, message) }),
    deltas: (getSince, onMessage) => {
      const since = getSince();
      return server.subscribe(actor, onMessage, since > 0 ? since : undefined);
    },
  };
  const client = new TripleClient({ app, transport });
  client.connect();
  return client;
}

export async function testCollab(): Promise<void> {
  console.log("\ncollaboration");
  const low = reconnectDelay(0, 0);
  const high = reconnectDelay(0, 0.999);
  const capped = reconnectDelay(20, 1);
  check("backoff starts under a second", low >= 100 && low <= 200, String(low));
  check("jitter moves the wait", high > low && high <= 200, String(high));
  check("backoff caps at 30s", capped === 30_000, String(capped));

  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titleOf.hash]: titleOf, [bodyOf.hash]: bodyOf }),
    mutations: defineMutations({ [bump.hash]: bump }),
  });
  seed(server);
  const message = {
    kind: "mutate" as const,
    schema: schema.hash,
    hash: bump.hash,
    args: { id: { _id: "doc_1" } },
    seed: { now: 5, nonce: "abc12345" },
    mutationId: "m-replay",
  };
  const first = await server.mutations.run(message, "user_a");
  const version = server.storage.version;
  const second = await server.mutations.run(message, "user_a");
  check("a replay returns the original result", first.kind === "ack" && second.kind === "ack" && first.result === second.result && first.result === 1);
  check("a replay does not apply twice", server.storage.version === version && server.storage.match(["doc_1", "doc/title", "one"]).length === 1);

  const ada = clientFor(server, "user_a");
  const bea = clientFor(server, "user_b");
  const titles = ada.watch(titleOf, { id: { _id: "doc_1" } });
  const bodies = ada.watch(bodyOf, { id: { _id: "doc_1" } });
  await titles.ready;
  await bodies.ready;
  await server.functions.idle();
  server.functions.resetStats();
  const versionBefore = server.storage.version;
  const adaRoom = ada.presence<{ cursor: number }>("doc_1");
  const beaRoom = bea.presence<{ cursor: number }>("doc_1");
  let seen: { actor: string; state: { cursor: number } }[] = [];
  beaRoom.watch((peers) => {
    seen = peers;
  });
  await flush();
  adaRoom.set({ cursor: 4 });
  await flush();
  check("presence is visible to the room", seen.some((peer) => peer.actor === "user_a" && peer.state.cursor === 4), JSON.stringify(seen));
  check("presence is not written to the log", server.storage.version === versionBefore);

  const adaText = ada.collabText(Doc, "doc_1", "body");
  const beaText = bea.collabText(Doc, "doc_1", "body");
  adaText.insert(0, "A");
  await flush();
  beaText.insert(0, "B");
  await flush();
  check("both editors hold both characters", adaText.text.includes("A") && adaText.text.includes("B") && beaText.text.includes("A") && beaText.text.includes("B"), `${adaText.text} / ${beaText.text}`);
  await server.functions.idle();
  check("a collab edit wakes only the body read", server.functions.stats.runs === 2, String(server.functions.stats.runs));
  await flush();
  check("the body watch sees the merged text", typeof bodies.data === "string" && bodies.data.includes("A") && bodies.data.includes("B"), String(bodies.data));

  ada.disconnect();
  await flush();
  check("a disconnect drops presence", !seen.some((peer) => peer.actor === "user_a"), JSON.stringify(seen));

  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new TripleClient({
    app,
    transport: {
      query: async (message) => server.query(message, "user_a"),
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) =>
        message.watch ? server.functions.watch(message, "user_a") : server.functions.run(message, "user_a"),
      fnUnwatch: async () => {},
      mutate: async (message) => {
        await held;
        return server.mutations.run(message, "user_a");
      },
      deltas: () => () => {},
    },
  });
  const pending = waiting.mutate(bump, { id: { _id: "doc_1" } });
  for (let i = 0; i < 20 && waiting.pendingMutations.length === 0; i++) await Promise.resolve();
  check("a pending mutation is visible before the ack", waiting.pendingMutations.length === 1 && waiting.pendingMutations[0]?.queued === false);
  release();
  await pending;
  check("the ack clears the indicator", waiting.pendingMutations.length === 0);

  ada.disconnect();
  bea.disconnect();
  waiting.disconnect();
  titles.close();
  bodies.close();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
