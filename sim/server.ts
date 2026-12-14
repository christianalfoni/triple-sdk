/**
 * The simulated production server: SQLite on a volume, WebSockets for the
 * clients. While the run goes it changes memberships on a schedule, samples
 * stalls and sharing every second, audits shared runs against a fresh run,
 * and at the end posts its report to the conductor.
 */

process.env.WRITE_TRACE = "1";

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { PerformanceObserver, monitorEventLoopDelay } from "node:perf_hooks";
import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { listenTripleSockets } from "../packages/sdk/src/sdk/server/ws.ts";
import { onLongBlock, tracePhase, writeTraceSummary } from "../packages/sdk/src/sdk/server/writetrace.ts";
import { createAppServer } from "./app/server.ts";
import { argsKey as argsKeyOf } from "../packages/sdk/src/sdk/shared/fnquery.ts";
import * as appQueries from "./app/queries.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import {
  CLIENTS,
  ISSUES,
  TEAMS,
  TIMELINE,
  WORDS,
  issueId,
  memberId,
  membershipsOf,
  rng,
  teamId,
  teamMembers,
  userId,
  actorOf,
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
// The app's server as deployed: the schema and the generated registry.
// SIM_FN_WORKERS: run queries on that many worker threads besides the main one.
const FN_WORKERS = Number(process.env.SIM_FN_WORKERS ?? 0);
const server = createAppServer(storage, FN_WORKERS);

