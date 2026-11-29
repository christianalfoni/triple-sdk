/**
 * Sync definitions (SPEC §7.8, §7.9).
 *
 *   pnpm --filter triple-sdk sync
 *
 * The database is facts + one log. A piece instance (piece + params) is the
 * shared cache: two members of a team resume the same snapshot. Writes are
 * routed off the entity's own fields. A move is a remove on one instance and
 * an add on the other. Retention hides stale entities without deleting them.
 */

import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { TripleServer, Sync } from "../sdk/server/server.ts";
import { definePolicy } from "../sdk/server/policy.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { decodeSnapshot } from "../sdk/shared/snapshot.ts";
import { Query, toPayload } from "../sdk/shared/query.ts";
import { TripleClient } from "../sdk/client/client.ts";
import type { Transport } from "../sdk/client/transport.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { tripleKey } from "../sdk/shared/value.ts";

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
const Member = Schema.from({
  user: Schema.ref(User),
  team: Schema.ref(Team),
});
const Issue = Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
  status: Schema.string(),
  closedAt: Schema.number().optional(),
}).access((r) => [
  // Drafts are the owner's. Anything else is the team's — so a draft never
  // rides in the team snapshot.
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]);
const Comment = Schema.from({
  body: Schema.string(),
  issue: Schema.ref(Issue),
});
const schema = Schema.build({
  user: User,
  team: Team,
  member: Member,
  issue: Issue,
  comment: Comment,
});

const teamIssues = Sync.from(Issue)
  .include(Comment, "issue")
  .snapshotBy("team");

const myDrafts = Sync.from(Issue)
  .where("status", "draft")
  .snapshotBy("owner");

const DAY = 86_400_000;

function syncFor(options?: { snapshotEvery?: number; snapshotTail?: number }) {
  return Sync.build({ teamIssues, myDrafts })
    .retain({
      issue: (issue, ctx) =>
        issue.status !== "closed" || Number(issue.closedAt) > ctx.daysAgo(90),
      comment: (comment, ctx) => ctx.isRetained(comment.issue as { id: string } | undefined),
    })
    .every(options?.snapshotEvery ?? 1000)
    .tail(options?.snapshotTail ?? 0);
}

function fail(message: string): never {
  console.error(`  sync: ${message}`);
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
    for (const triple of triples) {
      if (triple[1].endsWith("/title") || triple[1].endsWith("/body")) out.push(String(triple[2]));
    }
  }
  return out;
}

function removedSubjects(messages: StreamMessage[]): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.kind === "delta") for (const triple of message.delta.removed) ids.add(triple[0]);
    if (message.kind === "retention") for (const id of message.evict) ids.add(id);
    if (message.kind === "piece-gone") ids.add(`gone:${message.piece}`);
  }
  return [...ids];
}

function deltasFor(messages: StreamMessage[], piece: string): StreamMessage[] {
  return messages.filter((message) => message.kind === "delta" && message.piece === piece);
}

function seedBase(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  tx.edit(User, "user_b").name = "B";
  tx.edit(User, "user_c").name = "C";
  tx.edit(Team, "team_1").name = "One";
  tx.edit(Team, "team_2").name = "Two";
  tx.edit(Member, "member_a1").user = { id: "user_a" };
  tx.edit(Member, "member_a1").team = { id: "team_1" };
  tx.edit(Member, "member_b1").user = { id: "user_b" };
  tx.edit(Member, "member_b1").team = { id: "team_1" };
  tx.edit(Member, "member_b2").user = { id: "user_b" };
  tx.edit(Member, "member_b2").team = { id: "team_2" };
  tx.edit(Issue, "issue_1").title = "Shared";
  tx.edit(Issue, "issue_1").owner = { id: "user_a" };
  tx.edit(Issue, "issue_1").team = { id: "team_1" };
  tx.edit(Issue, "issue_1").status = "open";
  tx.edit(Comment, "comment_1").body = "Noted";
  tx.edit(Comment, "comment_1").issue = { id: "issue_1" };
  tx.edit(Issue, "issue_2").title = "Other team";
  tx.edit(Issue, "issue_2").owner = { id: "user_b" };
  tx.edit(Issue, "issue_2").team = { id: "team_2" };
  tx.edit(Issue, "issue_2").status = "open";
  server.commit(tx);
}

