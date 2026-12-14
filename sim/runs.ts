/**
 * How long one run of each of the product's queries takes on the simulator's
 * data, on SQLite as in production: the first run for a caller, and a re-run
 * after a write. A quick loop for work on query cost; the full simulator is
 * the judge.
 *
 *   node --import tsx sim/runs.ts        (after sim/build.sh, for the registry)
 */

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { createAppServer } from "./app/server.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import { issueDetail, myIssues, teamCount, teamIssues, urgent } from "./app/queries.ts";
import { CLIENTS, ISSUES, TEAMS, WORDS, actorOf, issueId, memberId, membershipsOf, rng, teamId, teamMembers, userId } from "./model.ts";

const file = join(tmpdir(), `sim-runs-${process.pid}.db`);
const server = createAppServer(new SqliteStorage(file));
const members = teamMembers();
{
  let tx = server.transaction();
  let rows = 0;
  const flush = () => {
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
      tx.edit(Member, memberId(user, team)).team = { _id: teamId(team) } as never;
      tx.edit(Member, memberId(user, team)).user = { _id: userId(user) } as never;
    }
    if (++rows >= 500) flush();
  }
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

const member = members[0]![0]!;
const actorId = actorOf(member);
const cases: [string, { hash: string }, Record<string, unknown>][] = [
  [`board of the biggest team (${members[0]!.length} members)`, teamIssues, { team: { _id: teamId(0) } }],
  ["count of the biggest team", teamCount, { team: { _id: teamId(0) } }],
  ["my issues", myIssues, {}],
  ["urgent, across teams", urgent, {}],
  ["one issue", issueDetail, { id: issueId(1) }],
];
const schema = app.schema.hash;
const time = async (run: () => Promise<unknown>, times = 5) => {
  const all: number[] = [];
  for (let index = 0; index < times; index++) {
    const started = performance.now();
    await run();
    all.push(performance.now() - started);
  }
  all.sort((a, b) => a - b);
  return all[Math.floor(all.length / 2)]!;
};
console.log(`${CLIENTS} users, ${TEAMS} teams, ${ISSUES} issues; caller ${actorId}`);
// SIM_RUNS_PROFILE=n: n first runs of the board only, for a CPU profile.
if (process.env.SIM_RUNS_PROFILE) {
  const n = Number(process.env.SIM_RUNS_PROFILE);
  const started = performance.now();
  for (let index = 0; index < n; index++) await server.functions.run({ kind: "fn", schema, hash: teamIssues.hash, args: { team: { _id: teamId(0) } } } as never, actorId);
  console.log(`${n} board runs: ${((performance.now() - started) / n).toFixed(1)} ms each`);
  rmSync(file, { force: true });
  process.exit(0);
}
for (const [label, query, args] of cases) {
  // A fresh run each time: run() answers from a live run when there is one.
  const first = await time(() => server.functions.run({ kind: "fn", schema, hash: query.hash, args } as never, actorId));
  const send = () => {};
  server.subscribe(actorId, send);
  const reply = await server.functions.watch({ kind: "fn", schema, hash: query.hash, args, watch: true } as never, actorId, send);
  const sent = JSON.stringify(reply);
  const triples = (reply as { triples?: unknown[] }).triples?.length ?? 0;
  const rerun = await time(async () => {
    const tx = server.transaction();
    tx.edit(Issue, issueId(1)).title = `Renamed ${Math.random()}`;
    server.commit(tx);
    await server.functions.idle();
  });
  console.log(`${label.padEnd(42)} first run ${first.toFixed(1).padStart(7)} ms   write + re-run ${rerun.toFixed(1).padStart(7)} ms   first reply ${(sent.length / 1024).toFixed(0).padStart(5)} KB, ${String(triples).padStart(5)} triples`);
}
{
  rmSync(file, { force: true });
}
process.exit(0);
