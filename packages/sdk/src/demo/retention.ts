/**
 * Per-entity retention (SPEC §7.9).
 *
 *   pnpm --filter triple-sdk retention
 *
 * Stale entities stay on the server and off the sync stream. A pin fetches one
 * back. Time-based rules flip when `sweepRetention(now)` says the clock moved.
 */

import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { TripleServer } from "../sdk/server/server.ts";
import { defineRetention } from "../sdk/server/retention.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { Query } from "../sdk/shared/query.ts";
import { TripleClient } from "../sdk/client/client.ts";
import type { Transport } from "../sdk/client/transport.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { tripleKey } from "../sdk/shared/value.ts";

const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  closedAt: Schema.number().optional(),
});
const Comment = Schema.from({
  body: Schema.string(),
  issue: Schema.ref(Issue),
});
const schema = Schema.build({ issue: Issue, comment: Comment });

const DAY = 86_400_000;
const retention = defineRetention({
  issue: (issue, ctx) =>
    issue.status !== "closed" || Number(issue.closedAt) > ctx.daysAgo(90),
  comment: (comment, ctx) => ctx.isRetained(comment.issue as { id: string } | undefined),
});

const GROUP = "group:board";
function fail(message: string): never {
  throw new Error(message);
}

function texts(messages: StreamMessage[]): string[] {
  const out: string[] = [];
  for (const message of messages) {
    const triples =
      message.kind === "snapshot" ? message.triples
      : message.kind === "delta" ? [...message.delta.added, ...message.delta.removed]
      : message.kind === "retention" ? message.restore
      : [];
    for (const triple of triples) if (triple[1].endsWith("/title") || triple[1].endsWith("/body")) out.push(String(triple[2]));
  }
  return out;
}

function removedSubjects(messages: StreamMessage[]): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.kind === "delta") for (const triple of message.delta.removed) ids.add(triple[0]);
    if (message.kind === "retention") for (const id of message.evict) ids.add(id);
  }
  return [...ids];
}

function run(label: string, storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage, retention, snapshotTail: 0 });
  server.createGroup(GROUP);
  server.addMember(GROUP, "user_a");
  server.addMember(GROUP, "user_b");
  server.sweepRetention(0);

  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "Ship it";
  seed.edit(Issue, "issue_1").status = "open";
  seed.edit(Comment, "comment_1").body = "On it";
  seed.edit(Comment, "comment_1").issue = { id: "issue_1" };
  seed.edit(Issue, "issue_old").title = "Ancient";
  seed.edit(Issue, "issue_old").status = "closed";
  seed.edit(Issue, "issue_old").closedAt = -200 * DAY;
  server.commit(seed, "system", { group: GROUP });

  const joined: StreamMessage[] = [];
  server.subscribe("user_a", (message) => joined.push(message), { [GROUP]: null });
  const snapshot = joined.find((message) => message.kind === "snapshot");
  if (snapshot === undefined || snapshot.kind !== "snapshot") fail(`${label}: no snapshot`);
  const titles = snapshot.triples.filter((triple) => triple[1] === "issue/title").map((triple) => String(triple[2]));
  if (!titles.includes("Ship it") || titles.includes("Ancient")) {
    fail(`${label}: snapshot titles ${JSON.stringify(titles)}`);
  }
  if (!snapshot.triples.some((triple) => triple[0] === "comment_1")) {
    fail(`${label}: active issue's comment was dropped`);
  }
  const blob = storage.latestSnapshot(GROUP);
  if (blob === null || !blob.triples.some((triple) => triple[2] === "Ancient")) {
    fail(`${label}: cached blob should keep stale facts`);
  }
  const visible = blob.triples.filter((triple) => triple[0] !== "issue_old");
  const sent = snapshot.triples.map((triple) => tripleKey(triple)).sort().join("\n");
  const expect = visible.map((triple) => tripleKey(triple)).sort().join("\n");
  if (sent !== expect) fail(`${label}: filtered cache !== snapshot on the wire`);

  const live: StreamMessage[] = [];
  server.subscribe("user_b", (message) => live.push(message), { [GROUP]: server.storage.groupVersion(GROUP) });
  live.length = 0;
  const close = server.transaction();
  close.edit(Issue, "issue_1").status = "closed";
  close.edit(Issue, "issue_1").closedAt = -200 * DAY;
  server.commit(close, "system", { group: GROUP });
  const gone = removedSubjects(live);
  if (!gone.includes("issue_1") || !gone.includes("comment_1")) {
    fail(`${label}: closing should remove the issue and its comment, got ${gone.join(",")}`);
  }
  if (texts(live).includes("closed")) fail(`${label}: stale status was delivered`);

  live.length = 0;
  const reopen = server.transaction();
  reopen.edit(Issue, "issue_1").status = "open";
  server.commit(reopen, "system", { group: GROUP });
  const back = live.flatMap((message) =>
    message.kind === "delta" ? message.delta.added.map((triple) => triple[0]) : [],
  );
  if (!back.includes("issue_1") || !back.includes("comment_1")) {
    fail(`${label}: reopen should add the issue and comment, got ${[...new Set(back)].join(",")}`);
  }

  // Time boundary. closedAt is "now", so it stays for 90 days, then the sweep drops it.
  server.sweepRetention(10 * DAY);
  const recent = server.transaction();
  recent.edit(Issue, "issue_recent").title = "Just closed";
  recent.edit(Issue, "issue_recent").status = "closed";
  recent.edit(Issue, "issue_recent").closedAt = 10 * DAY;
  server.commit(recent, "system", { group: GROUP });
  live.length = 0;
  const swept = server.sweepRetention(200 * DAY);
  if (!swept.evict.includes("issue_recent")) {
    fail(`${label}: sweep did not evict issue_recent (${swept.evict.join(",")})`);
  }
  const sweepMsg = live.find((message) => message.kind === "retention");
  if (sweepMsg?.kind !== "retention" || !sweepMsg.evict.includes("issue_recent")) {
    fail(`${label}: sweep did not tell subscribers`);
  }

  console.log(`  ${label.padEnd(8)} snapshot · removal · reactivation · dependent rule · sweep ✓`);
}

