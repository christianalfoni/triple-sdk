/**
 * Scale of the snapshotless sync path.
 *
 *   pnpm --filter triple-sdk sync:bench
 *
 * Many actors, few teams, one shared query shape per team (the open board),
 * a steady rate of title writes on the hot team. Reports reset time, heap,
 * and per-write fan-out. `ACTORS=1000 WRITES=40` overrides the size.
 */

import { TripleServer, Sync } from "../sdk/server/server.ts";
import { encodeStreamMessage } from "../sdk/server/sync.ts";
import { MemoryStorage } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { toSyncSubscribe } from "../sdk/shared/sync.ts";

const actorsN = Number(process.env.ACTORS ?? 1000);
const writesN = Number(process.env.WRITES ?? 40);
const teamsN = Number(process.env.TEAMS ?? 20);
const issuesPerTeam = Number(process.env.ISSUES ?? 25);

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
const Member = Schema.from({
  user: Schema.ref(User),
  team: Schema.ref(Team),
});
const Issue = Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
  status: Schema.string(),
  updatedAt: Schema.number(),
}).access((r) => [
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]).relevance((r) => [r.while("status", ["open", "draft"]), r.for("updatedAt", "30d")]);
const schema = Schema.build({ user: User, team: Team, member: Member, issue: Issue });

const board = Sync.build({
  board: Sync.from(Issue).where("status", "open"),
});

function mb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

const server = new TripleServer({ schema, storage: new MemoryStorage(), syncLimits: { maxQueries: 4 } });
const seed = server.transaction();
for (let t = 0; t < teamsN; t++) {
  seed.edit(Team, `team_${t}`).name = `Team ${t}`;
}
for (let i = 0; i < actorsN; i++) {
  const team = i % teamsN;
  seed.edit(User, `user_${i}`).name = `U${i}`;
  seed.edit(Member, `member_${i}`).user = { id: `user_${i}` };
  seed.edit(Member, `member_${i}`).team = { id: `team_${team}` };
}
for (let t = 0; t < teamsN; t++) {
  for (let n = 0; n < issuesPerTeam; n++) {
    const id = `issue_${t}_${n}`;
    seed.edit(Issue, id).title = `t${t}-${n}`;
    seed.edit(Issue, id).owner = { id: `user_${t}` };
    seed.edit(Issue, id).team = { id: `team_${t}` };
    seed.edit(Issue, id).status = "open";
    seed.edit(Issue, id).updatedAt = Date.now();
  }
}
server.commit(seed);

const stops: (() => void)[] = [];
const received: number[] = new Array(actorsN).fill(0);
let wireBytes = 0;
const connectStart = performance.now();
const cpuConnect = process.cpuUsage();
for (let i = 0; i < actorsN; i++) {
  const team = i % teamsN;
  const query = Sync.build({
    board: Sync.from(Issue).where("status", "open").where("team", { id: `team_${team}` }),
  });
  stops.push(
    server.subscribe(`user_${i}`, (message) => {
      received[i]!++;
      if (message.kind === "diff" || message.kind === "reset") wireBytes += encodeStreamMessage(message).length;
    }, toSyncSubscribe(query, schema.hash, { board: null })),
  );
}
const connectMs = performance.now() - connectStart;
const connectCpu = process.cpuUsage(cpuConnect);
const heapAfterConnect = process.memoryUsage().heapUsed;

let messages = 0;
wireBytes = 0;
const writeStart = performance.now();
const cpuWrite = process.cpuUsage();
for (let w = 0; w < writesN; w++) {
  const id = `issue_0_${w % issuesPerTeam}`;
  const tx = server.transaction();
  tx.edit(Issue, id).title = `hot-${w}`;
  const before = received.reduce((sum, n) => sum + n, 0);
  server.commit(tx);
  messages += received.reduce((sum, n) => sum + n, 0) - before;
}
const writeMs = performance.now() - writeStart;
const writeCpu = process.cpuUsage(cpuWrite);

const perTeam = actorsN / teamsN;
const result = {
  actors: actorsN,
  teams: teamsN,
  actorsPerTeam: perTeam,
  issues: teamsN * issuesPerTeam,
  writes: writesN,
  connectMs: Math.round(connectMs),
  connectCpuMs: Math.round((connectCpu.user + connectCpu.system) / 1000),
  heapMb: mb(heapAfterConnect),
  writeMs: Math.round(writeMs),
  msPerWrite: (writeMs / writesN).toFixed(2),
  cpuMsPerWrite: ((writeCpu.user + writeCpu.system) / 1000 / writesN).toFixed(2),
  cpuUsPerConnPerWrite: (
    (writeCpu.user + writeCpu.system) / writesN / actorsN
  ).toFixed(2),
  fanoutMessages: messages,
  messagesPerWrite: (messages / writesN).toFixed(1),
  wireBytes,
  bytesPerWrite: Math.round(wireBytes / writesN),
};

console.log(JSON.stringify(result, null, 2));
for (const stop of stops) stop();
void board;
