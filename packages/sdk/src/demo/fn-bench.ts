/**
 * Function queries vs main's live queries.
 *
 *   pnpm --filter triple-sdk fn:bench
 *
 * 20 owners, 25 issues each. Subscribers are spread evenly, each watching one
 * owner's open issues. No policy, so main pushes every write to every
 * subscriber and each client re-runs; function queries share one execution per
 * (hash, args) and a title write does not wake a function that only read status.
 */

import { TripleClient, takeLiveReruns, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { Query as Rows } from "../sdk/shared/query.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { Query, defineRegistry } from "../sdk/shared/fnquery.ts";
import type { FnResultMessage } from "../sdk/shared/protocol.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";
import { Issue, User, app, schema } from "./fn/schema.ts";

const OWNERS = 20;
const PER_OWNER = 25;
const SUBSCRIBERS = [100, 1000];

const openCount = app.query(async (db, _ctx, args: { owner: Ref }) => {
  const open = await db.issues.where({ owner: args.owner, status: Query.not("done") });
  return open.length;
});

const registry = defineRegistry({ [openCount.hash]: openCount });

function seed(server: TripleServer): void {
  const tx = server.transaction();
  for (let owner = 0; owner < OWNERS; owner++) {
    tx.edit(User, `user_${owner}`).name = `User ${owner}`;
    for (let index = 0; index < PER_OWNER; index++) {
      const issue = tx.edit(Issue, `issue_${owner}_${index}`);
      issue.title = `Issue ${owner}.${index}`;
      issue.status = index % 5 === 0 ? "done" : "open";
      issue.owner = { _id: `user_${owner}` };
      issue.updatedAt = index;
    }
  }
  server.commit(tx);
}

function setStatus(server: TripleServer, status: string): void {
  const tx = server.transaction();
  tx.edit(Issue, "issue_0_1").status = status;
  server.commit(tx);
}

function setTitle(server: TripleServer, title: string): void {
  const tx = server.transaction();
  tx.edit(Issue, "issue_0_1").title = title;
  server.commit(tx);
}

type Row = {
  subscribers: number;
  system: string;
  write: string;
  reruns: number;
  ms: string;
};

const rows: Row[] = [];

function mainTransport(server: TripleServer, actor: string): Transport {
  return {
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    deltas: (getSince, onMessage) => {
      const since = getSince();
      return server.subscribe(actor, onMessage, since > 0 ? since : undefined);
    },
  };
}

async function benchMain(subscribers: number): Promise<void> {
  const server = new TripleServer({ app });
  seed(server);
  const clients: TripleClient[] = [];
  const ready: Promise<void>[] = [];
  for (let index = 0; index < subscribers; index++) {
    const owner = `user_${index % OWNERS}`;
    const client = new TripleClient({ app, transport: mainTransport(server, `sub_${index}`) });
    client.connect();
    const live = client.watch(
      Rows.from(Issue).where("owner", { _id: owner }).select({ title: true, status: true }),
    );
    clients.push(client);
    ready.push(live.ready);
  }
  await Promise.all(ready);
  takeLiveReruns();

  setStatus(server, "done");
  const statusReruns = takeLiveReruns();
  setStatus(server, "open");
  takeLiveReruns();

  let open = true;
  const statusMs = await timed(() => {
    open = !open;
    setStatus(server, open ? "open" : "done");
  }, 40);
  takeLiveReruns();

  let titleTick = 0;
  const titleMs = await timed(() => setTitle(server, `renamed ${titleTick++}`), 10);
  const titleReruns = Math.round(takeLiveReruns() / 10);

  rows.push({
    subscribers,
    system: "main",
    write: "status",
    reruns: statusReruns,
    ms: statusMs.toFixed(2),
  });
  rows.push({
    subscribers,
    system: "main",
    write: "title",
    reruns: titleReruns,
    ms: titleMs.toFixed(2),
  });

  for (const client of clients) client.disconnect();
}

async function benchFn(subscribers: number): Promise<void> {
  const server = new TripleServer({ app, queries: registry });
  seed(server);
  for (let index = 0; index < subscribers; index++) {
    const owner = `user_${index % OWNERS}`;
    const actor = `sub_${index}`;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schema.hash,
        hash: openCount.hash,
        args: { owner: { _id: owner } },
        watch: true,
      },
      actor,
    );
    server.functions.attach(actor, () => {});
  }

  server.functions.resetStats();
  setStatus(server, "done");
  await server.functions.idle();
  const statusReruns = server.functions.stats.runs;
  setStatus(server, "open");
  await server.functions.idle();

  let open = true;
  const statusMs = await timed(async () => {
    open = !open;
    setStatus(server, open ? "open" : "done");
    await server.functions.idle();
  }, 40);

  server.functions.resetStats();
  let titleTick = 0;
  const titleMs = await timed(async () => {
    setTitle(server, `renamed ${titleTick++}`);
    await server.functions.idle();
  }, 10);
  const titleReruns = server.functions.stats.runs / 10;

  rows.push({
    subscribers,
    system: "function",
    write: "status",
    reruns: statusReruns,
    ms: statusMs.toFixed(2),
  });
  rows.push({
    subscribers,
    system: "function",
    write: "title (status-only query)",
    reruns: titleReruns,
    ms: titleMs.toFixed(2),
  });
}

