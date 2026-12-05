/**
 * Function mutations: optimistic local run, server authority, write rules,
 * seeded ids, and an offline queue of hash + args.
 */

import { TripleClient, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { hashQueryAst } from "../sdk/fn/extract.ts";
import { MutationRejected, defineMutations } from "../sdk/shared/fnmutate.ts";
import { Query, defineRegistry, wireHash } from "../sdk/shared/fnquery.ts";
import { Schema } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";
const auth = Schema.configure({ auth: { isAdmin: Schema.boolean() } });
const UserM = auth.from({ name: Schema.string(), auth: Schema.ref("$Auth") });
const IssueM = auth.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(UserM),
  assignee: Schema.ref(UserM).optional(),
  closedAt: Schema.number().optional(),
})
  .roles({ owner: "owner.auth", assignee: "assignee.auth" })
  .rules({ read: ["owner", "assignee"], update: ["owner"] });
const app = auth.build({ user: UserM, issue: IssueM });
const schema = app.schema;

const closeIssue = app.mutation(async (db, _ctx, args: { id: Ref<typeof IssueM> }) => {
  const issue = await db.issues.get(args.id);
  if (!issue || issue.status === "done") return null;
  const closedAt = db.now();
  await db.issues.update(args.id, { status: "done", closedAt });
  return closedAt;
});

const mintIssue = app.mutation(async (db, _ctx, args: { owner: Ref<typeof UserM> }) => {
  const id = await db.issues.create({ title: "minted", status: "open", owner: args.owner });
  return id._id;
});

const openCount = app.query(async (db, { auth }) => {
  if (!auth) return 0;
  const mine = await db.users.where({ auth: { _id: auth._id } });
  const me = mine[0];
  if (!me) return 0;
  const open = await db.issues.where({ owner: { _id: me._id }, status: Query.not("done") });
  return open.length;
});

const registry = defineRegistry({ [openCount.hash]: openCount });
const mutations = defineMutations({ [closeIssue.hash]: closeIssue, [mintIssue.hash]: mintIssue });

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

