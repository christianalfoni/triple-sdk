/**
 * Sustained-load server. SQLite WAL, each commit fsynced before its ack, WebSocket on PORT.
 *   tsx triple-serve.ts
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { TripleServer } from "../../../packages/sdk/src/sdk/server/server.ts";
import { SqliteStorage } from "../../../packages/sdk/src/sdk/server/sqlite.ts";
import { listenTripleSockets } from "../../../packages/sdk/src/sdk/server/ws.ts";
import { onLongBlock, tracePhase } from "../../../packages/sdk/src/sdk/server/writetrace.ts";
import { PerformanceObserver } from "node:perf_hooks";
import {
  Actor,
  Issue,
  IssueClaim,
  Member,
  PER_TEAM,
  SUBSCRIBERS,
  TEAMS,
  TeamModel,
  UserModel,
  app,
  claimApp,
  claimRegistry,
  mutations,
  registry,
} from "./model.ts";

process.env.WRITE_TRACE = "1";

// Pauses, so a slow p99 can be told apart: `gc` is each garbage-collection
// pause, `lag` is how late a 10 ms timer fired (the event loop was busy or
// stopped for that long). Both reach the driver through /stat.
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) tracePhase("gc", entry.duration);
}).observe({ entryTypes: ["gc"] });
// Each stall over 50 ms, with the wall-clock time it ended, so the driver can
// place it on the run's timeline (clients connecting, warmup, measured).
const stallLog = process.env.STALL_LOG;
// Every block of 20 ms or more that held the event loop, by name, so the
// driver can say what each stall was.
if (stallLog) {
  onLongBlock(20, (name, ms, cpuMs) =>
    appendFileSync(stallLog, `${Date.now()} block ${name}:${ms.toFixed(1)}${cpuMs === undefined ? "" : `:${cpuMs.toFixed(1)}`}\n`),
  );
}
let tickAt = performance.now();
setInterval(() => {
  const now = performance.now();
  const lag = Math.max(0, now - tickAt - 10);
  tracePhase("lag", lag);
  if (stallLog && lag > 50) appendFileSync(stallLog, `${Date.now()} stall ${lag.toFixed(1)}\n`);
  tickAt = now;
}, 10).unref();
const port = Number(process.env.PORT ?? 8788);
const file = process.env.TRIPLE_DB ?? "/tmp/triple-bench.db";
mkdirSync(file.slice(0, file.lastIndexOf("/")) || ".", { recursive: true });

const claim = process.env.GRANT === "claim";
const storage = new SqliteStorage(file);
const server = new TripleServer({
  app: claim ? claimApp : app,
  queries: claim ? claimRegistry : registry,
  mutations,
  storage,
});
const tx = server.transaction();
for (let team = 0; team < TEAMS; team++) {
  tx.edit(TeamModel, `team_${team}`).name = `Team ${team}`;
  for (let index = 0; index < PER_TEAM; index++) {
    const issue = tx.edit(claim ? IssueClaim : Issue, `issue_${team}_${index}`);
    issue.title = `Issue ${team}.${index}`;
    issue.status = "open";
    issue.team = { _id: `team_${team}` };
  }
}
for (let index = 0; index < SUBSCRIBERS; index++) {
  const team = index % TEAMS;
  const user = `user_${index}`;
  tx.edit(Actor, `$actor_${index}`).isAdmin = false;
  tx.edit(UserModel, user).name = user;
  tx.edit(UserModel, user).actor = { _id: `$actor_${index}` };
  const member = tx.edit(Member, `member_${index}`);
  member.team = { _id: `team_${team}` };
  member.user = { _id: user };
}
if (claim) {
  for (let team = 0; team < TEAMS; team++) {
    tx.edit(Actor, `$actor_team_${team}`).teamId = `team_${team}`;
  }
}
server.commit(tx);
await listenTripleSockets(server, port);
process.stdout.write(`ready ${port} sqlite=${file} wal=on fsync=per-flush maxMs=100 issues=${TEAMS * PER_TEAM}\n`);
