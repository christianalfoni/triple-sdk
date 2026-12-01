/**
 * Lifted queries. Run with `pnpm --filter triple-sdk sync`.
 *
 * The server keeps one log and the access filter. A sync definition is a second
 * filter: only facts that match the client's queries are streamed, and a cursor
 * that is too far behind is answered with the current results.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { createHttpHandler } from "../sdk/server/http.ts";
import { definePolicy } from "../sdk/server/policy.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { Query } from "../sdk/shared/query.ts";
import { Sync, toSyncSubscribe, UncoveredQueryError } from "../sdk/shared/sync.ts";
import { TripleClient, HttpTransport, type Transport } from "../sdk/client/index.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import type { Id } from "../sdk/shared/types.ts";

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({
  name: Schema.string(),
  member: Schema.ref(User).multiple(),
});
const Issue = Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
  rank: Schema.number(),
});
const Comment = Schema.from({
  body: Schema.string(),
  issue: Schema.ref(Issue),
  author: Schema.ref(User),
});
const schema = Schema.build({ user: User, team: Team, issue: Issue, comment: Comment });

const Policy = definePolicy({ actor: User });
const policy = Policy.build(schema, {
  user: Policy.from(User, {
    read: () => true,
    create: () => true,
    update: () => true,
    delete: () => true,
  }),
  team: Policy.from(Team, {
    fields: { member: true },
    read: (ctx) => ctx.fields.member.some((member) => member.id === ctx.actor.id),
    create: () => true,
    update: () => true,
    delete: () => true,
  }),
  issue: Policy.from(Issue, {
    fields: { owner: true, team: { member: true } },
    read: (ctx) =>
      ctx.fields.owner?.id === ctx.actor.id ||
      ctx.fields.team?.member.some((member) => member.id === ctx.actor.id) === true,
    create: () => true,
    update: () => true,
    delete: () => true,
  }),
  comment: Policy.from(Comment, {
    read: () => true,
    create: () => true,
    update: () => true,
    delete: () => true,
  }),
});

function fail(message: string): never {
  console.error(`  FAIL ${message}`);
  process.exit(1);
}

function check(condition: boolean, message: string): void {
  if (!condition) fail(message);
  console.log(`  ok  ${message}`);
}

function transport(server: TripleServer, actor: Id, seen?: StreamMessage[]): Transport {
  return {
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    deltas: (getSince, onMessage, sync) =>
      server.subscribe(
        actor,
        (message) => {
          seen?.push(message);
          onMessage(message);
        },
        getSince() > 0 ? getSince() : undefined,
        sync,
      ),
  };
}

function seed(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(User, "user_ada").name = "Ada";
  tx.edit(User, "user_bea").name = "Bea";
  tx.edit(User, "user_cy").name = "Cy";
  tx.edit(Team, "team_a").name = "A";
  tx.edit(Team, "team_a").member.push({ id: "user_ada" });
  tx.edit(Team, "team_a").member.push({ id: "user_bea" });
  tx.edit(Team, "team_b").name = "B";
  tx.edit(Team, "team_b").member.push({ id: "user_cy" });
  const issues: [string, string, string, string, number][] = [
    ["issue_1", "Ship it", "user_ada", "team_a", 1],
    ["issue_2", "Write it", "user_bea", "team_a", 2],
    ["issue_3", "Design it", "user_ada", "team_a", 3],
    ["issue_4", "Other team", "user_cy", "team_b", 4],
  ];
  for (const [id, title, owner, team, rank] of issues) {
    tx.edit(Issue, id).title = title;
    tx.edit(Issue, id).owner = { id: owner };
    tx.edit(Issue, id).team = { id: team };
    tx.edit(Issue, id).rank = rank;
  }
  tx.edit(Comment, "comment_1").body = "on the design";
  tx.edit(Comment, "comment_1").issue = { id: "issue_3" };
  tx.edit(Comment, "comment_1").author = { id: "user_ada" };
  tx.edit(Comment, "comment_b").body = "not on this board";
  tx.edit(Comment, "comment_b").issue = { id: "issue_4" };
  tx.edit(Comment, "comment_b").author = { id: "user_cy" };
  server.commit(tx);
}

function teamIssues() {
  return Query.from(Issue).where("team", { id: "team_a" }).include(Comment, "issue");
}

const titles = (rows: { id: string; title?: string }[]) =>
  rows.map((row) => row.title).sort().join(",");

async function scenario(label: string, storage: StorageAdapter): Promise<void> {
  console.log(`\n${label}`);
  const server = new TripleServer({ schema, policy, storage, syncReplayLimit: 2 });
  seed(server);

  const mine = teamIssues();
  const adaSeen: StreamMessage[] = [];
  const ada = new TripleClient({
    schema,
    transport: transport(server, "user_ada", adaSeen),
    sync: Sync.build({ teamIssues: mine, myIssues: Query.from(Issue).where("owner", { id: "user_ada" }) }),
  });

  check(ada.isCovered(mine), "the sync query itself is covered");
  check(ada.isCovered(mine.select({ title: true })), "selecting it is still covered");
  check(
    ada.isCovered(mine.where("owner", { id: "user_ada" })),
    "an extra where is a narrowing",
  );
  check(
    ada.isCovered(Query.from(Issue).where("team", { id: "team_a" }).orderBy("rank", "desc").limit(1)),
    "a smaller window over an unlimited sync is covered",
  );
  check(!ada.isCovered(Query.from(Issue)), "dropping the where is not covered");
  check(!ada.isCovered(Query.from(Issue).where("team", { id: "team_b" })), "a different where is not covered");
  check(!ada.isCovered(Query.from(Comment).where("issue", { id: "issue_3" })), "an included entity is not a root");
  const windowed = Query.from(Issue).where("team", { id: "team_a" }).orderBy("rank", "desc").limit(2);
  check(ada.isCovered(windowed), "an unlimited sync covers a window of itself");
  // All the rows are local, so a later page is too. A windowed sync is not:
  // it never shipped the rows past the limit.
  const windowSync = new TripleClient({
    schema,
    transport: transport(server, "user_ada"),
    sync: Sync.build({ top: windowed }),
  });
  check(!windowSync.isCovered(windowed.limit(3)), "a larger limit than the synced window is not covered");
  check(
    !windowSync.isCovered(windowed.after({ value: 1, id: "issue_1" })),
    "a later page of a window is not covered",
  );
  check(windowSync.isCovered(windowed.limit(1)), "a shorter window in the same order is covered");

  let uncovered = "";
  try {
    ada.read(Query.from(Issue).select({ title: true }));
  } catch (cause) {
    uncovered = cause instanceof UncoveredQueryError ? cause.message : String(cause);
  }
  check(uncovered.includes("client.query"), "an uncovered read throws and names client.query");

  const board = ada.read(mine.select({ title: true }));
  ada.connect();
  await board.ready;
  check(titles(board.data) === "Design it,Ship it,Write it", `ada's board is the team (${titles(board.data)})`);
  check(
    ada.snapshot().some((triple) => triple[0] === "comment_1" && triple[2] === "on the design"),
    "the included comment is in the local store",
  );
  check(
    !ada.snapshot().some((triple) => triple[2] === "not on this board"),
    "a comment on another team is not",
  );
  check(
    !ada.snapshot().some((triple) => triple[2] === "Other team"),
    "another team's issue is not",
  );
  check(adaSeen.some((message) => message.kind === "reset"), "the first connect is a reset, not a replay");

  const mineOnly = ada.read(
    Query.from(Issue).where("team", { id: "team_a" }).where("owner", { id: "user_ada" }).select({ title: true }),
  );
  await mineOnly.ready;
  check(titles(mineOnly.data) === "Design it,Ship it", "a narrowed read sees only Ada's issues");

  const other = new TripleClient({
    schema,
    transport: transport(server, "user_cy"),
    sync: Sync.build({ teamIssues: Query.from(Issue).where("team", { id: "team_b" }) }),
  });
  const otherBoard = other.read(Query.from(Issue).where("team", { id: "team_b" }).select({ title: true }));
  other.connect();
  await otherBoard.ready;
  check(titles(otherBoard.data) === "Other team", "Cy sees team B only");

  // Access, not just the where: Bea is on team A. An outsider with the same
  // query is not, so the reset is empty even though the where matches.
  const outsider = new TripleClient({
    schema,
    transport: transport(server, "user_outsider"),
    sync: Sync.build({ teamIssues: Query.from(Issue).where("team", { id: "team_a" }) }),
  });
  const outside = outsider.read(Query.from(Issue).where("team", { id: "team_a" }).select({ title: true }));
  outsider.connect();
  await outside.ready;
  check(outside.data.length === 0, "access still applies: an outsider's matching query is empty");

  // Ada may read every comment, but her sync only carries comments included
  // by a team-A issue. The other team's comment is a one-off, not a sync.
  const looked = await ada.query(
    Query.from(Comment).where("body", "not on this board").select({ body: true }),
  );
  check(
    looked.length === 1 && looked[0]!.body === "not on this board",
    "client.query reads a row the sync does not hold",
  );
  check(
    !ada.snapshot().some((triple) => triple[2] === "not on this board"),
    "and does not store it",
  );

  const renamed = server.transaction();
  renamed.edit(Issue, "issue_1").title = "Ship it now";
  server.commit(renamed, "user_bea");
  check(
    board.data.some((row) => row.title === "Ship it now"),
    "a covered read stays live off the stream",
  );
  check(other.version === ada.version, "Cy's cursor advanced on a write he cannot see");
  check(
    !other.snapshot().some((triple) => triple[2] === "Ship it now"),
    "but the triple was not sent to him",
  );

  // Window: top 2 by rank, then a low row jumps the queue. The row that falls
  // out is a removal; the row that enters is a backfill. Neither was the write.
  const ranked = new TripleClient({
    schema,
    transport: transport(server, "user_ada"),
    sync: Sync.build({
      top: Query.from(Issue).where("team", { id: "team_a" }).orderBy("rank", "desc").limit(2),
    }),
  });
  const top = ranked.read(
    Query.from(Issue).where("team", { id: "team_a" }).orderBy("rank", "desc").limit(2).select({ title: true, rank: true }),
  );
  ranked.connect();
  await top.ready;
  check(
    top.data.map((row) => row.title).join(",") === "Design it,Write it",
    `window is the top two (${top.data.map((row) => row.title).join(",")})`,
  );
  const bump = server.transaction();
  bump.edit(Issue, "issue_1").rank = 10;
  server.commit(bump, "user_bea");
  check(
    top.data.map((row) => row.title).join(",") === "Ship it now,Design it",
    `the window backfilled and dropped the row that fell out (${top.data.map((row) => row.title).join(",")})`,
  );
  check(
    !ranked.snapshot().some((triple) => triple[0] === "issue_2"),
    "the fallen-out issue is gone from the store",
  );

  // Include leaves with its root. Ada is still connected; her sync has the include.
  const moved = server.transaction();
  moved.edit(Issue, "issue_3").team = { id: "team_b" };
  server.commit(moved, "user_ada");
  check(
    !ada.snapshot().some((triple) => triple[0] === "comment_1"),
    "moving the issue drops its included comment",
  );

  // One write while away is a replay. Three writes blow the limit and reset.
  ranked.disconnect();
  const cursor = ranked.version;
  const syncWire = toSyncSubscribe(
    Sync.build({
      top: Query.from(Issue).where("team", { id: "team_a" }).orderBy("rank", "desc").limit(2),
    }),
  );
  const one = server.transaction();
  one.edit(Issue, "issue_2").title = "Write it better";
  server.commit(one, "user_bea");
  const replayed: StreamMessage[] = [];
  server.subscribe("user_ada", (message) => replayed.push(message), cursor, syncWire);
  check(
    replayed.some((message) => message.kind === "delta") && !replayed.some((message) => message.kind === "reset"),
    "one entry behind is a diff, not a reset",
  );

  const two = server.transaction();
  two.edit(Issue, "issue_2").title = "Write it twice";
  server.commit(two, "user_bea");
  const three = server.transaction();
  three.edit(Issue, "issue_2").title = "Write it thrice";
  server.commit(three, "user_bea");
  const resetSeen: StreamMessage[] = [];
  server.subscribe("user_ada", (message) => resetSeen.push(message), cursor, syncWire);
  const reset = resetSeen.find((message) => message.kind === "reset");
  check(reset !== undefined && reset.kind === "reset", "a backlog past the limit is a reset");
  if (reset && reset.kind === "reset") {
    check(reset.version === server.storage.version, "the reset carries the head version");
    check(
      reset.triples.some((triple) => triple[2] === "Write it thrice"),
      "the reset is the current window, not the missed middle",
    );
    check(
      !reset.triples.some((triple) => triple[2] === "Write it better"),
      "the missed middle is not in the reset",
    );
  }

  // Below the floor: same answer, because the log cannot replay it.
  if (storage.compact) storage.compact(server.storage.version);
  const floored: StreamMessage[] = [];
  server.subscribe("user_ada", (message) => floored.push(message), 0, syncWire);
  check(
    floored.some((message) => message.kind === "reset"),
    "a cursor below the log floor is a reset",
  );

  // Revocation reaches a connected sync client as removals, not a repair.
  const bea = new TripleClient({
    schema,
    transport: transport(server, "user_bea"),
    sync: Sync.build({ teamIssues: Query.from(Issue).where("team", { id: "team_a" }) }),
  });
  const beaBoard = bea.read(Query.from(Issue).where("team", { id: "team_a" }).select({ title: true }));
  bea.connect();
  await beaBoard.ready;
  const beforeKick = beaBoard.data.length;
  check(beforeKick > 1, `Bea sees team A (${beforeKick})`);
  const kick = server.transaction();
  kick.edit(Team, "team_a").member.remove({ id: "user_bea" });
  server.commit(kick, "user_ada");
  // She still owns her own issue. Ada's issue was visible only through the team.
  check(
    beaBoard.data.length === 1 && beaBoard.data.every((row) => row.id === "issue_2"),
    `leaving the team drops the issues Bea does not own (${beaBoard.data.map((row) => row.id).join(",")})`,
  );

  // A non-sync subscriber on the same server still receives every visible fact.
  const raw: StreamMessage[] = [];
  server.subscribe("user_ada", (message) => raw.push(message));
  const extra = server.transaction();
  extra.edit(Issue, "issue_9").title = "brand new";
  extra.edit(Issue, "issue_9").owner = { id: "user_ada" };
  extra.edit(Issue, "issue_9").team = { id: "team_b" };
  extra.edit(Issue, "issue_9").rank = 1;
  server.commit(extra, "user_ada");
  const rawDelta = raw.find((message) => message.kind === "delta");
  check(
    rawDelta !== undefined &&
      rawDelta.kind === "delta" &&
      rawDelta.delta.added.some((triple) => triple[2] === "brand new"),
    "without a sync definition the stream is still every visible fact",
  );

  if ("close" in storage && typeof storage.close === "function") storage.close();
}

await scenario("memory", new MemoryStorage());
const dbPath = `${tmpdir()}/triple-sync-${process.pid}.db`;
const sqlite = new SqliteStorage(dbPath);
await scenario("sqlite", sqlite);
for (const ext of ["", "-wal", "-shm"]) rmSync(dbPath + ext, { force: true });

// The wire: POST /subscribe carries the queries, the reset comes back as SSE.
{
  console.log("\nhttp");
  const server = new TripleServer({ schema, policy, storage: new MemoryStorage() });
  seed(server);
  const http = createServer(createHttpHandler(server, () => "user_ada"));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  const client = new TripleClient({
    schema,
    transport: new HttpTransport(`http://127.0.0.1:${port}/api`),
    sync: Sync.build({ teamIssues: teamIssues() }),
  });
  const board = client.read(teamIssues().select({ title: true }));
  client.connect();
  await board.ready;
  check(board.data.length === 3, `http subscribe delivered the board (${board.data.length})`);
  const created = await client.transact((tx) => {
    tx.edit(Issue, "issue_http").title = "from the client";
    tx.edit(Issue, "issue_http").owner = { id: "user_ada" };
    tx.edit(Issue, "issue_http").team = { id: "team_a" };
    tx.edit(Issue, "issue_http").rank = 9;
  });
  check(created === "committed", "a write over http commits");
  check(
    board.data.some((row) => row.title === "from the client"),
    "and the covered read sees it",
  );
  const elsewhere = await client.transact((tx) => {
    tx.edit(Issue, "issue_else").title = "not on this board";
    tx.edit(Issue, "issue_else").owner = { id: "user_ada" };
    tx.edit(Issue, "issue_else").team = { id: "team_b" };
    tx.edit(Issue, "issue_else").rank = 1;
  });
  check(elsewhere === "committed", "a write outside the sync still commits");
  check(
    !client.snapshot().some((triple) => triple[2] === "not on this board"),
    "but its triples do not stay in the local store",
  );
  client.disconnect();
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
}

// A bad sync definition is a 400, and the other route is untouched.
{
  const server = new TripleServer({ schema, storage: new MemoryStorage() });
  const http = createServer(createHttpHandler(server, () => "user_ada"));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as AddressInfo).port;
  const refused = await fetch(`http://127.0.0.1:${port}/api/subscribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      queries: [{ name: "nope", entity: "nope", payload: { constraints: [], selection: {} } }],
    }),
  });
  check(refused.status === 400, `an unknown entity is 400 (${refused.status})`);
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
}

console.log("\nsync: all checks passed");