async function timed(fn: () => void | Promise<void>, writes: number): Promise<number> {
  const start = performance.now();
  for (let index = 0; index < writes; index++) await fn();
  return (performance.now() - start) / writes;
}

const benchAuth = Schema.configure({ auth: { isAdmin: Schema.boolean() } });
const BenchUser = benchAuth.from({ name: Schema.string(), auth: Schema.ref("$Auth") });
type BenchTeamFields = {
  name: FieldBuilder<"string", false, false>;
  member: FieldBuilder<"ref", true, false, typeof BenchUser>;
  members: ManyBuilder<BenchMemberFields, "team">;
};
type BenchMemberFields = {
  team: FieldBuilder<"ref", false, false, BenchTeamFields>;
  user: FieldBuilder<"ref", false, false, typeof BenchUser>;
};
const BenchTeam: BenchTeamFields = benchAuth.from({
  name: Schema.string(),
  member: Schema.ref(BenchUser).multiple(),
  members: Schema.many((): BenchMemberFields => BenchMember, "team"),
});
const BenchMember: BenchMemberFields = benchAuth.from({
  team: Schema.ref((): BenchTeamFields => BenchTeam),
  user: Schema.ref(BenchUser),
});
const BenchIssue = benchAuth.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(BenchTeam),
})
  .roles({ member: "team.members.user.auth" })
  .rules({ read: ["member"], update: ["member"] });
const accessApp = benchAuth.build({
  user: BenchUser,
  team: BenchTeam,
  member: BenchMember,
  issue: BenchIssue,
});
const accessSchema = accessApp.schema;
const teamTitles = accessApp.query(async (db, _ctx, args: { team: Ref }) => {
  const rows = await db.issues.where({ team: args.team });
  return rows.map((issue) => issue.title);
});
const accessRegistry = defineRegistry({ [teamTitles.hash]: teamTitles });

/**
 * The same app, with the issue's read rule as a callback. The engine cannot
 * read a function, so it cannot tell that two teammates get the same answer:
 * each caller is checked, and runs, on their own.
 */
const CallbackIssue = benchAuth.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(BenchTeam),
}).rules({ read: [(row, { auth }) => auth !== null && row.team !== undefined], update: [(row) => row.team !== undefined] });
const callbackApp = benchAuth.build({ user: BenchUser, team: BenchTeam, member: BenchMember, issue: CallbackIssue });
const callbackTitles = callbackApp.query(async (db, _ctx, args: { team: Ref }) => {
  const rows = await db.issues.where({ team: args.team });
  return rows.map((issue) => issue.title);
});
const callbackRegistry = defineRegistry({ [callbackTitles.hash]: callbackTitles });

function seedTeams(server: TripleServer, subscribers: number, issueModel: typeof BenchIssue = BenchIssue): void {
  const tx = server.transaction();
  for (let team = 0; team < OWNERS; team++) {
    const teamId = `team_${team}`;
    tx.edit(BenchTeam, teamId).name = `Team ${team}`;
    for (let index = 0; index < PER_OWNER; index++) {
      const issue = tx.edit(issueModel, `issue_${team}_${index}`);
      issue.title = `Issue ${team}.${index}`;
      issue.status = "open";
      issue.team = { _id: teamId };
    }
  }
  for (let index = 0; index < subscribers; index++) {
    const team = index % OWNERS;
    const user = `user_${index}`;
    tx.edit(accessApp.$Auth, `$Auth_${index}`).isAdmin = false;
    tx.edit(BenchUser, user).name = user;
    tx.edit(BenchUser, user).auth = { _id: `$Auth_${index}` };
    const member = tx.edit(BenchMember, `member_${index}`);
    member.team = { _id: `team_${team}` };
    member.user = { _id: user };
    tx.edit(BenchTeam, `team_${team}`).member.push({ _id: user });
  }
  server.commit(tx);
}

