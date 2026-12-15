/**
 * Query functions under load.
 *
 *   pnpm --filter triple-sdk fn:bench
 *
 * 20 owners, 25 issues each. Subscribers are spread evenly, each watching one
 * owner's open issues. No policy. A function shares one execution per
 * (hash, args), and a title write does not wake a function that only read status.
 */

import { TripleClient, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { Query, defineRegistry, triplesRead } from "../sdk/shared/fnquery.ts";
import type { FnResultMessage } from "../sdk/shared/protocol.ts";
import { Schema } from "../sdk/shared/schema.ts";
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

async function benchFn(subscribers: number): Promise<void> {
  const server = new TripleServer({ app, queries: registry });
  seed(server);
  for (let index = 0; index < subscribers; index++) {
    const owner = `user_${index % OWNERS}`;
    const actorId = `sub_${index}`;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schema.hash,
        hash: openCount.hash,
        args: { owner: { _id: owner } },
        watch: true,
      },
      actorId,
    );
    server.functions.attach(actorId, () => {});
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

const benchActor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
const BenchUser = benchActor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
type BenchTeamSchema = {
  name: Schema.String;
  member: Schema.Multiple<Schema.Ref<typeof BenchUser>>;
  members: Schema.Many<BenchMemberSchema, "team">;
};
type BenchMemberSchema = {
  team: Schema.Ref<BenchTeamSchema>;
  user: Schema.Ref<typeof BenchUser>;
};
const BenchTeam = benchActor.from({
  name: Schema.string(),
  member: Schema.ref(BenchUser).multiple(),
  members: Schema.many((): BenchMemberSchema => BenchMember, "team"),
});
const BenchMember = benchActor.from({
  team: Schema.ref((): BenchTeamSchema => BenchTeam),
  user: Schema.ref(BenchUser),
});
const BenchIssue = benchActor.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(BenchTeam),
})
  .roles({ member: ["team.members.user.actor", "=", "$actor"] })
  .rules({ read: ["member"], update: ["member"] });
const accessApp = benchActor.build({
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
 * The same app, with the issue's read rule as a function `where`. It only
 * sees the row, so everyone gets the same answer and the run is shared.
 */
const CallbackIssue = benchActor.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(BenchTeam),
}).rules({ read: [{ where: (row) => row.team !== undefined }], update: [{ where: (row) => row.team !== undefined }] });
const callbackApp = benchActor.build({ user: BenchUser, team: BenchTeam, member: BenchMember, issue: CallbackIssue });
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
    tx.edit(accessApp.$actor, `$actor_${index}`).isAdmin = false;
    tx.edit(BenchUser, user).name = user;
    tx.edit(BenchUser, user).actor = { _id: `$actor_${index}` };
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
      `$actor_${index}`,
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
  rows.push({ subscribers, system: "function, where function", write: "title", reruns, ms: ms.toFixed(2) });
}

console.log(`\nquery functions — ${OWNERS} owners × ${PER_OWNER} issues, no policy`);
for (const subscribers of SUBSCRIBERS) {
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
console.log("\nRe-runs count shared server executions.");
console.log("The open-count function only read status, so a title write does not re-run it.");

await benchCoverage();

async function benchCoverage(): Promise<void> {
  const server = new TripleServer({ app, queries: registry });
  seed(server);
  const owner = { owner: { _id: "user_0" } };
  let wireBytes = 0;
  const transportFor = (actorId: string): Transport => ({
    transact: async (message) => server.transact(message, actorId),
    broadcast: async () => {},
    fn: async (message) => {
      const result = message.watch
        ? await server.functions.watch(message, actorId)
        : await server.functions.run(message, actorId);
      if (actorId === "user_0" && wireBytes === 0) wireBytes = server.functions.stats.bytes;
      return result;
    },
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, actorId);
    },
    stream: () => () => {},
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
    const actorId = `sub_${index}`;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schema.hash,
        hash: openCount.hash,
        args: { owner: { _id: "user_0" } },
        watch: true,
      },
      actorId,
    );
    server.functions.attach(actorId, () => {});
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
      stream: () => () => {},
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

/**
 * What a woken execution costs today, as the baseline for folding writes into
 * results instead of re-running (see docs/future-optimizations.md, option 2).
 * One owner with N issues, every subscriber watching that owner, so one shared
 * execution wakes per write. Each write flips one issue's status (it leaves or
 * enters the open set) or its title (it stays, its row changes).
 */
