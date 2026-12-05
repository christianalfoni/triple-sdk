/**
 * The simulated production server: SQLite on a volume, WebSockets for the
 * clients. While the run goes it changes memberships on a schedule, samples
 * stalls and sharing every second, audits shared runs against a fresh run,
 * and at the end posts its report to the conductor.
 */

process.env.WRITE_TRACE = "1";

import { mkdirSync, rmSync } from "node:fs";
import { PerformanceObserver, monitorEventLoopDelay } from "node:perf_hooks";
import { TripleServer } from "../packages/sdk/src/sdk/server/server.ts";
import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { listenTripleSockets } from "../packages/sdk/src/sdk/server/ws.ts";
import { onLongBlock, tracePhase } from "../packages/sdk/src/sdk/server/writetrace.ts";
import { defineMutations } from "../packages/sdk/src/sdk/shared/fnmutate.ts";
import { defineRegistry } from "../packages/sdk/src/sdk/shared/fnquery.ts";
import {
  CLIENTS,
  ISSUES,
  Issue,
  Member,
  TEAMS,
  TIMELINE,
  Team,
  User,
  WORDS,
  app,
  issueId,
  memberId,
  membershipsOf,
  mutations,
  queries,
  rng,
  teamId,
  teamMembers,
  userId,
  authId,
} from "./model.ts";
import { getJson, postJson, waitUntil } from "./net.ts";

// Exit cleanly when the run is stopped, so a CPU profile (--cpu-prof) is written.
process.on("SIGTERM", () => process.exit(0));

const PORT = Number(process.env.PORT ?? 8080);
const CONDUCTOR = process.env.CONDUCTOR ?? "http://conductor:9000";
const DB = process.env.SIM_DB ?? "/data/sim.db";

/** A rejection nobody handled is an SDK bug: count it, and keep serving. */
const unhandled = new Map<string, number>();
process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message.slice(0, 160) : String(reason).slice(0, 160);
  unhandled.set(message, (unhandled.get(message) ?? 0) + 1);
});

// ---- pauses and blocks --------------------------------------------------------------

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
let gcPauses = 0;
let gcLongest = 0;
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gcPauses++;
    gcLongest = Math.max(gcLongest, entry.duration);
    tracePhase("gc", entry.duration);
  }
}).observe({ entryTypes: ["gc"] });

/** Every block of 20 ms or more that held the event loop, by name: what each stall was. */
const blocks: { at: number; name: string; ms: number; cpuMs?: number }[] = [];
onLongBlock(20, (name, ms, cpuMs) => {
  if (blocks.length < 5000) blocks.push({ at: Date.now(), name, ms, ...(cpuMs === undefined ? {} : { cpuMs }) });
});

/** Stalls over 50 ms, from a 10 ms timer firing late. */
const stalls: { at: number; ms: number }[] = [];
let tickAt = performance.now();
setInterval(() => {
  const now = performance.now();
  const late = Math.max(0, now - tickAt - 10);
  if (late > 50 && stalls.length < 5000) stalls.push({ at: Date.now(), ms: late });
  tickAt = now;
}, 10).unref();

// ---- the server ------------------------------------------------------------------------

mkdirSync(DB.slice(0, DB.lastIndexOf("/")) || ".", { recursive: true });
for (const suffix of ["", "-wal", "-shm"]) rmSync(`${DB}${suffix}`, { force: true });
const storage = new SqliteStorage(DB);
const server = new TripleServer({
  app,
  storage,
  queries: defineRegistry(Object.fromEntries(Object.values(queries).map((query) => [query.hash, query])) as never),
  mutations: defineMutations(Object.fromEntries(Object.values(mutations).map((mutation) => [mutation.hash, mutation])) as never),
});

// ---- seed ---------------------------------------------------------------------------------

const seededAt = performance.now();
const members = teamMembers();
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
    if (++rows >= 1000) flush();
  }
  flush();
}
const seedMs = performance.now() - seededAt;

const sockets = await listenTripleSockets(server, PORT);
console.log(`sim server: ${CLIENTS} users, ${TEAMS} teams, ${ISSUES} issues, seeded in ${seedMs.toFixed(0)} ms, :${PORT}`);

// ---- the plan ------------------------------------------------------------------------------