async function watchTeams(server: TripleServer, subscribers: number, query: { hash: string } = teamTitles, schemaHash = accessSchema.hash): Promise<void> {
  for (let index = 0; index < subscribers; index++) {
    const team = index % OWNERS;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schemaHash,
        hash: query.hash,
        args: { team: { _id: `team_${team}` } },
        watch: true,
      },
      `$Auth_${index}`,
    );
  }
}

function retitle(server: TripleServer, issueModel: typeof BenchIssue = BenchIssue): void {
  const tx = server.transaction();
  tx.edit(issueModel, "issue_0_1").title = `renamed ${Math.random()}`;
  server.commit(tx);
}

async function benchShared(subscribers: number): Promise<void> {
  const server = new TripleServer({ app: accessApp, queries: accessRegistry });
  seedTeams(server, subscribers);
  await watchTeams(server, subscribers);
  server.functions.resetStats();
  retitle(server);
  await server.functions.idle();
  const reruns = server.functions.stats.runs;
  const ms = await timed(async () => {
    retitle(server);
    await server.functions.idle();
  }, 20);
  rows.push({ subscribers, system: "function, access class", write: "title", reruns, ms: ms.toFixed(2) });
}

async function benchPerActor(subscribers: number): Promise<void> {
  const server = new TripleServer({ app: callbackApp, queries: callbackRegistry });
  seedTeams(server, subscribers, CallbackIssue as unknown as typeof BenchIssue);
  await watchTeams(server, subscribers, callbackTitles, callbackApp.schema.hash);
  server.functions.resetStats();
  retitle(server, CallbackIssue as unknown as typeof BenchIssue);
  await server.functions.idle();
  const reruns = server.functions.stats.runs;
  const ms = await timed(async () => {
    retitle(server, CallbackIssue as unknown as typeof BenchIssue);
    await server.functions.idle();
  }, 10);
  rows.push({ subscribers, system: "function, read callback", write: "title", reruns, ms: ms.toFixed(2) });
}

console.log(`\nfunction queries vs main — ${OWNERS} owners × ${PER_OWNER} issues, no policy`);
for (const subscribers of SUBSCRIBERS) {
  await benchMain(subscribers);
  await benchFn(subscribers);
}
console.log(`\nteam membership — ${OWNERS} teams, subscribers spread one team each`);
await benchShared(1000);
await benchPerActor(1000);

const header = ["subscribers", "system", "write", "re-runs", "ms / write"];
console.log(`\n| ${header.join(" | ")} |`);
console.log(`| ${header.map(() => "---").join(" | ")} |`);
for (const row of rows) {
  console.log(
    `| ${row.subscribers} | ${row.system} | ${row.write} | ${row.reruns} | ${row.ms || "—"} |`,
  );
}
console.log(
  "\nRe-runs: main counts client rematerialize(); function counts shared server executions.",
);
console.log(
  "A title write re-runs every main query that selects title. The function only read status, so it does not.",
);

await benchCoverage();

