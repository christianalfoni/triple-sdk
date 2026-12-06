/**
 * What one write costs the server, without the simulator around it: the
 * simulator's data and queries, every person watching what the simulator's
 * people watch, then renames of issues on team boards, one at a time.
 *
 *   SIM_CLIENTS=1000 npx tsx sim/bench-rerun.ts
 *   (add --cpu-prof to node via NODE_OPTIONS for a profile)
 */

import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { MemoryStorage } from "../packages/sdk/src/sdk/shared/storage.ts";
import { createAppServer } from "./app/server.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import { issueDetail, myIssues, teamCount, teamIssues, urgent } from "./app/queries.ts";
import { CLIENTS, ISSUES, TEAMS, WORDS, authId, issueId, memberId, membershipsOf, rng, teamId, teamMembers, userId } from "./model.ts";

const WRITES = Number(process.env.WRITES ?? 600);
const dir = `${tmpdir()}/triple-bench-rerun`;
mkdirSync(dir, { recursive: true });
const DB = `${dir}/bench.db`;
for (const suffix of ["", "-wal", "-shm"]) rmSync(`${DB}${suffix}`, { force: true });
// MEMORY=1: in-memory storage, to profile the query work without the disk.
const server = createAppServer(process.env.MEMORY ? new MemoryStorage() : new SqliteStorage(DB));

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
    tx.edit(app.$Auth, authId(user)).isAdmin = false;
    tx.edit(User, userId(user)).name = `User ${user}`;
    tx.edit(User, userId(user)).auth = { _id: authId(user) } as never;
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
let bytes = 0;
const schema = app.schema.hash;
const request = (hash: string, args: Record<string, unknown>) => ({ kind: "fn" as const, schema, hash, args, watch: true, patches: true });
const random = rng(7);
for (let user = 0; user < CLIENTS; user++) {
  const actor = authId(user);
  const send = (message: unknown) => {
    delivered++;
    bytes += JSON.stringify(message).length;
  };
  server.subscribe(actor, send as never);
  const team = membershipsOf(user)[0]!;
  await server.functions.watch(request(teamIssues.hash, { team: { _id: teamId(team) } }), actor, send as never);
  await server.functions.watch(request(teamCount.hash, { team: { _id: teamId(team) } }), actor, send as never);
  await server.functions.watch(request(myIssues.hash, {}), actor, send as never);
  await server.functions.watch(request(urgent.hash, {}), actor, send as never);
  await server.functions.watch(request(issueDetail.hash, { id: open[Math.floor(random() * open.length)]! }), actor, send as never);
}
await server.functions.idle();
const state = server.functions.inspectState();
console.log(`${CLIENTS} people, ${state.executions.length} runs`);

// ---- actions, each timed on its own: server CPU for the work it starts ----
// Commits are timed apart: their WAL flush waits on the disk, and the
// simulator's server batches it.
const board = (team: number) => new Set((state.executions.find((exec) => exec.hash === teamIssues.hash && JSON.stringify(exec.args).includes(`"${teamId(team)}"`))?.result as { _id: string }[] | undefined)?.map((row) => row._id) ?? []);
const onBoards = open.filter((id) => board(teamOf.get(id)!).has(id));
const watchedTeam = new Map<number, number>();
const detailOf = new Map<number, string>();
for (let user = 0; user < CLIENTS; user++) watchedTeam.set(user, membershipsOf(user)[0]!);
const sendOf = new Map<number, (message: unknown) => void>();
const sendFor = (user: number) => {
  let send = sendOf.get(user);
  if (!send) {
    send = (message: unknown) => {
      delivered++;
      bytes += JSON.stringify(message).length;
    };
    sendOf.set(user, send);
  }
  return send;
};
const unwatch = (hash: string, args: Record<string, unknown>, user: number) =>
  server.functions.unwatch({ kind: "fnUnwatch", schema, hash, args }, authId(user), undefined);

type Action = { name: string; perUserSecond: number; run: (n: number) => Promise<void> };
// How often a simulated person does each (1000-user run: 5938 writes, 1805
// team switches, 5771 issues opened by 1000 people in about 105 s).
const actions: Action[] = [
  {
    name: "rename",
    perUserSecond: (5938 * 0.6) / 1000 / 105,
    run: async (n) => {
      const tx = server.transaction();
      tx.edit(Issue, onBoards[Math.floor(random() * onBoards.length)]!).title = `Renamed ${n}`;
      commitTimed(tx);
    },
  },
  {
    name: "status change",
    perUserSecond: (5938 * 0.4) / 1000 / 105,
    run: async (n) => {
      const tx = server.transaction();
      tx.edit(Issue, onBoards[Math.floor(random() * onBoards.length)]!).status = n % 2 ? "blocked" : "open";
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
      await server.functions.watch(request(issueDetail.hash, { id }), authId(user), undefined);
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
      await server.functions.watch(request(teamIssues.hash, { team: { _id: teamId(to) } }), authId(user), undefined);
      await server.functions.watch(request(teamCount.hash, { team: { _id: teamId(to) } }), authId(user), undefined);
    },
  },
];
let commitCpu = 0;
const commitTimed = (tx: ReturnType<typeof server.transaction>) => {
  const before = process.cpuUsage();
  server.commit(tx);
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
let perUserSecondMs = 0;
const only = process.env.ACTIONS?.split(",");
for (const action of actions) {
  if (only && !only.includes(action.name)) continue;
  delivered = 0;
  bytes = 0;
  commitCpu = 0;
  reruns.clear();
  const cpu = process.cpuUsage();
  for (let n = 0; n < WRITES; n++) {
    await action.run(n);
    await server.functions.idle();
  }
  const used = process.cpuUsage(cpu);
  const ms = ((used.user + used.system) / 1000 - commitCpu) / WRITES;
  perUserSecondMs += ms * action.perUserSecond;
  if (reruns.size > 0) console.log(`  re-runs per ${action.name}: ${[...reruns].map(([name, entry]) => `${name} ${(entry.n / WRITES).toFixed(2)} (${(entry.ms / entry.n).toFixed(2)} ms)`).join(", ")}`);
  console.log(`${action.name.padEnd(14)} ${ms.toFixed(3)} ms cpu each (commit ${(commitCpu / WRITES).toFixed(3)} ms apart), ${(delivered / WRITES).toFixed(1)} updates each, ${action.perUserSecond.toFixed(4)}/person/s`);
}
console.log(`server cpu per person: ${(perUserSecondMs * 1000).toFixed(1)} µs per second -> one core at 70% carries ${Math.round(700 / perUserSecondMs)} people (commits not counted)`);

