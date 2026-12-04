/**
 * Shared issue-tracker workload for triple-sdk.
 *
 * 20 teams × 25 issues. N subscribers, one team each, each watching that
 * team's open-issue count. The transport is an in-process function call,
 * not a socket. One warmup write, then five measured writes.
 *
 *   pnpm --filter triple-sdk exec tsx ../../bench/compare/triple.ts
 */

import { TripleClient, type Transport } from "../../packages/sdk/src/sdk/client/index.ts";
import { TripleServer } from "../../packages/sdk/src/sdk/server/server.ts";
import { defineRegistry, Query } from "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { profileDump, profileOn, profileReset } from "../../packages/sdk/src/sdk/shared/profile.ts";
import { Schema } from "../../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../../packages/sdk/src/sdk/shared/types.ts";

const TEAMS = 20;
const PER_TEAM = 25;
const SIZES = (process.env.SIZES ?? "100,1000,5000").split(",").map((n) => Number(n));
/** "each" re-encodes every subscriber. "once" uses the shared JSON string. Unset keeps the object. */
const FRAMES = process.env.FRAMES;
const RUNS = 5;

const auth = Schema.withAuth({ isAdmin: Schema.boolean() });
const User = auth.from({ name: Schema.string(), auth: Schema.ref("$Auth") });
const Team = auth.from({
  name: Schema.string(),
  members: Schema.many(() => Member, "team"),
});
const Member = auth.from({
  team: Schema.ref(Team),
  user: Schema.ref(User),
});
const Issue = auth.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
})
  .roles({ member: "team.members.user" })
  .rules(({ role }) => ({ read: role.member, update: role.member }));
const app = auth.define({ user: User, team: Team, member: Member, issue: Issue });
const schema = app.schema;

const openCount = app.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});
const registry = defineRegistry({ [openCount.hash]: openCount });

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function seed(server: TripleServer, subscribers: number): void {
  const tx = server.transaction();
  for (let team = 0; team < TEAMS; team++) {
    tx.edit(Team, `team_${team}`).name = `Team ${team}`;
    for (let index = 0; index < PER_TEAM; index++) {
      const issue = tx.edit(Issue, `issue_${team}_${index}`);
      issue.title = `Issue ${team}.${index}`;
      issue.status = "open";
      issue.team = { id: `team_${team}` };
    }
  }
  for (let index = 0; index < subscribers; index++) {
    const team = index % TEAMS;
    const user = `user_${index}`;
    tx.edit(app.$Auth, `$Auth_${index}`).isAdmin = false;
    tx.edit(User, user).name = user;
    tx.edit(User, user).auth = { id: `$Auth_${index}` };
    const member = tx.edit(Member, `member_${index}`);
    member.team = { id: `team_${team}` };
    member.user = { id: user };
  }
  server.commit(tx);
}

function transport(server: TripleServer, actor: string): Transport {
  return {
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    fn: async (message) =>
      message.watch ? server.functions.watch(message, actor) : server.functions.run(message, actor),
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, actor);
    },
    deltas: (getSince, onMessage) => {
      const since = getSince();
      return server.subscribe(
        actor,
        (message, encoded) => {
          if (FRAMES === "each") onMessage(JSON.parse(JSON.stringify(message)) as typeof message);
          else if (FRAMES === "once") onMessage(JSON.parse(encoded ?? JSON.stringify(message)) as typeof message);
          else onMessage(message);
        },
        since > 0 ? since : undefined,
      );
    },
  };
}

async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return true;
}