async function runPin(storage: StorageAdapter): Promise<void> {
  const server = new TripleServer({ schema, storage, retention, snapshotTail: 0 });
  server.createGroup(GROUP);
  server.addMember(GROUP, "user_a");
  server.addMember(GROUP, "user_b");
  server.sweepRetention(0);
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "Ship it";
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed, "system", { group: GROUP });

  const transport = (actor: string): Transport => ({
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    pin: async (message) => server.pin(actor, message.subject),
    deltas: (getCursors, onMessage) => server.subscribe(actor, onMessage, getCursors()),
  });
  const author = new TripleClient({ schema, transport: transport("user_a") });
  const other = new TripleClient({ schema, transport: transport("user_b") });
  author.connect();
  other.connect();
  const issues = (client: TripleClient) =>
    client.watch(Query.from(Issue).select({ title: true, status: true }));
  const mine = issues(author);
  const theirs = issues(other);
  await mine.ready;
  await theirs.ready;

  const close = server.transaction();
  close.edit(Issue, "issue_1").status = "closed";
  close.edit(Issue, "issue_1").closedAt = -200 * DAY;
  server.commit(close, "user_a", { group: GROUP });
  if (mine.data.length !== 0 || theirs.data.length !== 0) {
    fail(`pin: close did not drop the issue (author ${mine.data.length}, other ${theirs.data.length})`);
  }

  const titled = () => mine.data.map((row) => row.title).join(",");
  await author.pin("issue_1");
  if (titled() !== "Ship it") fail(`pin: pinned issue not visible (${titled()})`);
  if (theirs.data.length !== 0) fail("pin: other client saw a stale issue");

  await author.transact((tx) => {
    tx.edit(Issue, "issue_1").title = "Ship it revised";
  });
  if (titled() !== "Ship it revised") fail(`pin: write did not stick (${titled()})`);
  if (theirs.data.length !== 0) fail("pin: write to a stale issue was broadcast");

  author.unpin("issue_1");
  if (mine.data.length !== 0) fail("pin: unpin left the stale issue in the store");

  await author.load("issue_1");
  await author.transact((tx) => {
    tx.edit(Issue, "issue_1").status = "open";
  });
  if (mine.data.map((row) => row.status).join(",") !== "open" || theirs.data.map((row) => row.title).join(",") !== "Ship it revised") {
    fail(`pin: reactivation did not sync (${titled()} / ${theirs.data.map((row) => row.title).join(",")})`);
  }
  author.unpin("issue_1");
  if (mine.data.length === 0) fail("pin: unpin dropped an issue the stream now retains");

  author.disconnect();
  other.disconnect();
  console.log("  pin      load stale · write · release · reactivation stays ✓");
}

console.log("retention:");
run("memory", new MemoryStorage());
const dbPath = `${tmpdir()}/rdf-retention-${process.pid}.db`;
const sqlite = new SqliteStorage(dbPath);
run("sqlite", sqlite);
sqlite.close();
for (const ext of ["", "-wal", "-shm"]) rmSync(dbPath + ext, { force: true });

await runPin(new MemoryStorage());
console.log("retention ok");