function run(label: string, storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage, sync: syncFor() });
  server.sweepRetention(0);
  seedBase(server);
  const asked = server.query(
    {
      kind: "query",
      schema: schema.hash,
      payload: toPayload(Query.from(Issue).select({ title: true })),
    },
    "user_a",
  );
  const askedTitles = asked.triples.filter((triple) => triple[1] === "issue/title").map((triple) => triple[2]);
  if (!askedTitles.includes("Shared")) fail(`${label}: query missed an issue the member can sync`);
  if (askedTitles.includes("Other team")) fail(`${label}: query returned an issue from another team`);

  const shared = teamIssues("team_1").key;
  const other = teamIssues("team_2").key;
  const info = server.pieceInfo(shared);
  if (!info || info.version < 1) fail(`${label}: shared instance has no version`);

  // --- null cursor: one snapshot, shared by both members, nothing past it ----
  const joinedA: StreamMessage[] = [];
  const buildsBefore = server.pieceInfo(shared)!.builds;
  server.subscribe("user_a", (message) => joinedA.push(message), { [shared]: null });
  const snapA = joinedA.find((message) => message.kind === "snapshot" && message.piece === shared);
  if (snapA?.kind !== "snapshot") fail(`${label}: A did not get a snapshot`);
  if (snapA.version !== server.pieceInfo(shared)!.version) {
    fail(`${label}: snapshot version ${snapA.version} != instance ${server.pieceInfo(shared)!.version}`);
  }
  if (joinedA.some((message) => message.kind === "delta" && message.piece === shared && message.version > snapA.version)) {
    fail(`${label}: snapshot was followed by a newer delta`);
  }
  if (!joinedA.some((message) => message.kind === "synced")) fail(`${label}: stream never synced`);
  if (!texts([snapA]).includes("Shared") || !texts([snapA]).includes("Noted")) {
    fail(`${label}: snapshot missing the issue or its comment`);
  }
  if (texts([snapA]).includes("Other team")) fail(`${label}: snapshot leaked the other team`);

  const joinedB: StreamMessage[] = [];
  server.subscribe("user_b", (message) => joinedB.push(message), { [shared]: null });
  const snapB = joinedB.find((message) => message.kind === "snapshot" && message.piece === shared);
  if (snapB?.kind !== "snapshot") fail(`${label}: B did not get the shared snapshot`);
  if (server.pieceInfo(shared)!.builds !== buildsBefore + 1) {
    fail(`${label}: second member rebuilt the snapshot (builds ${server.pieceInfo(shared)!.builds})`);
  }
  const blob = decodeSnapshot(server.pieceInfo(shared)!.blob!);
  const sent = snapA.triples.map(tripleKey).sort().join("\n");
  const fromBlob = blob.triples.map(tripleKey).sort().join("\n");
  if (sent !== fromBlob) fail(`${label}: members were not served the cached blob`);
  if (snapA.triples.length !== snapB.triples.length) fail(`${label}: the two members got different snapshots`);

  // A client cannot ask for an instance its definition does not name.
  const stolen: StreamMessage[] = [];
  server.subscribe("user_a", (message) => stolen.push(message), { [other]: null });
  if (!stolen.some((message) => message.kind === "piece-gone" && message.piece === other)) {
    fail(`${label}: an instance access does not grant was not refused`);
  }
  if (texts(stolen).includes("Other team")) fail(`${label}: refused instance still sent facts`);

  // --- resume from a cursor: tail only ---------------------------------------
  const at = server.pieceInfo(shared)!.version;
  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-2";
  server.commit(edit);
  const caught: StreamMessage[] = [];
  server.subscribe("user_a", (message) => caught.push(message), { [shared]: at });
  if (caught.some((message) => message.kind === "snapshot" && message.piece === shared)) {
    fail(`${label}: cursor catch-up sent a snapshot`);
  }
  const tail = deltasFor(caught, shared);
  if (tail.length !== 1 || tail[0]!.kind !== "delta" || tail[0]!.version !== at + 1) {
    fail(`${label}: catch-up tail wrong: ${JSON.stringify(tail)}`);
  }
  if (!texts(tail).includes("Shared-2")) fail(`${label}: tail missing the new title`);

  // --- live routing: the shared instance, not the other team, not a stranger --
  const liveA: StreamMessage[] = [];
  const liveB: StreamMessage[] = [];
  const liveC: StreamMessage[] = [];
  server.subscribe("user_a", (message) => liveA.push(message), {});
  server.subscribe("user_b", (message) => liveB.push(message), {});
  server.subscribe("user_c", (message) => liveC.push(message), {});
  liveA.length = 0;
  liveB.length = 0;
  liveC.length = 0;
  const fan = server.transaction();
  fan.edit(Issue, "issue_live").title = "Fan";
  fan.edit(Issue, "issue_live").owner = { id: "user_a" };
  fan.edit(Issue, "issue_live").team = { id: "team_1" };
  fan.edit(Issue, "issue_live").status = "open";
  server.commit(fan);
  if (deltasFor(liveA, shared).length !== 1 || deltasFor(liveB, shared).length !== 1) {
    fail(`${label}: team members missed the routed delta`);
  }
  if (deltasFor(liveC, shared).length !== 0 || texts(liveC).includes("Fan")) {
    fail(`${label}: a user outside the team received it`);
  }
  if (texts(deltasFor(liveB, other)).includes("Fan")) fail(`${label}: the other team received it`);

  // A draft routes to its owner only.
  liveA.length = 0;
  liveB.length = 0;
  const draft = server.transaction();
  draft.edit(Issue, "issue_draft").title = "Secret draft";
  draft.edit(Issue, "issue_draft").owner = { id: "user_a" };
  draft.edit(Issue, "issue_draft").status = "draft";
  server.commit(draft);
  const draftKey = myDrafts("user_a").key;
  if (!texts(deltasFor(liveA, draftKey)).includes("Secret draft")) {
    fail(`${label}: owner missed their draft`);
  }
  if (texts(liveB).includes("Secret draft")) fail(`${label}: the other user saw the draft`);

  // A draft that names a team still stays out of the team snapshot. The team
  // rule does not apply while status is draft, so OR-ing it with the owner
  // rule cannot leak the draft to teammates.
  liveA.length = 0;
  liveB.length = 0;
  const teamDraft = server.transaction();
  teamDraft.edit(Issue, "issue_teamdraft").title = "Team draft";
  teamDraft.edit(Issue, "issue_teamdraft").owner = { id: "user_a" };
  teamDraft.edit(Issue, "issue_teamdraft").team = { id: "team_1" };
  teamDraft.edit(Issue, "issue_teamdraft").status = "draft";
  server.commit(teamDraft);
  if (!texts(deltasFor(liveA, draftKey)).includes("Team draft")) {
    fail(`${label}: owner missed a draft that names a team`);
  }
  if (
    texts(deltasFor(liveA, shared)).includes("Team draft") ||
    texts(deltasFor(liveB, shared)).includes("Team draft") ||
    texts(liveB).includes("Team draft")
  ) {
    fail(`${label}: a draft leaked into the team snapshot`);
  }
  liveA.length = 0;
  liveB.length = 0;
  const publish = server.transaction();
  publish.edit(Issue, "issue_teamdraft").status = "open";
  server.commit(publish);
  if (!texts(deltasFor(liveB, shared)).includes("Team draft")) {
    fail(`${label}: opening a draft did not publish it to the team`);
  }
  const leftDrafts = deltasFor(liveA, draftKey).flatMap((message) =>
    message.kind === "delta" ? message.delta.removed : [],
  );
  if (!leftDrafts.some((triple) => triple[0] === "issue_teamdraft")) {
    fail(`${label}: opening a draft left it in the owner snapshot`);
  }

  const stolenDraft = server.transact(
    {
      kind: "transact",
      schema: schema.hash,
      mutationId: "draft-steal",
      operations: [
        { op: "set", subject: "issue_stolen", predicate: "issue/title", value: "Stolen draft" },
        { op: "set", subject: "issue_stolen", predicate: "issue/owner", value: { id: "user_a" } },
        { op: "set", subject: "issue_stolen", predicate: "issue/team", value: { id: "team_1" } },
        { op: "set", subject: "issue_stolen", predicate: "issue/status", value: "draft" },
      ],
    },
    "user_b",
  );
  if (stolenDraft.kind !== "reject") fail(`${label}: a teammate wrote someone else's draft`);

  const draftQuery = (actor: string) =>
    server
      .query(
        {
          kind: "query",
          schema: schema.hash,
          payload: toPayload(Query.from(Issue).where("title", "Secret draft").select({ title: true })),
        },
        actor,
      )
      .triples.filter((triple) => triple[1] === "issue/title")
      .map((triple) => triple[2]);
  if (!draftQuery("user_a").includes("Secret draft")) fail(`${label}: query hid the owner's draft`);
  if (draftQuery("user_b").includes("Secret draft")) fail(`${label}: query let a teammate read the draft`);

  // --- a write outside the definition is rejected -----------------------------
  const denied = server.transact(
    {
      kind: "transact",
      schema: schema.hash,
      mutationId: "nope",
      operations: [
        { op: "set", subject: "issue_nope", predicate: "issue/title", value: "Nope" },
        { op: "set", subject: "issue_nope", predicate: "issue/owner", value: { id: "user_a" } },
        { op: "set", subject: "issue_nope", predicate: "issue/team", value: { id: "team_2" } },
        { op: "set", subject: "issue_nope", predicate: "issue/status", value: "open" },
      ],
    },
    "user_a",
  );
  if (denied.kind !== "reject") fail(`${label}: write into another team was accepted`);

  const allowed = server.transact(
    {
      kind: "transact",
      schema: schema.hash,
      mutationId: "yes",
      operations: [
        { op: "set", subject: "issue_yes", predicate: "issue/title", value: "Mine" },
        { op: "set", subject: "issue_yes", predicate: "issue/owner", value: { id: "user_a" } },
        { op: "set", subject: "issue_yes", predicate: "issue/team", value: { id: "team_1" } },
        { op: "set", subject: "issue_yes", predicate: "issue/status", value: "open" },
      ],
    },
    "user_a",
  );
  if (allowed.kind !== "ack") fail(`${label}: write into the user's own team was rejected (${denied.kind === "reject" ? "" : ""})`);

  // --- move: remove on the old instance, add on the new ----------------------
  liveA.length = 0;
  liveB.length = 0;
  const move = server.transaction();
  move.edit(Issue, "issue_1").team = { id: "team_2" };
  server.commit(move);
  const gone = removedSubjects(deltasFor(liveA, shared));
  if (!gone.includes("issue_1") || !gone.includes("comment_1")) {
    fail(`${label}: move did not remove the issue and comment from team 1 (${gone.join(",")})`);
  }
  const arrived = deltasFor(liveB, other).flatMap((message) =>
    message.kind === "delta" ? message.delta.added.map((triple) => triple[0]) : [],
  );
  if (!arrived.includes("issue_1") || !arrived.includes("comment_1")) {
    fail(`${label}: move did not add the issue and comment to team 2`);
  }
  if (deltasFor(liveA, other).some((message) => message.kind === "delta" && texts([message]).includes("Shared-2"))) {
    fail(`${label}: user A, who does not sync team 2, received the moved issue`);
  }

  // --- definition change: join gains a snapshot, leave drops the facts -------
  const joining: StreamMessage[] = [];
  server.subscribe("user_c", (message) => joining.push(message), {});
  joining.length = 0;
  const join = server.transaction();
  join.edit(Member, "member_c1").user = { id: "user_c" };
  join.edit(Member, "member_c1").team = { id: "team_2" };
  server.commit(join);
  const gained = joining.filter(
    (message) =>
      (message.kind === "snapshot" || message.kind === "delta") && message.piece === other,
  );
  const gainedIssue = gained.some((message) => {
    const triples = message.kind === "snapshot" ? message.triples : message.kind === "delta" ? message.delta.added : [];
    return triples.some((triple) => triple[0] === "issue_1");
  });
  if (!gainedIssue) {
    const summary = joining.map((message) => message.kind + ("piece" in message ? `:${message.piece}` : "")).join(", ");
    fail(`${label}: joining a team did not deliver that instance (${summary})`);
  }
  const leaving: StreamMessage[] = [];
  server.subscribe("user_a", (message) => leaving.push(message), {});
  leaving.length = 0;
  const leave = server.transaction();
  leave.delete("member_a1");
  server.commit(leave);
  if (!leaving.some((message) => message.kind === "piece-gone" && message.piece === shared)) {
    fail(`${label}: leaving a team did not drop the instance`);
  }

  console.log(`  ${label.padEnd(8)} share · route · move · resume · schema ✓`);
}