await postJson(`${CONDUCTOR}/ready`, { role: "server" });
const plan = await waitUntil(() => getJson<{ startAt?: number }>(`${CONDUCTOR}/plan`), (value) => typeof value.startAt === "number");
const startAt = plan.startAt!;
const at = (seconds: number) => startAt + seconds * 1000;
const sleepUntil = (time: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, time - Date.now())));

// ---- membership churn ------------------------------------------------------------------------

const teamsOf = new Map<number, Set<number>>();
for (let user = 0; user < CLIENTS; user++) teamsOf.set(user, new Set(membershipsOf(user)));
const churn = { joined: 0, left: 0 };
void (async () => {
  await sleepUntil(at(TIMELINE.churnStart));
  const random = rng(99);
  while (Date.now() < at(TIMELINE.churnEnd)) {
    const user = Math.floor(random() * CLIENTS);
    const teams = teamsOf.get(user)!;
    const tx = server.transaction();
    if (teams.size > 1 && random() < 0.5) {
      const team = [...teams][Math.floor(random() * teams.size)]!;
      tx.delete(memberId(user, team));
      teams.delete(team);
      churn.left++;
    } else {
      const team = Math.floor(random() * TEAMS);
      if (teams.has(team)) continue;
      const member = tx.edit(Member, memberId(user, team));
      member.team = { _id: teamId(team) } as never;
      member.user = { _id: userId(user) } as never;
      teams.add(team);
      churn.joined++;
    }
    server.commit(tx, "admin");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
})();

// ---- every second: how it is going ----------------------------------------------------------

type Second = {
  t: number;
  lagMax: number;
  lagP99: number;
  cpuPct: number;
  rssMb: number;
  commits: number;
  runs: number;
  delivered: number;
  bytes: number;
  sharing: ReturnType<typeof server.functions.sharing>;
};
const seconds: Second[] = [];
let lastCpu = process.cpuUsage();
let lastVersion = server.storage.version;
let lastStats = { ...server.functions.stats };
const sampler = setInterval(() => {
  const cpu = process.cpuUsage(lastCpu);
  lastCpu = process.cpuUsage();
  const stats = server.functions.stats;
  seconds.push({
    t: Math.round((Date.now() - startAt) / 1000),
    lagMax: lag.max / 1e6,
    lagP99: lag.percentile(99) / 1e6,
    cpuPct: ((cpu.user + cpu.system) / 1e6) * 100,
    rssMb: process.memoryUsage().rss / 1048576,
    commits: server.storage.version - lastVersion,
    runs: stats.runs - lastStats.runs,
    delivered: stats.delivered - lastStats.delivered,
    bytes: stats.bytes - lastStats.bytes,
    sharing: server.functions.sharing(),
  });
  lag.reset();
  lastVersion = server.storage.version;
  lastStats = { ...stats };
}, 1000);

// ---- audits: shared runs against a fresh run, while clients are active ----------------------

const audit = { checked: 0, skipped: 0, mismatches: [] as Awaited<ReturnType<typeof server.functions.audit>>["mismatches"] };
void (async () => {
  await sleepUntil(at(TIMELINE.rampEnd));
  while (Date.now() < at(TIMELINE.check)) {
    const report = await server.functions.audit(6);
    audit.checked += report.checked;
    audit.skipped += report.skipped;
    for (const mismatch of report.mismatches) if (audit.mismatches.length < 25) audit.mismatches.push(mismatch);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
})();

// ---- the end ------------------------------------------------------------------------------------

await sleepUntil(at(TIMELINE.end));
clearInterval(sampler);
await postJson(`${CONDUCTOR}/result`, {
  role: "server",
  report: {
    seedMs,
    commitsTotal: server.storage.version,
    stats: server.functions.stats,
    sharing: server.functions.sharing(),
    churn,
    sockets: sockets.stats,
    gc: { pauses: gcPauses, longestMs: gcLongest },
    stalls,
    blocks,
    seconds,
    audit,
    unhandled: Object.fromEntries(unhandled),
  },
});
console.log("sim server: report sent");
// Stay up until the conductor ends the run: a container that exits stops them all.
// A pending promise alone does not keep Node alive once the sockets close.
setInterval(() => {}, 1 << 30);
