/**
 * What one write costs the server, without the simulator around it: the
 * simulator's data and queries, every person watching what the simulator's
 * people watch, then renames of issues on team boards, one at a time.
 *
 *   SIM_CLIENTS=1000 npx tsx sim/bench-rerun.ts
 *   (add --cpu-prof to node via NODE_OPTIONS for a profile)
 */

import { mkdirSync, rmSync } from "node:fs";
import { performance as eventLoop } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { MemoryStorage } from "../packages/sdk/src/sdk/shared/storage.ts";
import { createAppServer } from "./app/server.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import { issueDetail, myIssues, teamCount, teamIssues, urgent } from "./app/queries.ts";
import { CLIENTS, ISSUES, TEAMS, WORDS, actorOf, issueId, memberId, membershipsOf, rng, teamId, teamMembers, userId } from "./model.ts";

const WRITES = Number(process.env.WRITES ?? 600);
const dir = `${tmpdir()}/triple-bench-rerun`;
mkdirSync(dir, { recursive: true });
const DB = `${dir}/bench.db`;
for (const suffix of ["", "-wal", "-shm"]) rmSync(`${DB}${suffix}`, { force: true });
// MEMORY=1: in-memory storage, to profile the query work without the disk.
// WORKERS=n: queries on n worker threads (`fnWorkers`); needs the SQLite file.
const server = createAppServer(process.env.MEMORY ? new MemoryStorage() : new SqliteStorage(DB), Number(process.env.WORKERS ?? 0));

// ---- seed: as sim/server.ts does ----
const members = teamMembers();
const teamOf = new Map<string, number>();
const open: string[] = [];
{
  let tx = server.transaction();
  let rows = 0;
  const flush = () => {
    if (rows === 0) return;
    server.commit(tx, "seed");
    tx = server.transaction();
    rows = 0;
  };
  for (let team = 0; team < TEAMS; team++) tx.edit(Team, teamId(team)).name = `Team ${team}`;
  for (let user = 0; user < CLIENTS; user++) {
    tx.edit(app.$actor, actorOf(user)).isAdmin = false;
    tx.edit(User, userId(user)).name = `User ${user}`;
    tx.edit(User, userId(user)).actor = { _id: actorOf(user) } as never;
    for (const team of membershipsOf(user)) {
      const member = tx.edit(Member, memberId(user, team));
      member.team = { _id: teamId(team) } as never;
      member.user = { _id: userId(user) } as never;
    }
    if (++rows >= 500) flush();
  }
  flush();
  const random = rng(4242);
  const weights = members.map((list) => list.length);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  for (let issue = 0; issue < ISSUES; issue++) {
    let roll = random() * total;
    let team = 0;
    while (team < TEAMS - 1 && (roll -= weights[team]!) > 0) team++;
    const people = members[team]!;
    const row = tx.edit(Issue, issueId(issue));
    row.title = `${WORDS[issue % WORDS.length]} ${issue}`;
    const status = random();
    row.status = status < 0.45 ? "open" : status < 0.55 ? "blocked" : "done";
    row.priority = random() < 0.01 ? 4 : Math.floor(random() * 4);
    row.team = { _id: teamId(team) } as never;
    row.owner = { _id: userId(people[Math.floor(random() * people.length)] ?? 0) } as never;
    if (random() < 0.3) row.notes = `Notes for ${issue}`;
    if (status < 0.45) open.push(issueId(issue));
    teamOf.set(issueId(issue), team);
    if (++rows >= 1000) flush();
  }
  flush();
}