function runCompaction(storage: StorageAdapter): void {
  const server = new TripleServer({
    schema,
    storage,
    sync: syncFor({ snapshotEvery: 1, snapshotTail: 0 }),
  });
  server.sweepRetention(0);
  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(Team, "team_1").name = "One";
  seed.edit(Member, "member_a1").user = { id: "user_a" };
  seed.edit(Member, "member_a1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").title = "v1";
  seed.edit(Issue, "issue_1").owner = { id: "user_a" };
  seed.edit(Issue, "issue_1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);
  const key = teamIssues("team_1").key;
  const after1 = server.pieceInfo(key)!;
  if (after1.snapshots.length !== 1) fail(`compaction: first commit did not snapshot`);

  const second = server.transaction();
  second.edit(Issue, "issue_1").title = "v2";
  server.commit(second);
  const third = server.transaction();
  third.edit(Issue, "issue_1").title = "v3";
  server.commit(third);
  const kept = server.pieceInfo(key)!;
  if (kept.snapshots.length !== 2) fail(`compaction: kept ${kept.snapshots.length} snapshots, want 2`);
  const versions = kept.snapshots.map((snapshot) => snapshot.version);
  if (versions[0]! >= versions[1]!) fail(`compaction: snapshots out of order ${versions.join(",")}`);
  if (!versions.includes(kept.version)) fail(`compaction: newest snapshot is not the head`);
  if (versions.includes(after1.version)) {
    fail(`compaction: the oldest snapshot was kept (${versions.join(",")})`);
  }

  // Floor stops at the newest snapshot. One more commit with snapshotEvery
  // high enough that it does not take a new blob, then compact past the head.
  const loose = new TripleServer({
    schema,
    storage: new MemoryStorage(),
    sync: syncFor({ snapshotEvery: 100, snapshotTail: 0 }),
  });
  loose.sweepRetention(0);
  const base = loose.transaction();
  base.edit(User, "user_a").name = "A";
  base.edit(Team, "team_1").name = "One";
  base.edit(Member, "member_a1").user = { id: "user_a" };
  base.edit(Member, "member_a1").team = { id: "team_1" };
  base.edit(Issue, "issue_1").title = "floor";
  base.edit(Issue, "issue_1").owner = { id: "user_a" };
  base.edit(Issue, "issue_1").team = { id: "team_1" };
  base.edit(Issue, "issue_1").status = "open";
  loose.commit(base);
  const looseKey = teamIssues("team_1").key;
  loose.subscribe("user_a", () => {}, { [looseKey]: null });
  const snapped = loose.pieceInfo(looseKey)!;
  const more = loose.transaction();
  more.edit(Issue, "issue_1").title = "floor-2";
  loose.commit(more);
  loose.compactPiece(looseKey, 1_000_000);
  const floored = loose.pieceInfo(looseKey)!;
  if (floored.floor !== snapped.snapshots.at(-1)!.version) {
    fail(`compaction: floor ${floored.floor} passed snapshot ${snapped.snapshots.at(-1)!.version}`);
  }
  if (!floored.tail.includes(floored.version)) {
    fail(`compaction: the entry above the snapshot was dropped (${floored.tail.join(",")})`);
  }
  const healed: StreamMessage[] = [];
  loose.subscribe("user_a", (message) => healed.push(message), { [looseKey]: 0 });
  const healedSnap = healed.find((message) => message.kind === "snapshot" && message.piece === looseKey);
  if (healedSnap?.kind !== "snapshot") fail(`compaction: cursor under the floor did not snapshot`);
  if (!healed.some((message) => message.kind === "delta" && message.piece === looseKey && texts([message]).includes("floor-2"))) {
    fail(`compaction: healed join lost the tail`);
  }

  console.log("  compact  keep 2 · floor stops at newest snapshot ✓");
}

function runLongTail(): void {
  const server = new TripleServer({
    schema,
    storage: new MemoryStorage(),
    sync: syncFor({ snapshotEvery: 1000, snapshotTail: 3 }),
  });
  server.sweepRetention(0);
  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(Team, "team_1").name = "One";
  seed.edit(Member, "member_a1").user = { id: "user_a" };
  seed.edit(Member, "member_a1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").title = "t0";
  seed.edit(Issue, "issue_1").owner = { id: "user_a" };
  seed.edit(Issue, "issue_1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);
  const key = teamIssues("team_1").key;
  server.subscribe("user_a", () => {}, { [key]: null });
  const built = server.pieceInfo(key)!.builds;
  for (let n = 1; n <= 3; n++) {
    const tx = server.transaction();
    tx.edit(Issue, "issue_1").title = `t${n}`;
    server.commit(tx);
  }
  server.subscribe("user_a", () => {}, { [key]: null });
  const after = server.pieceInfo(key)!;
  if (after.builds !== built + 1) fail(`long tail: join did not fold the tail (builds ${after.builds})`);
  if (after.tail.length !== 0) fail(`long tail: snapshot did not cover the head`);
  const beforeReuse = after.builds;
  server.subscribe("user_a", () => {}, { [key]: null });
  if (server.pieceInfo(key)!.builds !== beforeReuse) fail(`long tail: the next join rebuilt the blob`);
  console.log("  tail     long tail folds once, then the blob is reused ✓");
}

function runRetention(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage, sync: syncFor() });
  server.sweepRetention(0);
  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(User, "user_b").name = "B";
  seed.edit(Team, "team_1").name = "One";
  seed.edit(Member, "member_a1").user = { id: "user_a" };
  seed.edit(Member, "member_a1").team = { id: "team_1" };
  seed.edit(Member, "member_b1").user = { id: "user_b" };
  seed.edit(Member, "member_b1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").title = "Ship it";
  seed.edit(Issue, "issue_1").owner = { id: "user_a" };
  seed.edit(Issue, "issue_1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").status = "open";
  seed.edit(Comment, "comment_1").body = "On it";
  seed.edit(Comment, "comment_1").issue = { id: "issue_1" };
  seed.edit(Issue, "issue_old").title = "Ancient";
  seed.edit(Issue, "issue_old").owner = { id: "user_a" };
  seed.edit(Issue, "issue_old").team = { id: "team_1" };
  seed.edit(Issue, "issue_old").status = "closed";
  seed.edit(Issue, "issue_old").closedAt = -200 * DAY;
  server.commit(seed);

  const key = teamIssues("team_1").key;
  const joined: StreamMessage[] = [];
  server.subscribe("user_a", (message) => joined.push(message), { [key]: null });
  const snapshot = joined.find((message) => message.kind === "snapshot" && message.piece === key);
  if (snapshot?.kind !== "snapshot") fail(`retention: no snapshot`);
  const titles = snapshot.triples.filter((triple) => triple[1] === "issue/title").map((triple) => String(triple[2]));
  if (!titles.includes("Ship it") || titles.includes("Ancient")) {
    fail(`retention: snapshot titles ${JSON.stringify(titles)}`);
  }
  if (!snapshot.triples.some((triple) => triple[0] === "comment_1")) {
    fail(`retention: active issue's comment was dropped`);
  }
  const blob = decodeSnapshot(server.pieceInfo(key)!.blob!);
  if (!blob.triples.some((triple) => triple[2] === "Ancient")) {
    fail(`retention: cached blob should keep stale facts`);
  }

  const live: StreamMessage[] = [];
  server.subscribe("user_b", (message) => live.push(message), { [key]: server.pieceInfo(key)!.version });
  live.length = 0;
  const close = server.transaction();
  close.edit(Issue, "issue_1").status = "closed";
  close.edit(Issue, "issue_1").closedAt = -200 * DAY;
  server.commit(close);
  const gone = removedSubjects(live);
  if (!gone.includes("issue_1") || !gone.includes("comment_1")) {
    fail(`retention: closing should remove the issue and its comment, got ${gone.join(",")}`);
  }
  if (texts(live).includes("closed")) fail(`retention: stale status was delivered as an add`);

  live.length = 0;
  const reopen = server.transaction();
  reopen.edit(Issue, "issue_1").status = "open";
  server.commit(reopen);
  const back = live.flatMap((message) =>
    message.kind === "delta" ? message.delta.added.map((triple) => triple[0]) : [],
  );
  if (!back.includes("issue_1") || !back.includes("comment_1")) {
    fail(`retention: reopen should add the issue and comment, got ${[...new Set(back)].join(",")}`);
  }

  server.sweepRetention(10 * DAY);
  const recent = server.transaction();
  recent.edit(Issue, "issue_recent").title = "Just closed";
  recent.edit(Issue, "issue_recent").owner = { id: "user_a" };
  recent.edit(Issue, "issue_recent").team = { id: "team_1" };
  recent.edit(Issue, "issue_recent").status = "closed";
  recent.edit(Issue, "issue_recent").closedAt = 10 * DAY;
  server.commit(recent);
  live.length = 0;
  const swept = server.sweepRetention(200 * DAY);
  if (!swept.evict.includes("issue_recent")) {
    fail(`retention: sweep did not evict issue_recent (${swept.evict.join(",")})`);
  }
  const sweepMsg = live.find((message) => message.kind === "retention" && message.piece === key);
  if (sweepMsg?.kind !== "retention" || !sweepMsg.evict.includes("issue_recent")) {
    fail(`retention: sweep did not tell subscribers`);
  }
  console.log(`  ${"retain".padEnd(8)} stale snapshot · removal · reactivation · sweep ✓`);
}

