/**
 * Function mutations: optimistic local run, server authority, write rules,
 * seeded ids, and an offline queue of hash + args.
 */

import { TripleClient, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { hashQueryAst } from "../sdk/fn/extract.ts";
import { MutationRejected, defineMutations, mutation } from "../sdk/shared/fnmutate.ts";
import { defineRegistry, query, wireHash } from "../sdk/shared/fnquery.ts";
import { Schema, not } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";
const UserM = Schema.from({ name: Schema.string() });
const issueM = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(UserM),
  assignee: Schema.ref(UserM).optional(),
  closedAt: Schema.number().optional(),
});
const IssueM = Schema.grants({ user: UserM, issue: issueM }).issue
  .query(({ issues }, me) => [issues.where({ owner: me }), issues.where({ assignee: me })])
  .mutate(({ issues }, me) => issues.where({ owner: me }));
const schema = Schema.build({ user: UserM, issue: IssueM });

const closeIssue = mutation(async (db, args: { id: Ref<typeof IssueM> }) => {
  const issue = await db.get(args.id);
  if (!issue || issue.status === "done") return null;
  const closedAt = db.now();
  await db.set(args.id, { status: "done", closedAt });
  return closedAt;
});

const mintIssue = mutation(async (db, args: { owner: Ref<typeof UserM> }) => {
  const id = db.id(IssueM);
  await db.set(id, { title: "minted", status: "open", owner: args.owner });
  return id.id;
});

const openCount = query(schema, async ({ issues }, { me }) => {
  const open = await issues.where({ owner: me, status: not("done") });
  return open.length;
});

const registry = defineRegistry({ [openCount.hash]: openCount });
const mutations = defineMutations({ [closeIssue.hash]: closeIssue, [mintIssue.hash]: mintIssue });

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

function server(): TripleServer {
  const created = new TripleServer({ schema, queries: registry, mutations });
  const tx = created.transaction();
  tx.edit(UserM, "user_a").name = "Ada";
  tx.edit(UserM, "user_b").name = "Bea";
  const issue = tx.edit(IssueM, "issue_a1");
  issue.title = "Ship it";
  issue.status = "open";
  issue.owner = { id: "user_a" };
  issue.assignee = { id: "user_b" };
  created.commit(tx);
  return created;
}

export async function testMutations(): Promise<void> {
  console.log("\nfunction mutations");
  const spaced = `async (db, { id }: { id: Ref }) => {\n  const issue = await db.get(id);\n  return issue;\n}`;
  const tight = `async(db,{id}:{id:Ref})=>{const issue=await db.get(id);return issue}`;
  check("mutation formatting does not change the hash", hashQueryAst(spaced) === hashQueryAst(tight));

  const host = server();
  const denied = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeIssue.hash,
      args: { id: { id: "issue_a1" } },
      seed: { now: 2, nonce: "ff00ff00" },
      mutationId: "m3",
    },
    "user_b",
  );
  check("a non-owner write is rejected", denied.kind === "reject" && denied.code === "access", JSON.stringify(denied));

  const unknown = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: "nope",
      args: {},
      seed: { now: 1, nonce: "abc" },
      mutationId: "m0",
    },
    "user_a",
  );
  check("unknown mutation is rejected", unknown.kind === "reject" && unknown.code === "unknown_mutation");

  const seed = { now: 1_700_000_000_000, nonce: "ab12cd34" };
  const once = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeIssue.hash,
      args: { id: { id: "issue_a1" } },
      seed,
      mutationId: "m1",
    },
    "user_a",
  );
  check("the owner closes the issue", once.kind === "ack" && once.result === seed.now, JSON.stringify(once));
  const again = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeIssue.hash,
      args: { id: { id: "issue_a1" } },
      seed: { now: seed.now, nonce: "99999999" },
      mutationId: "m2",
    },
    "user_a",
  );
  check("closing a done issue writes nothing", again.kind === "ack" && again.delta.added.length === 0);

  const minted = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: mintIssue.hash,
      args: { owner: { id: "user_a" } },
      seed: { now: seed.now, nonce: "cd34ef56" },
      mutationId: "m4",
    },
    "user_a",
  );
  check(
    "db.id is the seed",
    minted.kind === "ack" && minted.result === "issue_cd34ef56_0",
    JSON.stringify(minted.kind === "ack" ? minted.result : minted),
  );

  await testClientRoundTrip();
}