// ---- watches: each person's teams' boards and counts, their own issues, urgent, one issue ----
let delivered = 0;
const fieldBytes = new Map<string, number>();
let sampled = false;
let bytes = 0;
const schema = app.schema.hash;
const request = (hash: string, args: Record<string, unknown>) => ({ kind: "fn" as const, schema, hash, args, watch: true, patches: true });
const random = rng(7);
for (let user = 0; user < CLIENTS; user++) {
  const actorId = actorOf(user);
  const send = (message: unknown) => {
    delivered++;
    const text = JSON.stringify(message);
    bytes += text.length;
    // SAMPLE=1: what each board update carries, field by field.
    const update = message as { kind?: string; hash?: string };
    if (process.env.SAMPLE && update.kind === "fn" && update.hash === teamIssues.hash) {
      for (const [field, value] of Object.entries(message as Record<string, unknown>)) {
        fieldBytes.set(field, (fieldBytes.get(field) ?? 0) + JSON.stringify(value ?? null).length);
      }
      fieldBytes.set("(messages)", (fieldBytes.get("(messages)") ?? 0) + 1);
      if (!sampled && text.length > 1000) {
        sampled = true;
        console.log(`  a board update of ${text.length} bytes: ${text.slice(0, 900)}`);
      }
    }
  };
  server.subscribe(actorId, send as never);
  const team = membershipsOf(user)[0]!;
  await server.functions.watch(request(teamIssues.hash, { team: { _id: teamId(team) } }), actorId, send as never);
  await server.functions.watch(request(teamCount.hash, { team: { _id: teamId(team) } }), actorId, send as never);
  await server.functions.watch(request(myIssues.hash, {}), actorId, send as never);
  await server.functions.watch(request(urgent.hash, {}), actorId, send as never);
  await server.functions.watch(request(issueDetail.hash, { id: open[Math.floor(random() * open.length)]! }), actorId, send as never);
}
await server.functions.idle();
const state = server.functions.inspectState();
console.log(`${CLIENTS} people, ${state.executions.length} runs`);
{
  const byName = new Map<string, { runs: number; widened: number; keys: number; ranges: number }>();
  const nameOf = new Map<string, string>([[teamIssues.hash, "teamIssues"], [teamCount.hash, "teamCount"], [myIssues.hash, "myIssues"], [urgent.hash, "urgent"], [issueDetail.hash, "issueDetail"]]);
  for (const exec of state.executions) {
    const name = nameOf.get(exec.hash) ?? exec.hash;
    const entry = byName.get(name) ?? { runs: 0, widened: 0, keys: 0, ranges: 0 };
    entry.runs++;
    if (exec.widened && (exec.widened as unknown as unknown[]).length !== 0) entry.widened++;
    entry.keys += exec.keys.length;
    entry.ranges += exec.ranges.length;
    byName.set(name, entry);
  }
  for (const [name, entry] of byName) console.log(`  ${name}: ${entry.runs} runs, ${entry.widened} widened, ${(entry.keys / entry.runs).toFixed(0)} keys and ${(entry.ranges / entry.runs).toFixed(1)} ranges each`);
  const sample = state.executions.find((exec) => exec.hash === urgent.hash);
  if (sample) console.log(`  an urgent run: widened ${JSON.stringify(sample.widened)}; keys ${JSON.stringify(sample.keys.slice(0, 12))}`);
}

// ---- actions, each timed on its own: server CPU for the work it starts ----
// Commits are timed apart: their WAL flush waits on the disk, and the
// simulator's server batches it.
const board = (team: number) => new Set((state.executions.find((exec) => exec.hash === teamIssues.hash && JSON.stringify(exec.args).includes(`"${teamId(team)}"`))?.result as { _id: string }[] | undefined)?.map((row) => row._id) ?? []);
const onBoards = open.filter((id) => board(teamOf.get(id)!).has(id));
const watchedTeam = new Map<number, number>();
const detailOf = new Map<number, string>();
for (let user = 0; user < CLIENTS; user++) watchedTeam.set(user, membershipsOf(user)[0]!);
const unwatch = (hash: string, args: Record<string, unknown>, user: number) =>
  server.functions.unwatch({ kind: "fnUnwatch", schema, hash, args }, actorOf(user), undefined);