async function runClient(storage: StorageAdapter): Promise<void> {
  const server = new TripleServer({ schema, storage, sync: syncFor() });
  server.sweepRetention(0);
  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(User, "user_b").name = "B";
  seed.edit(Team, "team_1").name = "One";
  seed.edit(Member, "member_a1").user = { id: "user_a" };
  seed.edit(Member, "member_a1").team = { id: "team_1" };
  seed.edit(Member, "member_b1").user = { id: "user_b" };
  seed.edit(Member, "member_b1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").title = "Ship it";
  seed.edit(Issue, "issue_1").owner = { id: "user_a" };
  seed.edit(Issue, "issue_1").team = { id: "team_1" };
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);

  let queries = 0;
  const transport = (actor: string): Transport => ({
    query: async (message) => {
      queries += 1;
      return server.query(message, actor);
    },
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    pin: async (message) => server.pin(actor, message.subject),
    deltas: (getSince, onMessage, getPieces) => {
      const pieces = getPieces?.();
      return server.subscribe(actor, onMessage, pieces ?? (getSince() > 0 ? getSince() : undefined));
    },
  });

  const sync = syncFor();
  const author = new TripleClient({ schema, transport: transport("user_a"), sync });
  const other = new TripleClient({ schema, transport: transport("user_b"), sync });
  author.connect();
  other.connect();
  const issues = (client: TripleClient) =>
    client.watch(Query.from(Issue).select({ title: true, status: true }));
  const mine = issues(author);
  const theirs = issues(other);
  await mine.ready;
  await theirs.ready;
  if (queries !== 0) fail(`client: a local query hit the server (${queries})`);
  if (mine.data.length !== 1 || theirs.data.length !== 1) {
    fail(`client: expected the shared issue locally (${mine.data.length}, ${theirs.data.length})`);
  }

  const close = server.transaction();
  close.edit(Issue, "issue_1").status = "closed";
  close.edit(Issue, "issue_1").closedAt = -200 * DAY;
  server.commit(close);
  const left = (): number => mine.data.length as number;
  const right = (): number => theirs.data.length as number;
  if (left() !== 0 || right() !== 0) {
    fail(`pin: close did not drop the issue (author ${left()}, other ${right()})`);
  }

  await author.pin("issue_1");
  if (mine.data.map((row) => row.title).join(",") !== "Ship it") {
    fail(`pin: pinned issue not visible`);
  }
  if (right() !== 0) fail("pin: other client saw a stale issue");

  await author.transact((tx) => {
    tx.edit(Issue, "issue_1").title = "Ship it revised";
  });
  if (mine.data.map((row) => row.title).join(",") !== "Ship it revised") {
    fail(`pin: write did not stick`);
  }
  if (right() !== 0) fail("pin: write to a stale issue was broadcast");

  author.unpin("issue_1");
  if (left() !== 0) fail("pin: unpin left the stale issue in the store");

  await author.load("issue_1");
  await author.transact((tx) => {
    tx.edit(Issue, "issue_1").status = "open";
  });
  if (mine.data.map((row) => row.status).join(",") !== "open") {
    fail(`pin: reactivation did not stay on the author`);
  }
  if (theirs.data.map((row) => row.title).join(",") !== "Ship it revised") {
    fail(`pin: reactivation did not sync (${theirs.data.map((row) => row.title).join(",")})`);
  }
  author.unpin("issue_1");
  if (left() === 0) fail("pin: unpin dropped an issue the stream now retains");

  // Leaving the team drops the local facts. Queries stay local.
  const leave = server.transaction();
  leave.delete("member_a1");
  server.commit(leave);
  if (left() !== 0) fail("client: leaving the team left its issues in the local store");

  // A one-shot query is access-checked and stays out of the sync store.
  const hidden = server.transaction();
  hidden.edit(Issue, "issue_secret").title = "Secret draft";
  hidden.edit(Issue, "issue_secret").owner = { id: "user_a" };
  hidden.edit(Issue, "issue_secret").team = { id: "team_1" };
  hidden.edit(Issue, "issue_secret").status = "draft";
  server.commit(hidden);
  const before = other.read(Query.from(Issue).select({ title: true })).length;
  const leaked = await other.query(Query.from(Issue).where("title", "Secret draft").select({ title: true }));
  const owned = await author.query(Query.from(Issue).where("title", "Secret draft").select({ title: true }));
  if (leaked.length !== 0) fail("query: a teammate read a draft from the server");
  if (owned.length !== 1 || owned[0]?.title !== "Secret draft") fail("query: the owner did not get their draft");
  if (other.read(Query.from(Issue).select({ title: true })).length !== before) {
    fail("query: a one-shot read was merged into the sync store");
  }
  if (queries === 0) fail("query: the one-shot read did not hit the server");

  author.disconnect();
  other.disconnect();
  console.log("  client   local read · one-shot query · pin · unpin · leave ✓");
}