// Per query: how many runs writes woke, how many re-runs, and their time.
// Through the inspect hook, as a tool would, set after construction.
const names = new Map<string, string>();
for (const [name, fn] of Object.entries(appQueries)) names.set((fn as { hash: string }).hash, name);
type QueryCounts = { woke: number; reruns: number; ms: number; changed: number; sent: number; sentBytes: number; whole: number };
const byQuery = new Map<string, QueryCounts>();
const countsOf = (hash: string): QueryCounts => {
  let entry = byQuery.get(hash);
  if (!entry) byQuery.set(hash, (entry = { woke: 0, reruns: 0, ms: 0, changed: 0, sent: 0, sentBytes: 0, whole: 0 }));
  return entry;
};
/** The last version delivered to each person, per query and args: to tell "never sent" from "not applied". */
const lastSent = new Map<string, number>();
/** The newest version each run delivered to anyone. */
const newsByRun = new Map<string, number>();
// Each person's recent connections, watches and moves: printed at the end
// for anyone whose run moved past what they were sent.
/** Updates sent, one per person per update: what a write fans out to. */
let pushedTotal = 0;
let lastPushed = 0;
const history = new Map<string, string[]>();
let historyFrom = Date.now();
const remember = (actorId: string, line: string) => {
  let list = history.get(actorId);
  if (!list) history.set(actorId, (list = []));
  list.push(`${((Date.now() - historyFrom) / 1000).toFixed(2)} ${line}`);
  if (list.length > 600) list.shift();
};
{
  // A watch's reply counts as sent, as an update does.
  const watch = server.functions.watch.bind(server.functions);
  server.functions.watch = async (message, actorId, via) => {
    const reply = await watch(message, actorId, via);
    const name = names.get(message.hash.split("@")[0]!) ?? message.hash.slice(0, 8);
    const key = `${actorId}\u0000${name}\u0000${reply.argsKey}`;
    if ((lastSent.get(key) ?? -1) < reply.version) lastSent.set(key, reply.version);
    remember(actorId, `watch ${name} ${reply.argsKey} resume=${message.resume === true} since=${message.since} -> run ${reply.run} v${reply.version}`);
    return reply;
  };
}
// SIM_TRACE_ACTOR=$actor_u292: log what happens to one person's watches.
const TRACE = process.env.SIM_TRACE_ACTOR;
let traceStart = 0;
const t = () => (traceStart ? ((Date.now() - traceStart) / 1000).toFixed(2) : "-");
if (TRACE) {
  const watch = server.functions.watch.bind(server.functions);
  server.functions.watch = async (message, actorId, via) => {
    const reply = await watch(message, actorId, via);
    if (actorId === TRACE) console.log(`TRACE ${t()} watch ${names.get(message.hash.split("@")[0]!) ?? message.hash.slice(0, 8)} ${JSON.stringify(message.args)} resume=${message.resume} since=${message.since} → run ${reply.run} v${reply.version} reset=${reply.reset} result=${JSON.stringify(reply.result).slice(0, 40)}`);
    return reply;
  };
}
server.functions.inspect = (event) => {
  if (event.type === "fail") console.log(`sim server: re-run failed ${names.get(event.hash) ?? event.hash.slice(0, 8)} at ${((Date.now() - historyFrom) / 1000).toFixed(1)} s: ${event.message.slice(0, 200)}`);
  if (event.type === "connect" || event.type === "disconnect") remember(event.actorId, `${event.type} ${event.connection}`);
  if (event.type === "watch" || event.type === "unwatch") remember(event.actorId, `${event.type} on ${event.connection} ${names.get(event.hash) ?? event.hash.slice(0, 8)} ${event.argsKey}`);
  if (event.type === "move") remember(event.actorId, `move ${names.get(event.hash) ?? event.hash.slice(0, 8)} ${event.from} -> ${event.to} at v${event.version}`);
  if (TRACE && "actorId" in event && event.actorId === TRACE && event.type !== "commit") {
    console.log(`TRACE ${t()} ${event.type} ${JSON.stringify({ ...event, type: undefined, actorId: undefined }).slice(0, 220)}`);
  }
  if (event.type === "deliver") {
    pushedTotal++;
    const runKey = event.execution;
    if ((newsByRun.get(runKey) ?? -1) < event.version) newsByRun.set(runKey, event.version);
    const argsKey = event.execution.split("\u0000")[1] ?? "";
    const key = `${event.actorId}\u0000${names.get(event.hash) ?? event.hash}\u0000${argsKey}`;
    if ((lastSent.get(key) ?? -1) < event.version) lastSent.set(key, event.version);
    const entry = countsOf(event.hash);
    entry.sent++;
    entry.sentBytes += event.bytes;
    if (event.kind === "whole") entry.whole++;
  }
  if (event.type === "rerun") {
    const entry = countsOf(event.hash);
    entry.reruns++;
    entry.ms += event.ms;
    if (event.changed) entry.changed++;
  }
};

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
historyFrom = startAt;
traceStart = startAt;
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
  pushed: number;
  bytes: number;
  sharing: ReturnType<typeof server.functions.sharing>;
};
const seconds: Second[] = [];
let lastCpu = process.cpuUsage();
let lastSharing: ReturnType<typeof server.functions.sharing> | undefined;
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
    pushed: pushedTotal - lastPushed,
    bytes: stats.bytes - lastStats.bytes,
    // Walks every run: every 5 s, carried between.
    sharing: (lastSharing = seconds.length % 5 === 0 || !lastSharing ? timedSelf("sharing", () => server.functions.sharing()) : lastSharing),
  });
  lag.reset();
  lastVersion = server.storage.version;
  lastStats = { ...stats };
  lastPushed = pushedTotal;
}, 1000);

/** The simulator's own work on the server it measures, timed when it is long. */
function timedSelf<T>(label: string, work: () => T): T {
  const began = performance.now();
  const out = work();
  const took = performance.now() - began;
  if (took > 50) console.log(`sim server: self-check ${label} took ${took.toFixed(0)} ms at ${((Date.now() - startAt) / 1000).toFixed(1)} s`);
  return out;
}

// ---- audits: shared runs against a fresh run, while clients are active ----------------------