const openListOf = app.query(async (db, _ctx, args: { owner: Ref }) =>
  db.issues.where({ owner: args.owner, status: Query.not("done") }).select({ title: true, status: true }),
);
const openCountOf = app.query(async (db, _ctx, args: { owner: Ref }) => {
  const open = await db.issues.where({ owner: args.owner, status: Query.not("done") });
  return open.length;
});
const costRegistry = defineRegistry({ [openListOf.hash]: openListOf, [openCountOf.hash]: openCountOf });

async function rerunCost(rowsPerOwner: number, subscribers: number, query: { hash: string }, write: "status" | "title") {
  let rerunMs = 0;
  let reruns = 0;
  const server = new TripleServer({
    app,
    queries: costRegistry,
    inspect: (event) => {
      if (event.type === "rerun") {
        rerunMs += event.ms;
        reruns++;
      }
    },
  });
  const tx = server.transaction();
  tx.edit(User, "user_0").name = "Owner";
  for (let index = 0; index < rowsPerOwner; index++) {
    const issue = tx.edit(Issue, `issue_0_${index}`);
    issue.title = `Issue ${index}`;
    issue.status = index % 10 === 0 ? "done" : "open";
    issue.owner = { _id: "user_0" };
    issue.updatedAt = index;
  }
  server.commit(tx);
  for (let index = 0; index < subscribers; index++) {
    const actorId = `sub_${index}`;
    await server.functions.watch({ kind: "fn", schema: schema.hash, hash: query.hash, args: { owner: { _id: "user_0" } }, watch: true }, actorId);
    server.functions.attach(actorId, () => {});
  }
  const writeOnce = (tick: number) => {
    const edit = server.transaction();
    if (write === "status") edit.edit(Issue, "issue_0_1").status = tick % 2 === 0 ? "done" : "open";
    else edit.edit(Issue, "issue_0_1").title = `renamed ${tick}`;
    server.commit(edit);
  };
  // Warm: the first writes build the execution's caches.
  for (let tick = 0; tick < 4; tick++) {
    writeOnce(tick);
    await server.functions.idle();
  }
  const WRITES = 40;
  rerunMs = 0;
  reruns = 0;
  const readBefore = triplesRead.count;
  let tick = 4;
  const ms = await timed(async () => {
    writeOnce(tick++);
    await server.functions.idle();
  }, WRITES);
  return {
    ms,
    rerunMs: reruns ? rerunMs / reruns : 0,
    reruns: reruns / WRITES,
    reads: (triplesRead.count - readBefore) / WRITES,
  };
}

async function benchRerunCost(): Promise<void> {
  console.log("\nre-run cost — one owner, every subscriber on it (one shared execution), in-memory storage");
  console.log("| rows | subscribers | query | write | re-runs / write | triples read / write | re-run ms | ms / write |");
  console.log("| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: |");
  for (const size of [500, 5000]) {
    for (const subscribers of [100, 1000]) {
      for (const [name, query] of [["open count", openCountOf], ["open list", openListOf]] as const) {
        for (const write of ["status", "title"] as const) {
          if (name === "open count" && write === "title") continue;
          const label = write === "status" ? "status (leaves / enters)" : "title (stays, row changes)";
          let r: Awaited<ReturnType<typeof rerunCost>>;
          try {
            r = await rerunCost(size, subscribers, query, write);
          } catch (error) {
            const reason = error instanceof Error && /over the limit/.test(error.message) ? error.message.replace(/^Function query "[^"]+" /, "") : String(error);
            console.log(`| ${size.toLocaleString("en")} | ${subscribers.toLocaleString("en")} | ${name} | ${label} | fails: ${reason} | | | |`);
            continue;
          }
          console.log(`| ${size.toLocaleString("en")} | ${subscribers.toLocaleString("en")} | ${name} | ${label} | ${r.reruns.toFixed(2)} | ${Math.round(r.reads).toLocaleString("en")} | ${r.rerunMs.toFixed(2)} | ${r.ms.toFixed(2)} |`);
        }
      }
    }
  }
  console.log("\nA title write does not wake the count: it read only status. Storage is in memory, so ms / write has no fsync in it.");
}

await benchRerunCost();