function runPolicy(): void {
  const Note = Schema.from({
    text: Schema.string(),
    owner: Schema.ref(User),
    team: Schema.string(),
  }).access((r) => [r.me("owner")]);
  const noteSchema = Schema.build({ user: User, note: Note });
  const notes = Sync.from(Note).snapshot();
  const Policy = definePolicy({ actor: User });
  const policy = Policy.build(noteSchema, {
    user: Policy.from(User, {
      read: () => true,
      create: (ctx) => ctx.subject === ctx.actor.id,
      update: (ctx) => ctx.subject === ctx.actor.id,
      delete: (ctx) => ctx.subject === ctx.actor.id,
    }),
    note: Policy.from(Note, {
      fields: { owner: true },
      read: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
      create: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
      update: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
      delete: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
    }),
  });
  const server = new TripleServer({
    schema: noteSchema,
    policy,
    sync: Sync.build({ notes }).every(1000).tail(0),
  });
  const seed = server.transaction();
  seed.edit(User, "user_a").name = "A";
  seed.edit(User, "user_b").name = "B";
  seed.edit(Note, "note_a").text = "A's note";
  seed.edit(Note, "note_a").owner = { id: "user_a" };
  seed.edit(Note, "note_a").team = "red";
  seed.edit(Note, "note_b").text = "B's note";
  seed.edit(Note, "note_b").owner = { id: "user_b" };
  seed.edit(Note, "note_b").team = "red";
  server.commit(seed);

  const key = notes().key;
  const a: StreamMessage[] = [];
  const b: StreamMessage[] = [];
  server.subscribe("user_a", (message) => a.push(message), { [key]: null });
  const builds = server.pieceInfo(key)!.builds;
  server.subscribe("user_b", (message) => b.push(message), { [key]: null });
  if (server.pieceInfo(key)!.builds !== builds) fail("policy: readers did not share one blob");
  const blob = decodeSnapshot(server.pieceInfo(key)!.blob!);
  if (!blob.triples.some((triple) => triple[2] === "A's note") || !blob.triples.some((triple) => triple[2] === "B's note")) {
    fail("policy: the cached blob was filtered per reader");
  }
  const noteText = (messages: StreamMessage[]): string[] =>
    messages.flatMap((message) =>
      message.kind === "snapshot"
        ? message.triples.filter((triple) => triple[1] === "note/text").map((triple) => String(triple[2]))
        : [],
    );
  const textA = noteText(a);
  const textB = noteText(b);
  if (textA.join(",") !== "A's note" || textB.join(",") !== "B's note") {
    fail(`policy: send-time filter wrong (${textA.join(",")} / ${textB.join(",")})`);
  }
  console.log("  policy   one unfiltered blob, filtered when sent ✓");
}