function server(): TripleServer {
  const created = new TripleServer({ app, queries: registry, mutations });
  const tx = created.transaction();
  tx.edit(app.$Auth, "$Auth_a").isAdmin = false;
  tx.edit(app.$Auth, "$Auth_b").isAdmin = false;
  tx.edit(UserM, "user_a").name = "Ada";
  tx.edit(UserM, "user_a").auth = { _id: "$Auth_a" };
  tx.edit(UserM, "user_b").name = "Bea";
  tx.edit(UserM, "user_b").auth = { _id: "$Auth_b" };
  const issue = tx.edit(IssueM, "issue_a1");
  issue.title = "Ship it";
  issue.status = "open";
  issue.owner = { _id: "user_a" };
  issue.assignee = { _id: "user_b" };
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
      args: { id: { _id: "issue_a1" } },
      seed: { now: 2, nonce: "ff00ff00" },
      mutationId: "m3",
    },
    "$Auth_b",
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
    "$Auth_a",
  );
  check("unknown mutation is rejected", unknown.kind === "reject" && unknown.code === "unknown_mutation");

  const seed = { now: 1_700_000_000_000, nonce: "ab12cd34" };
  const once = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeIssue.hash,
      args: { id: { _id: "issue_a1" } },
      seed,
      mutationId: "m1",
    },
    "$Auth_a",
  );
  check("the owner closes the issue", once.kind === "ack", JSON.stringify(once));
  // The seed says 2023. The server's clock decides the time it writes, so a
  // wrong or forged client clock never reaches shared data.
  const written = once.kind === "ack" ? (once.result as number) : 0;
  check("db.now() on the server is the server's clock, not the seed's", written !== seed.now && Math.abs(written - Date.now()) < 60_000, String(written));
  const again = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeIssue.hash,
      args: { id: { _id: "issue_a1" } },
      seed: { now: seed.now, nonce: "99999999" },
      mutationId: "m2",
    },
    "$Auth_a",
  );
  check("closing a done issue writes nothing", again.kind === "ack" && again.delta.added.length === 0);

  const minted = await host.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: mintIssue.hash,
      args: { owner: { _id: "user_a" } },
      seed: { now: seed.now, nonce: "cd34ef56" },
      mutationId: "m4",
    },
    "$Auth_a",
  );
  check(
    "db._id is the seed",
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
    query: async (message) => host.query(message, "$Auth_a"),
    transact: async (message) => host.transact(message, "$Auth_a"),
    broadcast: async () => {},
    fn: async (message) =>
      message.watch ? host.functions.watch(message, "$Auth_a") : host.functions.run(message, "$Auth_a"),
    fnUnwatch: async (message) => {
      host.functions.unwatch(message, "$Auth_a");
    },
    mutate: async (message) => {
      calls.push({ hash: message.hash, seed: message.seed });
      if (fail) throw new Error("offline");
      if (gate) await new Promise<void>((resolve) => (gate = resolve));
      return host.mutations.run(message, "$Auth_a");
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
    return host.mutations.run(message, "$Auth_a");
  };

  const client = new TripleClient({ app, transport, auth: "$Auth_a" });
  const live = client.watch(openCount);
  await live.ready;
  check("the watch starts at one open issue", live.data === 1, String(live.data));

  block = true;
  const started = performance.now();
  const closing = client.mutate(closeIssue, { id: { _id: "issue_a1" } });
  for (let i = 0; i < 40 && live.data !== 0; i++) await Promise.resolve();
  const optimisticMs = performance.now() - started;
  check("the optimistic write updates the watch before the server", live.data === 0, String(live.data));
  check("optimistic latency stayed interactive", optimisticMs < 50, optimisticMs.toFixed(2));
  block = false;
  for (const release of waiters.splice(0)) release();
  const closedAt = await closing;
  check("the server result is the server's time", closedAt !== null && Math.abs(closedAt - Date.now()) < 60_000, String(closedAt));
  await flush();
  check("the watch stays closed after the ack", live.data === 0, String(live.data));

  const reopen = host.transaction();
  reopen.edit(IssueM, "issue_a1").status = "open";
  host.commit(reopen);
  await host.functions.idle();
  const reader = new TripleClient({
    app,
    auth: "$Auth_a",
    transport: {
      query: async (message) => host.query(message, "$Auth_a"),
      transact: async (message) => host.transact(message, "$Auth_a"),
      broadcast: async () => {},
      fn: async (message) =>
        message.watch ? host.functions.watch(message, "$Auth_a") : host.functions.run(message, "$Auth_a"),
      fnUnwatch: async (message) => host.functions.unwatch(message, "$Auth_a"),
      mutate: async (message) => host.mutations.run(message, "$Auth_b"),
      deltas: () => () => {},
    },
  });
  const status = reader.watch(openCount);
  await status.ready;
  check("reopened issue is visible to the owner", status.data === 1, String(status.data));
  let thrown: unknown;
  try {
    await reader.mutate(closeIssue, { id: { _id: "issue_a1" } });
  } catch (cause) {
    thrown = cause;
  }
  await flush();
  check("rejection is a typed error", thrown instanceof MutationRejected && thrown.code === "access");
  check("rejection rolls the optimistic write back", status.data === 1, String(status.data));

  fail = true;
  block = false;
  const offlineClient = new TripleClient({ app, transport, auth: "$Auth_a" });
  const offlineWatch = offlineClient.watch(openCount);
  await offlineWatch.ready;
  // The owner's issue is done from the first close. Mint offline so there is a queued call.
  const owner = { _id: "user_a", name: "Ada" };
  const mintedId = await offlineClient.mutate(mintIssue, { owner });
  check("an offline mutation keeps the local result", typeof mintedId === "string" && mintedId.includes("issue_"));
  check("the queued call is hash and args", calls.at(-1)?.hash === wireHash(mintIssue.hash, schema.hash));
  fail = false;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const stored = host.storage.match([mintedId as string, undefined, undefined]);
  check("the queued mutation replays on reconnect", stored.length > 0, mintedId as string);
  const ownerTriple = host.storage.match([mintedId as string, "issue/owner", undefined]);
  check(
    "a mutation stores the ref id and nothing else",
    JSON.stringify(ownerTriple[0]?.[2]) === JSON.stringify({ _id: "user_a" }),
    JSON.stringify(ownerTriple[0]?.[2]),
  );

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