const audit = { checked: 0, skipped: 0, mismatches: [] as Awaited<ReturnType<typeof server.functions.audit>>["mismatches"] };
void (async () => {
  await sleepUntil(at(TIMELINE.rampEnd));
  while (Date.now() < at(TIMELINE.check)) {
    // The audit recomputes runs from scratch on the server it is measuring:
    // kept to a few a second so it does not become the load.
    const auditAt = performance.now();
    const report = await server.functions.audit(1);
    const auditMs = performance.now() - auditAt;
    if (auditMs > 50) console.log(`sim server: self-check audit(1) took ${auditMs.toFixed(0)} ms at ${((Date.now() - startAt) / 1000).toFixed(1)} s`);
    audit.checked += report.checked;
    audit.skipped += report.skipped;
    for (const mismatch of report.mismatches) if (audit.mismatches.length < 25) audit.mismatches.push(mismatch);
    await new Promise((resolve) => setTimeout(resolve, 1000 / Number(process.env.SIM_AUDITS_PER_S ?? 2)));
  }
})();

// ---- a full audit once writes have stopped and everything has settled ------------------------------

const finalAudit = {
  checked: 0,
  skipped: 0,
  mismatches: [] as Awaited<ReturnType<typeof server.functions.audit>>["mismatches"],
  count: 0,
  orphanCount: 0,
  orphans: [] as string[],
  runVersion: {} as Record<string, number>,
  strandedCount: 0,
  stranded: [] as string[],
};
void (async () => {
  await sleepUntil(at(TIMELINE.quiesce) + 5000);
  await server.functions.idle();
  const report = await server.functions.audit(1_000_000);
  finalAudit.checked = report.checked;
  finalAudit.skipped = report.skipped;
  finalAudit.count = report.mismatches.length;
  finalAudit.mismatches = report.mismatches.slice(0, 25);
  console.log(`sim server: final audit, ${report.checked} runs, ${report.mismatches.length} wrong, ${report.skipped} skipped`);
  // Every watch a connection holds must have a live run with its person on it.
  const state = server.inspectState();
  const onRun = new Set<string>();
  for (const run of state.executions) for (const actorId of Object.keys(run.actors)) onRun.add(`${actorId}\u0000${run.hash}\u0000${JSON.stringify(run.args)}`);
  const byGroup = new Map<string, string>();
  for (const run of state.executions) byGroup.set(`${run.hash}\u0000${JSON.stringify(run.args)}`, run.hash);
  let orphans = 0;
  for (const connection of state.connections) {
    for (const key of Object.keys(connection.watching)) {
      const [hash, args] = key.split("\u0000");
      // argsKey is canonical JSON of the args; inspect's args are the same object, stringified.
      const match = state.executions.some((run) => run.hash === hash && run.actors[connection.actorId] !== undefined && argsKeyOf(run.args) === args);
      if (!match) {
        orphans++;
        const name = names.get(hash!) ?? hash!;
        if (finalAudit.orphans.length < 10) finalAudit.orphans.push(`${connection.actorId} ${name} ${args}`);
        // Its history, as for a stranded person: the log is all a later
        // reader has when this happens once in a few runs.
        if (orphans <= 3) {
          console.log(`sim server: ORPHAN ${connection.actorId} ${name} ${args} on connection ${connection.id}`);
          for (const line of history.get(connection.actorId) ?? []) {
            if ((line.includes(name) && line.includes(args!)) || line.includes("connect") || line.includes("move")) console.log(`sim server:   ${line}`);
          }
        }
      }
    }
  }
  finalAudit.orphanCount = orphans;
  // Each person's run version per view, to set against what was sent them.
  for (const run of state.executions) {
    for (const actorId of Object.keys(run.actors)) {
      finalAudit.runVersion[`${actorId}\u0000${names.get(run.hash) ?? run.hash}\u0000${argsKeyOf(run.args)}`] = run.version;
    }
  }
  console.log(`sim server: ${orphans} watches with no run carrying their person`);
  // The other way round: a run counting a person for a view no connection of
  // theirs holds. It re-runs for nobody, for good (a move that an unwatch
  // overtook left one behind).
  let stranded = 0;
  for (const run of state.executions) {
    const name = names.get(run.hash) ?? run.hash;
    const args = argsKeyOf(run.args);
    for (const actorId of Object.keys(run.actors)) {
      const held = state.connections.some((connection) => connection.actorId === actorId && (connection.watching[`${run.hash}\u0000${args}`] ?? 0) > 0);
      if (held) continue;
      stranded++;
      if (finalAudit.stranded.length < 10) finalAudit.stranded.push(`${actorId} ${name} ${args}`);
      if (stranded > 2) continue;
      console.log(`sim server: STRANDED ${actorId} ${name} ${args} on run ${JSON.stringify(run.actors[actorId])}`);
      for (const line of history.get(actorId) ?? []) {
        if ((line.includes(name) && line.includes(args)) || line.includes("connect") || line.includes("move")) console.log(`sim server:   ${line}`);
      }
    }
  }
  finalAudit.strandedCount = stranded;
  // Missed: a run delivered something newer than this person was last sent.
  let missed = 0;
  for (const run of state.executions) {
    const news = newsByRun.get(run.id);
    if (news === undefined) continue;
    const name = names.get(run.hash) ?? run.hash;
    const args = argsKeyOf(run.args);
    for (const actorId of Object.keys(run.actors)) {
      const sent = lastSent.get(`${actorId}\u0000${name}\u0000${args}`) ?? -1;
      if (sent >= news) continue;
      missed++;
      if (missed > 2) continue;
      console.log(`sim server: MISSED ${actorId} ${name} ${args}: run ${run.id.slice(-8)} delivered v${news}, they were last sent v${sent}`);
      for (const connection of state.connections) {
        if (connection.actorId === actorId) console.log(`sim server:   now: connection ${connection.id} holds ${JSON.stringify(connection.watching[`${run.hash}\u0000${args}`] ?? 0)}`);
      }
      for (const line of history.get(actorId) ?? []) {
        if ((line.includes(name) && line.includes(args)) || line.includes("connect") || line.includes("move")) console.log(`sim server:   ${line}`);
      }
    }
  }
  console.log(`sim server: ${missed} people a run sent news to without them`);
  // Everyone's history, for a watch the server let go of while the client
  // still shows it: neither missed nor stranded, it is in no run at all.
  try {
    writeFileSync("/results/history.json", JSON.stringify(Object.fromEntries(history)));
  } catch {}
  try {
    writeFileSync(
      "/results/runs.json",
      JSON.stringify(
        state.executions.map((run) => ({
          id: run.id,
          name: names.get(run.hash) ?? run.hash,
          args: argsKeyOf(run.args),
          version: run.version,
          news: newsByRun.get(run.id),
          actors: run.actors,
          result: JSON.stringify(run.result).slice(0, 80),
        })),
      ),
    );
  } catch {}
  console.log(`sim server: ${stranded} people on runs for views they do not watch`);
  // Each team's open issues, for a client's differing count to be set against.
  {
    const open = new Map<string, string[]>();
    const openIds = new Set(server.storage.match([undefined, "issue/status", "open"]).map((triple) => triple[0]));
    for (const [id, , team] of server.storage.match([undefined, "issue/team", undefined])) {
      if (!openIds.has(id)) continue;
      const teamKey = (team as { _id: string })._id;
      const list = open.get(teamKey) ?? [];
      list.push(id);
      open.set(teamKey, list);
    }
    try {
      writeFileSync("/results/open-issues.json", JSON.stringify(Object.fromEntries(open)));
    } catch {}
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
    finalAudit,
    lastSent: Object.fromEntries(lastSent),
    unhandled: Object.fromEntries(unhandled),
    phases: writeTraceSummary() ?? {},
    byQuery: Object.fromEntries([...byQuery].map(([hash, entry]) => [names.get(hash) ?? hash.slice(0, 8), entry])),
  },
});
console.log("sim server: report sent");
// Stay up until the conductor ends the run: a container that exits stops them all.
// A pending promise alone does not keep Node alive once the sockets close.
setInterval(() => {}, 1 << 30);