async function measure(subscribers: number): Promise<void> {
  const server = new TripleServer({ schema, queries: registry });
  seed(server, subscribers);
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const clients: TripleClient[] = [];
  const lives: { data: number | undefined; ready: Promise<void> }[] = [];
  const first: number[] = [];
  for (let index = 0; index < subscribers; index++) {
    const team = index % TEAMS;
    const actor = `$Auth_${index}`;
    const client = new TripleClient({ schema, transport: transport(server, actor) });
    client.connect();
    const started = performance.now();
    const live = client.watch(openCount, { team: { id: `team_${team}` } });
    void live.ready.then(() => first.push(performance.now() - started));
    clients.push(client);
    lives.push(live);
  }
  const ready = await until(() => first.length === subscribers, 120_000);
  const heapAfter = process.memoryUsage().heapUsed;
  const rssAfter = process.memoryUsage().rss;

  const team0 = lives.filter((_, index) => index % TEAMS === 0);
  const latencies: number[] = [];
  const reruns: number[] = [];
  const cpuMs: number[] = [];
  const commitMs: number[] = [];
  const idleMs: number[] = [];
  let updated = 0;
  for (let run = 0; run < RUNS + 1; run++) {
    const status = run % 2 === 0 ? "done" : "open";
    const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
    const times = new Array<number | undefined>(team0.length);
    let pending = team0.length;
    const started = performance.now();
    const timer = setInterval(() => {
      for (let index = 0; index < team0.length; index++) {
        if (times[index] !== undefined) continue;
        if (team0[index]!.data === expected) {
          times[index] = performance.now() - started;
          pending--;
        }
      }
    }, 2);
    server.functions.resetStats();
    const cpuStart = process.cpuUsage();
    const tx = server.transaction();
    tx.edit(Issue, "issue_0_1").status = status;
    const commitStarted = performance.now();
    server.commit(tx);
    const committedMs = performance.now() - commitStarted;
    const idleStarted = performance.now();
    await server.functions.idle();
    const idledMs = performance.now() - idleStarted;
    await until(() => pending === 0, 30_000);
    clearInterval(timer);
    const cpu = process.cpuUsage(cpuStart);
    // The delta push is the next turn. Wait for it so the following write is
    // not folded into this one, without counting it in the watch latency above.
    await new Promise((resolve) => setImmediate(resolve));
    if (profileOn() && run === 0) profileReset();
    if (run === 0) continue;
    for (const time of times) {
      if (time !== undefined) latencies.push(time);
    }
    updated += team0.length - pending;
    reruns.push(server.functions.stats.runs);
    cpuMs.push((cpu.user + cpu.system) / 1000);
    commitMs.push(committedMs);
    idleMs.push(idledMs);
  }
  if (profileOn()) {
    profileDump(
      `${subscribers} commitP50=${percentile(commitMs, 50).toFixed(2)} idleP50=${percentile(idleMs, 50).toFixed(2)}`,
    );
  }

  for (const client of clients) client.disconnect();

  const row = {
    system: FRAMES ? `triple-sdk frames ${FRAMES}` : "triple-sdk",
    subscribers,
    ready,
    ttfrP50ms: Number(percentile(first, 50).toFixed(2)),
    ttfrP99ms: Number(percentile(first, 99).toFixed(2)),
    writeP50ms: Number(percentile(latencies, 50).toFixed(2)),
    writeP99ms: Number(percentile(latencies, 99).toFixed(2)),
    samples: latencies.length,
    updated,
    rerunsPerWrite: reruns.length ? reruns.reduce((sum, n) => sum + n, 0) / reruns.length : 0,
    cpuMsPerWrite: cpuMs.length ? Number((cpuMs.reduce((sum, n) => sum + n, 0) / cpuMs.length).toFixed(2)) : 0,
    heapMb: Number(((heapAfter - heapBefore) / 1024 / 1024).toFixed(1)),
    rssMb: Number(((rssAfter - rssBefore) / 1024 / 1024).toFixed(1)),
    version: process.version,
    note: FRAMES
      ? `in-process fan-out. ${FRAMES === "once" ? "The update JSON is encoded once and parsed per subscriber." : "Each subscriber JSON.stringifies the update itself."}`
      : "in-process, no socket and no Postgres. The 100ms cap counts time inside db calls. Access class is via team.",
  };
  console.log(JSON.stringify(row));
}

console.log(`triple-sdk ${process.version} yjs collab not on this path; function queries + query grant via team`);
for (const size of SIZES) {
  await measure(size);
}