function assertNoGroupTables(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  db.close();
  const names = rows.map((row) => row.name).sort();
  const expected = ["log", "meta", "triples"];
  if (names.join(",") !== expected.join(",")) {
    fail(`sqlite tables are ${names.join(",")}, want ${expected.join(",")}`);
  }
}

function runDeriveError(): void {
  const Bad = Schema.from({ title: Schema.string(), owner: Schema.ref(User) }).access((r) => [r.me("owner")]);
  Schema.build({ user: User, bad: Bad });
  const snap = Sync.from(Bad).snapshotBy("title");
  try {
    Sync.build({ snap });
    fail("derive: snapshotBy(title) built without a matching access clause");
  } catch (cause) {
    if (!(cause instanceof Error) || !cause.message.includes("cannot be derived")) throw cause;
  }
  console.log("  derive   snapshotBy without a matching rule is an error ✓");
}

console.log("sync:");
runDeriveError();
run("memory", new MemoryStorage());
const dbPath = `${tmpdir()}/rdf-sync-${process.pid}.db`;
const sqlite = new SqliteStorage(dbPath);
run("sqlite", sqlite);
sqlite.close();
assertNoGroupTables(dbPath);

const rebuildPath = `${tmpdir()}/rdf-sync-rebuild-${process.pid}.db`;
const first = new SqliteStorage(rebuildPath);
const firstServer = new TripleServer({ schema, storage: first, sync: syncFor() });
firstServer.sweepRetention(0);
seedBase(firstServer);
const key = teamIssues("team_1").key;
const version = firstServer.pieceInfo(key)!.version;
first.close();
const second = new SqliteStorage(rebuildPath);
const secondServer = new TripleServer({ schema, storage: second, sync: syncFor() });
const rebuilt = secondServer.pieceInfo(key);
if (!rebuilt || rebuilt.version !== version) {
  fail(`rebuild: instance version ${rebuilt?.version} != ${version} after reopening the log`);
}
second.close();
console.log("  rebuild  instance cursors come back from the one log ✓");

runCompaction(new MemoryStorage());
runLongTail();
runRetention(new MemoryStorage());
const retentionPath = `${tmpdir()}/rdf-sync-retention-${process.pid}.db`;
const retentionDb = new SqliteStorage(retentionPath);
runRetention(retentionDb);
retentionDb.close();
runPolicy();
await runClient(new MemoryStorage());

for (const path of [dbPath, rebuildPath, retentionPath]) {
  for (const ext of ["", "-wal", "-shm"]) rmSync(path + ext, { force: true });
}
console.log("sync ok");