const createSplit = new Map<boolean, { creates: number; urgent: number }>();
type Action = { name: string; perUserSecond: number; run: (n: number) => Promise<void> };
// How often a simulated person does each (1000-user run: 5938 writes, 1805
// team switches, 5771 issues opened by 1000 people in about 105 s).
const actions: Action[] = [
  {
    name: "rename",
    perUserSecond: (5938 * 0.5) / 1000 / 105,
    run: async (n) => {
      const tx = server.transaction();
      tx.edit(Issue, onBoards[Math.floor(random() * onBoards.length)]!).title = `Renamed ${n}`;
      commitTimed(tx);
    },
  },
  {
    name: "status change",
    perUserSecond: (5938 * 0.25) / 1000 / 105,
    run: async (n) => {
      const tx = server.transaction();
      tx.edit(Issue, onBoards[Math.floor(random() * onBoards.length)]!).status = n % 2 ? "blocked" : "open";
      commitTimed(tx);
    },
  },
  {
    name: "create",
    perUserSecond: (5938 * 0.1) / 1000 / 105,
    run: async (n) => {
      const team = teamOf.get(onBoards[Math.floor(random() * onBoards.length)]!)!;
      const people = members[team]!;
      const tx = server.transaction();
      const row = tx.edit(Issue, `issue_new_${n}`);
      row.title = `New ${n}`;
      row.status = "open";
      const priority = random() < 0.02 ? 4 : Math.floor(random() * 4);
      row.priority = priority;
      row.team = { _id: teamId(team) } as never;
      row.owner = { _id: userId(people[Math.floor(random() * people.length)]!) } as never;
      const before = reruns.get("urgent")?.n ?? 0;
      commitTimed(tx);
      await server.functions.idle();
      const woke = (reruns.get("urgent")?.n ?? 0) - before;
      const split = createSplit.get(priority === 4) ?? { creates: 0, urgent: 0 };
      split.creates++;
      split.urgent += woke;
      createSplit.set(priority === 4, split);
    },
  },
  {
    name: "reassign",
    perUserSecond: (5938 * 0.15) / 1000 / 105,
    run: async () => {
      const id = onBoards[Math.floor(random() * onBoards.length)]!;
      const people = members[teamOf.get(id)!]!;
      const tx = server.transaction();
      tx.edit(Issue, id).owner = { _id: userId(people[Math.floor(random() * people.length)]!) } as never;
      commitTimed(tx);
    },
  },
  {
    name: "membership",
    // The simulator's churn: about one join or leave a second, whatever the size.
    perUserSecond: 1 / 1000,
    run: async () => {
      const user = Math.floor(random() * CLIENTS);
      const teams = membershipsOf(user);
      const team = Math.floor(random() * TEAMS);
      const tx = server.transaction();
      if (teams.includes(team)) tx.delete(memberId(user, team));
      else {
        const member = tx.edit(Member, memberId(user, team));
        member.team = { _id: teamId(team) } as never;
        member.user = { _id: userId(user) } as never;
      }
      commitTimed(tx);
    },
  },
  {
    name: "open an issue",
    perUserSecond: 5771 / 1000 / 105,
    run: async () => {
      const user = Math.floor(random() * CLIENTS);
      const id = open[Math.floor(random() * open.length)]!;
      const before = detailOf.get(user);
      if (before) unwatch(issueDetail.hash, { id: before }, user);
      detailOf.set(user, id);
      await server.functions.watch(request(issueDetail.hash, { id }), actorOf(user), undefined);
    },
  },
  {
    name: "switch team",
    perUserSecond: 1805 / 1000 / 105,
    run: async () => {
      const user = Math.floor(random() * CLIENTS);
      const teams = membershipsOf(user);
      const from = watchedTeam.get(user)!;
      const to = teams[(teams.indexOf(from) + 1) % teams.length]!;
      unwatch(teamIssues.hash, { team: { _id: teamId(from) } }, user);
      unwatch(teamCount.hash, { team: { _id: teamId(from) } }, user);
      watchedTeam.set(user, to);
      await server.functions.watch(request(teamIssues.hash, { team: { _id: teamId(to) } }), actorOf(user), undefined);
      await server.functions.watch(request(teamCount.hash, { team: { _id: teamId(to) } }), actorOf(user), undefined);
    },
  },
];
let commitCpu = 0;
let commitWall = 0;
const commitTimed = (tx: ReturnType<typeof server.transaction>) => {
  const before = process.cpuUsage();
  const began = performance.now();
  server.commit(tx);
  commitWall += performance.now() - began;
  const used = process.cpuUsage(before);
  commitCpu += (used.user + used.system) / 1000;
};
const names = new Map<string, string>([[teamIssues.hash, "teamIssues"], [teamCount.hash, "teamCount"], [myIssues.hash, "myIssues"], [urgent.hash, "urgent"], [issueDetail.hash, "issueDetail"]]);
const reruns = new Map<string, { n: number; ms: number }>();
server.functions.inspect = (event) => {
  if (event.type !== "rerun") return;
  const name = names.get(event.hash) ?? event.hash;
  const entry = reruns.get(name) ?? { n: 0, ms: 0 };
  entry.n++;
  entry.ms += event.ms;
  reruns.set(name, entry);
};
// READS=1: tally the storage reads each action makes, by shape.
const reads = new Map<string, { calls: number; rows: number }>();
if (process.env.READS) {
  const storage = server.storage as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ["match", "matchSubjects", "count", "matchValueIn", "topSubjects", "matchRange"]) {
    const original = storage[method];
    if (typeof original !== "function") continue;
    storage[method] = function (this: unknown, ...args: unknown[]) {
      const out = original.apply(this, args);
      const shape = method === "match" ? `match ${(args[0] as unknown[]).map((part) => (part === undefined ? "_" : "x")).join("")} ${(args[0] as unknown[])[1] ?? ""}` : `${method} ${String(args[1] ?? args[0]).slice(0, 30)}`;
      const entry = reads.get(shape) ?? { calls: 0, rows: 0 };
      entry.calls++;
      entry.rows += Array.isArray(out) ? out.length : 0;
      reads.set(shape, entry);
      return out;
    };
  }
}
let perUserSecondMs = 0;
// ALLOC=path: an allocation profile of the actions, objects collected since
// included (they are what the garbage collector spends its time on).
const { Session } = await import("node:inspector/promises");
const session = process.env.ALLOC ? new Session() : undefined;
if (session) {
  session.connect();
  await session.post("HeapProfiler.enable");
  await session.post("HeapProfiler.startSampling", { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true } as never);
}
const only = process.env.ACTIONS?.split(",");
for (const action of actions) {
  if (only && !only.includes(action.name)) continue;
  delivered = 0;
  bytes = 0;
  commitCpu = 0;
  commitWall = 0;
  reruns.clear();
  reads.clear();
  const cpu = process.cpuUsage();
  const elu = eventLoop.eventLoopUtilization();
  const wallFrom = performance.now();
  for (let n = 0; n < WRITES; n++) {
    await action.run(n);
    await server.functions.idle();
  }
  const used = process.cpuUsage(cpu);
  // The main thread's time: wall clock without the commits (their WAL flush
  // waits on the disk). On a quiet machine this is what the one JavaScript
  // thread spent; process CPU also counts the garbage collector's threads.
  const mainMs = (performance.now() - wallFrom - commitWall) / WRITES;
  // The main thread's busy time, whatever the workers do: what limits it.
  const busyMs = (eventLoop.eventLoopUtilization(elu).active - commitWall) / WRITES;
  const ms = ((used.user + used.system) / 1000 - commitCpu) / WRITES;
  perUserSecondMs += ms * action.perUserSecond;
  if (reads.size > 0) console.log(`  reads per ${action.name}: ${[...reads].sort((x, y) => y[1].rows - x[1].rows).slice(0, 8).map(([shape, entry]) => `${shape} ${(entry.calls / WRITES).toFixed(1)}x/${(entry.rows / WRITES).toFixed(0)} rows`).join("; ")}`);
  if (reruns.size > 0) console.log(`  re-runs per ${action.name}: ${[...reruns].map(([name, entry]) => `${name} ${(entry.n / WRITES).toFixed(2)} (${(entry.ms / entry.n).toFixed(2)} ms)`).join(", ")}`);
  console.log(`${action.name.padEnd(14)} ${busyMs.toFixed(3)} ms main busy, ${mainMs.toFixed(3)} ms wall, ${ms.toFixed(3)} ms cpu each (commit ${(commitCpu / WRITES).toFixed(3)} ms apart), ${(delivered / WRITES).toFixed(1)} updates each, ${action.perUserSecond.toFixed(4)}/person/s`);
}
for (const [urgentRow, split] of createSplit) console.log(`  creates ${urgentRow ? "with" : "without"} priority 4: ${split.creates}, ${(split.urgent / split.creates).toFixed(2)} urgent re-runs each`);
console.log(`server cpu per person: ${(perUserSecondMs * 1000).toFixed(1)} µs per second -> one core at 70% carries ${Math.round(700 / perUserSecondMs)} people (commits not counted)`);

if (session) {
  const { profile } = (await session.post("HeapProfiler.stopSampling")) as { profile: unknown };
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.ALLOC!, JSON.stringify(profile));
  console.log(`allocation profile: ${process.env.ALLOC}`);
}
if (process.env.SAMPLE) console.log(`board update bytes by field: ${JSON.stringify(Object.fromEntries(fieldBytes))}`);