async function testClientRoundTrip(): Promise<void> {
  const host = server();
  let gate: (() => void) | undefined;
  let fail = false;
  const calls: { hash: string; seed: { now: number; nonce: string } }[] = [];
  const transport: Transport = {
    query: async (message) => host.query(message, "user_a"),
    transact: async (message) => host.transact(message, "user_a"),
    broadcast: async () => {},
    fn: async (message) =>
      message.watch ? host.functions.watch(message, "user_a") : host.functions.run(message, "user_a"),
    fnUnwatch: async (message) => {
      host.functions.unwatch(message, "user_a");
    },
    mutate: async (message) => {
      calls.push({ hash: message.hash, seed: message.seed });
      if (fail) throw new Error("offline");
      if (gate) await new Promise<void>((resolve) => (gate = resolve));
      return host.mutations.run(message, "user_a");
    },
    deltas: () => () => {},
  };
  // The gate above assigns over itself. Use a waiter list instead.
  const waiters: (() => void)[] = [];
  let block = false;
  transport.mutate = async (message) => {
    calls.push({ hash: message.hash, seed: message.seed });
    if (fail) throw new Error("offline");
    if (block) await new Promise<void>((resolve) => waiters.push(resolve));
    return host.mutations.run(message, "user_a");
  };

  const client = new TripleClient({ schema, transport, actor: "user_a" });
  const live = client.watch(openCount);
  await live.ready;
  check("the watch starts at one open issue", live.data === 1, String(live.data));

  block = true;
  const started = performance.now();
  const closing = client.mutate(closeIssue, { id: { id: "issue_a1" } });
  for (let i = 0; i < 40 && live.data !== 0; i++) await Promise.resolve();
  const optimisticMs = performance.now() - started;
  check("the optimistic write updates the watch before the server", live.data === 0, String(live.data));
  check("optimistic latency stayed interactive", optimisticMs < 50, optimisticMs.toFixed(2));
  block = false;
  for (const release of waiters.splice(0)) release();
  const closedAt = await closing;
  check("the server result is the seeded time", closedAt === calls[0]?.seed.now, String(closedAt));
  await flush();
  check("the watch stays closed after the ack", live.data === 0, String(live.data));

  const reopen = host.transaction();
  reopen.edit(IssueM, "issue_a1").status = "open";
  host.commit(reopen);
  await host.functions.idle();
  const reader = new TripleClient({
    schema,
    actor: "user_a",
    transport: {
      query: async (message) => host.query(message, "user_a"),
      transact: async (message) => host.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) =>
        message.watch ? host.functions.watch(message, "user_a") : host.functions.run(message, "user_a"),
      fnUnwatch: async (message) => host.functions.unwatch(message, "user_a"),
      mutate: async (message) => host.mutations.run(message, "user_b"),
      deltas: () => () => {},
    },
  });
  const status = reader.watch(openCount);
  await status.ready;
  check("reopened issue is visible to the owner", status.data === 1, String(status.data));
  let thrown: unknown;
  try {
    await reader.mutate(closeIssue, { id: { id: "issue_a1" } });
  } catch (cause) {
    thrown = cause;
  }
  await flush();
  check("rejection is a typed error", thrown instanceof MutationRejected && thrown.code === "access");
  check("rejection rolls the optimistic write back", status.data === 1, String(status.data));

  fail = true;
  block = false;
  const offlineClient = new TripleClient({ schema, transport, actor: "user_a" });
  const offlineWatch = offlineClient.watch(openCount);
  await offlineWatch.ready;
  // The owner's issue is done from the first close. Mint offline so there is a queued call.
  const mintedId = await offlineClient.mutate(mintIssue, { owner: { id: "user_a" } });
  check("an offline mutation keeps the local result", typeof mintedId === "string" && mintedId.includes("issue_"));
  check("the queued call is hash and args", calls.at(-1)?.hash === wireHash(mintIssue.hash, schema.hash));
  fail = false;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const stored = host.storage.match([mintedId as string, undefined, undefined]);
  check("the queued mutation replays on reconnect", stored.length > 0, mintedId as string);

  live.close();
  status.close();
  offlineWatch.close();
  client.disconnect();
  reader.disconnect();
  offlineClient.disconnect();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