async function benchCoverage(): Promise<void> {
  const server = new TripleServer({ app, queries: registry });
  seed(server);
  const owner = { owner: { _id: "user_0" } };
  let wireBytes = 0;
  const transportFor = (actor: string): Transport => ({
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    fn: async (message) => {
      const result = message.watch
        ? await server.functions.watch(message, actor)
        : await server.functions.run(message, actor);
      if (actor === "user_0" && wireBytes === 0) wireBytes = server.functions.stats.bytes;
      return result;
    },
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, actor);
    },
    deltas: () => () => {},
  });

  server.functions.resetStats();
  const client = new TripleClient({ app, transport: transportFor("user_0") });
  const coldStart = performance.now();
  const cold = client.watch(openCount, owner);
  await cold.ready;
  const coldMs = performance.now() - coldStart;

  let localMs = 0;
  let confirmedMs = 0;
  const warmStart = performance.now();
  const warm = client.watch(openCount, owner);
  warm.subscribe(() => {
    if (warm.status === "local" && localMs === 0) localMs = performance.now() - warmStart;
    if (warm.status === "confirmed" && confirmedMs === 0) confirmedMs = performance.now() - warmStart;
  });
  await warm.ready;
  for (let i = 0; i < 30 && warm.status !== "confirmed"; i++) await Promise.resolve();
  if (localMs === 0 && (warm.status === "local" || warm.status === "confirmed")) {
    localMs = performance.now() - warmStart;
  }
  if (confirmedMs === 0) confirmedMs = performance.now() - warmStart;

  const snapshot = (await server.functions.run(
    { kind: "fn", schema: schema.hash, hash: openCount.hash, args: owner },
    "user_0",
  )) as FnResultMessage;
  const retained = JSON.stringify(snapshot.triples ?? []).length;
  const tripleCount = snapshot.triples?.length ?? 0;

  server.functions.resetStats();
  server.functions.attach("user_0", () => {});
  setStatus(server, "done");
  await server.functions.idle();
  const updateBytes = server.functions.stats.bytes;

  console.log("\ncoverage — one owner, the open-count function");
  console.log(`| | time to first result |`);
  console.log(`| --- | --- |`);
  console.log(`| cold (server) | ${coldMs.toFixed(2)} ms |`);
  console.log(`| warm, local | ${localMs.toFixed(2)} ms |`);
  console.log(`| warm, confirmed | ${confirmedMs.toFixed(2)} ms |`);
  console.log(`\nwire bytes per watch (first payload): ${wireBytes}`);
  console.log(`wire bytes for one status update: ${updateBytes}`);
  console.log(`retained per client: ${tripleCount} triples, ${retained} JSON bytes`);
  client.disconnect();
}

await benchMutations();

async function benchMutations(): Promise<void> {
  const closeOne = app.mutation(async (db, _ctx, args: { id: Ref<typeof Issue> }) => {
    const issue = await db.issues.get(args.id);
    if (!issue || issue.status === "done") return;
    await db.issues.update(args.id, { status: "done" });
  });
  const mutations = defineMutations({ [closeOne.hash]: closeOne });
  const server = new TripleServer({ app, queries: registry, mutations });
  seed(server);
  const subscribers = 100;
  for (let index = 0; index < subscribers; index++) {
    const actor = `sub_${index}`;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schema.hash,
        hash: openCount.hash,
        args: { owner: { _id: "user_0" } },
        watch: true,
      },
      actor,
    );
    server.functions.attach(actor, () => {});
  }
  server.functions.resetStats();
  const commitStart = performance.now();
  await server.mutations.run(
    {
      kind: "mutate",
      schema: schema.hash,
      hash: closeOne.hash,
      args: { id: { _id: "issue_0_1" } },
      seed: { now: 1, nonce: "abc123" },
      mutationId: "bench",
    },
    "user_0",
  );
  const commitMs = performance.now() - commitStart;
  await server.functions.idle();
  const fanoutMs = performance.now() - commitStart;
  const reruns = server.functions.stats.runs;

  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = new TripleClient({
    app,
    transport: {
      query: async (message) => server.query(message, "user_0"),
      transact: async (message) => server.transact(message, "user_0"),
      broadcast: async () => {},
      fn: async (message) =>
        message.watch
          ? server.functions.watch(message, "user_0")
          : server.functions.run(message, "user_0"),
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_0");
      },
      mutate: async (message) => {
        await held;
        return server.mutations.run(message, "user_0");
      },
      deltas: () => () => {},
    },
  });
  const live = client.watch(openCount, { owner: { _id: "user_0" } });
  await live.ready;
  const before = live.data;
  const optimisticStart = performance.now();
  const pending = client.mutate(closeOne, { id: { _id: "issue_0_2" } });
  for (let i = 0; i < 40 && live.data === before; i++) await Promise.resolve();
  const optimisticMs = performance.now() - optimisticStart;
  release();
  await pending;
  client.disconnect();

  console.log("\nmutations — 100 subscribers on one open-count watch");
  console.log(`| | ms |`);
  console.log(`| --- | --- |`);
  console.log(`| optimistic, until the local watch updates | ${optimisticMs.toFixed(2)} |`);
  console.log(`| server commit | ${commitMs.toFixed(2)} |`);
  console.log(`| server commit + function fan-out | ${fanoutMs.toFixed(2)} |`);
  console.log(`function re-runs for that commit: ${reruns}`);
}
