/**
 * Snapshotless sync (SPEC §7.8).
 *
 *   pnpm --filter triple-sdk sync
 *
 * The database is facts plus one log. Each sync query has a version cursor.
 * Catch-up is a diff since that cursor, or a reset when the cursor is unknown
 * or below the log floor. Freshness rules decide what stays on the stream: a
 * stale row leaves as a removal, and `client.query` can still read it. A limit
 * is a window. A large result warns and is still sent. Access rules are a
 * per-actor filter, so a membership change moves entities in and out without
 * those entities changing.
 */

import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { TripleServer, Sync } from "../sdk/server/server.ts";
import { encodeStreamMessage } from "../sdk/server/sync.ts";
import { reconnectDelay } from "../sdk/client/transport.ts";
import { createSocketSync, type SyncSocket } from "../sdk/server/socket-sync.ts";
import { toSyncSubscribe, type SyncSchema } from "../sdk/shared/sync.ts";
import type { SyncSubscribe } from "../sdk/shared/protocol.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { Query, toPayload } from "../sdk/shared/query.ts";
import { TripleClient, UncoveredQueryError } from "../sdk/client/client.ts";
import type { Transport } from "../sdk/client/transport.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import type { Triple } from "../sdk/shared/types.ts";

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
  rank: Schema.number().optional(),
  updatedAt: Schema.number().optional(),
  closedAt: Schema.number().optional(),
}).access((r) => [
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]).relevance((r) => [
  r.while("status", ["open", "draft", "in_progress"]),
  r.for("updatedAt", "30d"),
  r.for("closedAt", "90d"),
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

const DAY = 86_400_000;

const sync = Sync.build({
  teamIssues: Sync.from(Issue).include(Comment, "issue"),
  myDrafts: Sync.from(Issue).where("status", "draft"),
});

let checks = 0;

function fail(message: string): never {
  throw new Error(`sync: ${message}`);
}

function assert(cond: unknown, message: string): void {
  checks++;
  if (!cond) fail(message);
}

function payload(definition: SyncSchema = sync, cursors?: Record<string, number | null>): SyncSubscribe {
  return toSyncSubscribe(definition, schema.hash, cursors);
}

function open(
  server: TripleServer,
  actor: string,
  definition: SyncSchema = sync,
  cursors?: Record<string, number | null>,
): StreamMessage[] {
  const messages: StreamMessage[] = [];
  const stop = server.subscribe(actor, (message) => messages.push(message), payload(definition, cursors));
  stop();
  return messages;
}

function texts(messages: StreamMessage[], which: "added" | "removed" | "reset"): string[] {
  const out: string[] = [];
  for (const message of messages) {
    const triples: Triple[] =
      which === "reset" && message.kind === "reset"
        ? message.triples
        : which === "added" && message.kind === "diff"
          ? message.added
          : which === "removed" && message.kind === "diff"
            ? message.removed
            : [];
    for (const triple of triples) {
      if (triple[1].endsWith("/title") || triple[1].endsWith("/body")) out.push(String(triple[2]));
    }
  }
  return out;
}

function has(messages: StreamMessage[], kind: StreamMessage["kind"]): boolean {
  return messages.some((message) => message.kind === kind);
}

function seed(server: TripleServer): void {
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
  tx.edit(Issue, "issue_draft").title = "Secret draft";
  tx.edit(Issue, "issue_draft").owner = { id: "user_a" };
  tx.edit(Issue, "issue_draft").status = "draft";
  tx.edit(Issue, "issue_teamdraft").title = "Team draft";
  tx.edit(Issue, "issue_teamdraft").owner = { id: "user_a" };
  tx.edit(Issue, "issue_teamdraft").team = { id: "team_1" };
  tx.edit(Issue, "issue_teamdraft").status = "draft";
  server.commit(tx);
}

function propose(
  server: TripleServer,
  actor: string,
  build: (tx: ReturnType<TripleServer["transaction"]>) => void,
) {
  const tx = server.transaction();
  build(tx);
  return server.transact(
    {
      kind: "transact",
      schema: schema.hash,
      mutationId: `m_${actor}_${server.storage.version}`,
      operations: tx.build().operations,
    },
    actor,
  );
}

function cursorsAt(version: number): Record<string, number | null> {
  return { teamIssues: version, myDrafts: version };
}

function runCatchUp(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);

  const ada = open(server, "user_a");
  assert(has(ada, "reset") && has(ada, "synced") && !has(ada, "diff"), "first connect is a reset");
  const adaTexts = texts(ada, "reset");
  assert(adaTexts.includes("Shared") && adaTexts.includes("Noted"), "owner sees the team issue and its comment");
  assert(adaTexts.includes("Secret draft") && adaTexts.includes("Team draft"), "owner sees their drafts");
  assert(!adaTexts.includes("Other team"), "team 2 is not ada's");

  const bee = open(server, "user_b");
  const beeTexts = texts(bee, "reset");
  assert(beeTexts.includes("Shared") && beeTexts.includes("Other team") && beeTexts.includes("Noted"), "teammate sees both open issues");
  assert(!beeTexts.includes("Secret draft") && !beeTexts.includes("Team draft"), "drafts stay out of the team filter");

  const stranger = open(server, "user_c");
  assert(texts(stranger, "reset").length === 0, "a non-member sees no issues");

  const seen = server.storage.version;
  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-2";
  server.commit(edit);
  const resumed = open(server, "user_a", sync, cursorsAt(seen));
  assert(!has(resumed, "reset") && has(resumed, "diff"), "a cursor inside the log is a diff");
  assert(texts(resumed, "added").includes("Shared-2"), "diff adds the new title");
  assert(texts(resumed, "removed").includes("Shared"), "diff removes the old title");
  assert(!texts(resumed, "added").includes("Noted"), "an untouched comment is not resent");

  const behind = seen;
  server.storage.compact?.(server.storage.version);
  const reset = open(server, "user_a", sync, cursorsAt(behind));
  assert(has(reset, "reset") && !has(reset, "diff"), "a cursor below the log floor is a reset");
  assert(texts(reset, "reset").includes("Shared-2"), "the reset is the current result");

  const unknown = open(server, "user_a", sync, { teamIssues: 99_999, myDrafts: 99_999 });
  assert(has(unknown, "reset"), "a cursor the log never issued is a reset");
}

function runFreshness(storage: StorageAdapter): void {
  const NOW = Date.UTC(2026, 0, 1);
  const fresh = Sync.build({
    issues: Sync.from(Issue).include(Comment, "issue"),
  });
  const server = new TripleServer({ schema, storage });
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  tx.edit(Team, "team_1").name = "One";
  tx.edit(Member, "member_a1").user = { id: "user_a" };
  tx.edit(Member, "member_a1").team = { id: "team_1" };
  const issue = (id: string, title: string, status: string, updatedAt: number, body: string) => {
    tx.edit(Issue, id).title = title;
    tx.edit(Issue, id).owner = { id: "user_a" };
    tx.edit(Issue, id).team = { id: "team_1" };
    tx.edit(Issue, id).status = status;
    tx.edit(Issue, id).updatedAt = updatedAt;
    tx.edit(Comment, `comment_${id}`).body = body;
    tx.edit(Comment, `comment_${id}`).issue = { id };
  };
  issue("issue_open", "Open", "open", NOW - 100 * DAY, "on-open");
  issue("issue_recent", "Recent", "closed", NOW - DAY, "on-recent");
  issue("issue_stale", "Stale", "closed", NOW - 100 * DAY, "on-stale");
  server.commit(tx);
  server.sweepRetention(NOW);

  const first = open(server, "user_a", fresh, { issues: null });
  const shown = texts(first, "reset");
  assert(shown.includes("Open") && shown.includes("on-open"), "an open issue is fresh by state, however old");
  assert(shown.includes("Recent") && shown.includes("on-recent"), "a closed issue stays fresh while its timestamp is inside 30d");
  assert(!shown.includes("Stale") && !shown.includes("on-stale"), "closed and old is stale, comment included");

  const narrow = Sync.build({
    openOnly: Sync.from(Issue).where("status", "open").include(Comment, "issue"),
  });
  const narrowed = texts(open(server, "user_a", narrow, { openOnly: null }), "reset");
  assert(
    narrowed.includes("Open") && !narrowed.includes("Recent") && !narrowed.includes("Stale"),
    "a client where narrows relevance and cannot bring a stale row back",
  );

  const messages: StreamMessage[] = [];
  const stop = server.subscribe(
    "user_a",
    (message) => messages.push(message),
    payload(fresh, { issues: server.storage.version }),
  );
  const mark = () => messages.length;

  let from = mark();
  const close = server.transaction();
  close.edit(Issue, "issue_open").status = "closed";
  server.commit(close);
  const left = texts(messages.slice(from), "removed");
  assert(left.includes("Open") && left.includes("on-open"), "leaving the fresh states removes the issue and its comment");

  from = mark();
  const reopen = server.transaction();
  reopen.edit(Issue, "issue_open").status = "open";
  server.commit(reopen);
  const back = texts(messages.slice(from), "added");
  assert(back.includes("Open") && back.includes("on-open"), "becoming fresh again puts the issue and its comment back");

  from = mark();
  server.sweepRetention(NOW + 40 * DAY);
  const aged = texts(messages.slice(from), "removed");
  assert(aged.includes("Recent") && aged.includes("on-recent"), "the clock, with no write, ages a freshFor row out");
  assert(!aged.includes("Open"), "an open issue is not aged out");

  from = mark();
  const touch = server.transaction();
  touch.edit(Issue, "issue_recent").updatedAt = NOW + 40 * DAY;
  server.commit(touch);
  const revived = texts(messages.slice(from), "added");
  assert(revived.includes("Recent") && revived.includes("on-recent"), "a new timestamp makes the closed issue fresh again");
  stop();

  const stale = server.query(
    {
      kind: "query",
      schema: schema.hash,
      payload: toPayload(Query.from(Issue).whereId("issue_stale").select({ title: true })),
    },
    "user_a",
  );
  assert(
    stale.triples.some((triple) => triple[2] === "Stale"),
    "a stale row stays readable through client.query",
  );

  const Clock = Schema.from({ updatedAt: Schema.number() });
  try {
    Clock.relevance((r) => [r.for("updatedAt", "0d")]);
    fail("a zero duration must be rejected");
  } catch (error) {
    assert(error instanceof Error && error.message.includes("at least 1"), "zero duration explains itself");
  }
  try {
    Clock.relevance((r) => [r.for("updatedAt", "30" as "30d")]);
    fail("a bare number is not a duration");
  } catch (error) {
    assert(error instanceof Error && error.message.includes("30d"), "a bad duration names the shape");
  }
}

function runGuardrails(storage: StorageAdapter): void {
  const server = new TripleServer({
    schema,
    storage,
    syncLimits: { maxQueries: 5, maxWheres: 1, maxIncludes: 1 },
  });
  seed(server);
  const messages: StreamMessage[] = [];
  const stop = server.subscribe("user_a", (message) => messages.push(message), {
    schema: "client-generation-with-a-removed-field",
    queries: [
      {
        name: "missing",
        entity: "issue",
        where: [{ field: "noSuch", value: "x" }],
        include: [],
        cursor: null,
      },
      {
        name: "teamIssues",
        entity: "issue",
        where: [],
        include: [{ entity: "comment", ref: "issue" }],
        cursor: null,
      },
      {
        name: "tooWide",
        entity: "issue",
        where: [
          { field: "status", value: "open" },
          { field: "title", value: "Shared" },
        ],
        include: [],
        cursor: null,
      },
      {
        name: "deep",
        entity: "issue",
        where: [],
        include: [
          { entity: "comment", ref: "issue" },
          { entity: "comment", ref: "issue" },
        ],
        cursor: null,
      },
      {
        name: "notARef",
        entity: "issue",
        where: [],
        include: [{ entity: "comment", ref: "body" }],
        cursor: null,
      },
      {
        name: "overflow",
        entity: "issue",
        where: [],
        include: [],
        cursor: null,
      },
    ],
  });
  const error = (name: string) => {
    const message = messages.find((item) => item.kind === "sync-error" && item.query === name);
    return message?.kind === "sync-error" ? message : undefined;
  };
  assert(error("missing")?.code === "schema_mismatch", "a field this server schema lacks is schema_mismatch");
  assert(error("tooWide")?.code === "invalid_query", "too many wheres is invalid_query");
  assert(error("deep")?.code === "invalid_query", "too many includes is invalid_query");
  assert(error("notARef")?.code === "invalid_query", "an include that is not a ref to the root is refused");
  assert(error("overflow")?.code === "invalid_query", "a query past the connection cap is refused");
  assert(texts(messages, "reset").includes("Shared"), "a valid query on the same connection still resets");
  const from = messages.length;
  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Still-live";
  server.commit(edit);
  assert(texts(messages.slice(from), "added").includes("Still-live"), "a refused query does not drop the connection");
  stop();
}

function runDedupe(storage: StorageAdapter): void {
  const actors: string[] = [];
  const all = Sync.build({ all: Sync.from(Issue) });
  const server = new TripleServer({
    schema,
    storage,
    largeResult: { rows: 0 },
    onLargeResult: (event) => actors.push(event.actor),
  });
  seed(server);
  const stopA = server.subscribe("user_a", () => {}, payload(all, { all: null }));
  const stopA2 = server.subscribe("user_a", () => {}, payload(all, { all: null }));
  assert(actors.filter((actor) => actor === "user_a").length === 1, "two connections with the same shape share one evaluation");
  const stopB = server.subscribe("user_b", () => {}, payload(all, { all: null }));
  assert(actors.includes("user_b"), "a different actor is evaluated separately");
  stopA();
  stopA2();
  stopB();
}

function runLargeResult(storage: StorageAdapter): void {
  const seen: { query: string; rows: number }[] = [];
  const all = Sync.build({ all: Sync.from(Issue) });
  const server = new TripleServer({
    schema,
    storage,
    largeResult: { rows: 1 },
    onLargeResult: (event) => seen.push({ query: event.query, rows: event.rows }),
  });
  seed(server);
  const messages = open(server, "user_b", all, { all: null });
  const shown = texts(messages, "reset");
  assert(seen.length >= 1 && seen[0]!.query === "all" && seen[0]!.rows > 1, "crossing the soft threshold warns");
  assert(shown.includes("Shared") && shown.includes("Other team"), "the warning does not truncate the result");

  const quiet: unknown[] = [];
  const roomy = new TripleServer({
    schema,
    storage,
    largeResult: { rows: 10_000 },
    onLargeResult: (event) => quiet.push(event),
  });
  open(roomy, "user_b", all, { all: null });
  assert(quiet.length === 0, "under the threshold is silent");

  try {
    Sync.build({ window: Sync.from(Issue).limit(5) });
    fail("limit without orderBy must not build");
  } catch (error) {
    assert(error instanceof Error && error.message.includes("orderBy"), "a window requires an order");
  }
}

function runWindow(storage: StorageAdapter): void {
  const latest = Sync.build({
    latest: Sync.from(Issue).include(Comment, "issue").orderBy("rank", "desc").limit(2),
  });
  const server = new TripleServer({ schema, storage });
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  tx.edit(Team, "team_1").name = "One";
  tx.edit(Member, "member_a1").user = { id: "user_a" };
  tx.edit(Member, "member_a1").team = { id: "team_1" };
  for (const rank of [1, 2, 3]) {
    const id = `issue_r${rank}`;
    tx.edit(Issue, id).title = `r${rank}`;
    tx.edit(Issue, id).owner = { id: "user_a" };
    tx.edit(Issue, id).team = { id: "team_1" };
    tx.edit(Issue, id).status = "open";
    tx.edit(Issue, id).rank = rank;
  }
  tx.edit(Comment, "comment_r2").body = "on-r2";
  tx.edit(Comment, "comment_r2").issue = { id: "issue_r2" };
  server.commit(tx);

  const first = open(server, "user_a", latest, { latest: null });
  const shown = texts(first, "reset");
  assert(shown.includes("r3") && shown.includes("r2") && shown.includes("on-r2"), "the window is the top two, with their comments");
  assert(!shown.includes("r1"), "r1 is outside the window");

  const seen = server.storage.version;
  const add = server.transaction();
  add.edit(Issue, "issue_r4").title = "r4";
  add.edit(Issue, "issue_r4").owner = { id: "user_a" };
  add.edit(Issue, "issue_r4").team = { id: "team_1" };
  add.edit(Issue, "issue_r4").status = "open";
  add.edit(Issue, "issue_r4").rank = 4;
  server.commit(add);
  const next = open(server, "user_a", latest, { latest: seen });
  if (has(next, "reset")) {
    const shown = texts(next, "reset");
    assert(shown.includes("r4") && shown.includes("r3") && !shown.includes("r2") && !shown.includes("on-r2"), "when the diff is no smaller than the window, the reset is the new top two");
  } else {
    assert(texts(next, "added").includes("r4"), "the new top row is added");
    assert(texts(next, "removed").includes("r2") && texts(next, "removed").includes("on-r2"), "the row that fell out leaves, and its comment with it");
    assert(!texts(next, "removed").includes("r3"), "a row that stays is not removed");
  }
}

function runMembership(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const messages: StreamMessage[] = [];
  const stop = server.subscribe("user_c", (message) => messages.push(message), payload(sync, cursorsAt(0)));
  assert(texts(messages, "reset").length === 0 && texts(messages, "added").length === 0, "before the join, nothing");

  const from = messages.length;
  const join = server.transaction();
  join.edit(Member, "member_c1").user = { id: "user_c" };
  join.edit(Member, "member_c1").team = { id: "team_1" };
  const entry = server.commit(join);
  const touched = new Set([...(entry?.delta.added ?? []), ...(entry?.delta.removed ?? [])].map((triple) => triple[0]));
  assert([...touched].every((id) => id.startsWith("member_")), "the join writes only the member row");
  const gained = texts(messages.slice(from), "added");
  assert(gained.includes("Shared") && gained.includes("Noted"), "issues and comments enter without themselves changing");
  assert(!gained.includes("Secret draft") && !gained.includes("Team draft"), "joining does not reveal drafts");

  const mid = messages.length;
  const leave = server.transaction();
  leave.delete("member_c1");
  server.commit(leave);
  const lost = texts(messages.slice(mid), "removed");
  assert(lost.includes("Shared") && lost.includes("Noted"), "leaving removes the issues that did not change");
  stop();
}

function runMove(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const join = server.transaction();
  join.edit(Member, "member_c2").user = { id: "user_c" };
  join.edit(Member, "member_c2").team = { id: "team_2" };
  server.commit(join);

  const ada: StreamMessage[] = [];
  const cee: StreamMessage[] = [];
  const stopA = server.subscribe("user_a", (message) => ada.push(message), payload());
  const stopC = server.subscribe("user_c", (message) => cee.push(message), payload());
  const markA = ada.length;
  const markC = cee.length;

  const move = server.transaction();
  move.edit(Issue, "issue_1").team = { id: "team_2" };
  const entry = server.commit(move);
  const touched = new Set([...(entry?.delta.added ?? []), ...(entry?.delta.removed ?? [])].map((triple) => triple[0]));
  assert(touched.has("issue_1") && !touched.has("comment_1"), "the comment row itself did not change");
  assert(texts(ada.slice(markA), "removed").includes("Shared"), "ada loses the issue when it leaves her team");
  assert(texts(ada.slice(markA), "removed").includes("Noted"), "the comment leaves with the issue");
  assert(texts(cee.slice(markC), "added").includes("Shared") && texts(cee.slice(markC), "added").includes("Noted"), "cee gains the issue and the unchanged comment");
  stopA();
  stopC();

  const bee: StreamMessage[] = [];
  const stopB = server.subscribe("user_b", (message) => bee.push(message), payload());
  const markB = bee.length;
  const publish = server.transaction();
  publish.edit(Comment, "comment_draft").body = "whisper";
  publish.edit(Comment, "comment_draft").issue = { id: "issue_teamdraft" };
  server.commit(publish);
  const openIt = server.transaction();
  openIt.edit(Issue, "issue_teamdraft").status = "open";
  const published = server.commit(openIt);
  const publishedSubjects = new Set(
    [...(published?.delta.added ?? []), ...(published?.delta.removed ?? [])].map((triple) => triple[0]),
  );
  assert(!publishedSubjects.has("comment_draft"), "publishing touches the issue, not the comment");
  const arrived = texts(bee.slice(markB), "added");
  assert(arrived.includes("Team draft") && arrived.includes("whisper"), "the comment enters when the issue becomes visible");
  stopB();
}

function runWriteAndQuery(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);

  const denied = propose(server, "user_b", (tx) => {
    tx.edit(Issue, "issue_draft").title = "hacked";
  });
  assert(denied.kind === "reject" && denied.reason.includes("Not allowed"), "a teammate cannot write someone else's draft");
  const allowed = propose(server, "user_b", (tx) => {
    tx.edit(Issue, "issue_1").title = "Shared-by-b";
  });
  assert(allowed.kind === "ack", "a teammate can write an open team issue");
  const owner = propose(server, "user_a", (tx) => {
    tx.edit(Issue, "issue_draft").title = "Still secret";
  });
  assert(owner.kind === "ack", "the owner can write their draft");

  const of = (actor: string) =>
    server
      .query(
        {
          kind: "query",
          schema: schema.hash,
          payload: toPayload(Query.from(Issue).select({ title: true })),
        },
        actor,
      )
      .triples.filter((triple) => triple[1].endsWith("/title"))
      .map((triple) => String(triple[2]));

  const bee = of("user_b");
  assert(bee.includes("Shared-by-b") && bee.includes("Other team"), "query returns the open issues");
  assert(!bee.includes("Still secret") && !bee.includes("Team draft"), "query hides drafts the actor cannot access");
  const ada = of("user_a");
  assert(ada.includes("Still secret"), "the owner's query returns the draft");
  const cee = of("user_c");
  assert(!cee.includes("Shared-by-b") && !cee.includes("Other team"), "a non-member's query misses both teams");

  const named = server.query(
    {
      kind: "query",
      schema: schema.hash,
      payload: toPayload(Query.from(Issue).whereId("issue_1").select({ title: true, owner: { name: true } })),
    },
    "user_b",
  );
  assert(
    named.triples.some((triple) => triple[0] === "user_a" && triple[1] === "user/name" && triple[2] === "A"),
    "a reference entity with no access rule still comes back",
  );
  const hidden = server.query(
    {
      kind: "query",
      schema: schema.hash,
      payload: toPayload(Query.from(Issue).whereId("issue_draft").select({ title: true, owner: { name: true } })),
    },
    "user_b",
  );
  assert(hidden.triples.length === 0, "a hidden draft does not leak its owner");
}

async function runClient(storage: StorageAdapter): Promise<void> {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const loopback = (actor: string): Transport => ({
    query: (message) => Promise.resolve(server.query(message, actor)),
    transact: (message) => Promise.resolve(server.transact(message, actor)),
    broadcast: () => Promise.resolve(),
    deltas: (_since, onMessage, getSync) => server.subscribe(actor, onMessage, getSync?.() ?? undefined),
  });
  const ada = new TripleClient({ schema, transport: loopback("user_a"), sync });
  ada.connect();
  const local = ada.read(Query.from(Issue).select({ title: true })).map((row) => row.title);
  assert(local.includes("Shared") && local.includes("Secret draft"), "read comes from the synced store");
  const watched = ada.watch(Query.from(Issue).where("status", "open").select({ title: true }));
  await watched.ready;
  assert(watched.status === "ready" && watched.data.some((row) => row.title === "Shared"), "watch is local and already current");

  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-live";
  server.commit(edit);
  assert(watched.data.some((row) => row.title === "Shared-live"), "a later commit updates the local watch");
  watched.close();

  const users = await ada.query(Query.from(User).select({ name: true }));
  assert(users.map((row) => row.name).sort().join() === "A,B,C", "query reads users the sync schema does not deliver");
  assert(!ada.snapshot().some((triple) => triple[1] === "user/name"), "query results are not merged into the store");
  const bee = new TripleClient({ schema, transport: loopback("user_b"), sync });
  bee.connect();
  const rejected = await bee
    .transact((tx) => {
      tx.edit(Issue, "issue_draft").title = "nope";
    })
    .then(
      () => "committed" as const,
      (error: Error) => error,
    );
  assert(rejected instanceof Error && rejected.message.includes("Not allowed"), "the client surfaces the access rejection");
  ada.disconnect();
  bee.disconnect();
}

function runRetention(storage: StorageAdapter): void {
  const NOW = Date.UTC(2026, 0, 1);
  const server = new TripleServer({ schema, storage });
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  tx.edit(Team, "team_1").name = "One";
  tx.edit(Member, "member_a1").user = { id: "user_a" };
  tx.edit(Member, "member_a1").team = { id: "team_1" };
  tx.edit(Issue, "issue_old").title = "Ancient";
  tx.edit(Issue, "issue_old").owner = { id: "user_a" };
  tx.edit(Issue, "issue_old").team = { id: "team_1" };
  tx.edit(Issue, "issue_old").status = "closed";
  tx.edit(Issue, "issue_old").closedAt = NOW - 100 * DAY;
  tx.edit(Issue, "issue_recent").title = "Recent";
  tx.edit(Issue, "issue_recent").owner = { id: "user_a" };
  tx.edit(Issue, "issue_recent").team = { id: "team_1" };
  tx.edit(Issue, "issue_recent").status = "closed";
  tx.edit(Issue, "issue_recent").closedAt = NOW - DAY;
  tx.edit(Comment, "comment_recent").body = "still";
  tx.edit(Comment, "comment_recent").issue = { id: "issue_recent" };
  server.commit(tx);
  server.sweepRetention(NOW);
  const first = open(server, "user_a");
  const shown = texts(first, "reset");
  assert(shown.includes("Recent") && shown.includes("still"), "a recently closed issue is still sent");
  assert(!shown.includes("Ancient"), "retention hides a closed issue past 90 days");

  const messages: StreamMessage[] = [];
  const stop = server.subscribe(
    "user_a",
    (message) => messages.push(message),
    payload(sync, cursorsAt(server.storage.version)),
  );
  const from = messages.length;
  server.sweepRetention(NOW + 100 * DAY);
  const gone = texts(messages.slice(from), "removed");
  assert(gone.includes("Recent") && gone.includes("still"), "a sweep removes rows that age out, and the comment follows");
  stop();
}

function runSharedBytes(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const extra = server.transaction();
  extra.edit(User, "user_d").name = "D";
  extra.edit(Member, "member_d1").user = { id: "user_d" };
  extra.edit(Member, "member_d1").team = { id: "team_1" };
  server.commit(extra);
  const board = Sync.build({
    board: Sync.from(Issue).where("status", "open").where("team", { id: "team_1" }).include(Comment, "issue"),
  });
  const renamed = Sync.build({
    issues: Sync.from(Issue).where("status", "open").where("team", { id: "team_1" }).include(Comment, "issue"),
  });
  const ada: StreamMessage[] = [];
  const bee: StreamMessage[] = [];
  const stopA = server.subscribe("user_a", (message) => ada.push(message), payload(board, { board: null }));
  const stopB = server.subscribe("user_d", (message) => bee.push(message), payload(renamed, { issues: null }));
  const markA = ada.length;
  const markB = bee.length;
  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-2";
  server.commit(edit);
  const diffA = ada.slice(markA).find((message) => message.kind === "diff");
  const diffB = bee.slice(markB).find((message) => message.kind === "diff");
  assert(diffA?.kind === "diff" && diffB?.kind === "diff", "both teammates receive the title edit");
  if (diffA?.kind !== "diff" || diffB?.kind !== "diff") return;
  assert(diffA.added === diffB.added && diffA.removed === diffB.removed, "the diff arrays are the one shared frame");
  const encodedA = encodeStreamMessage(diffA);
  const encodedB = encodeStreamMessage(diffB);
  assert(encodedA.includes('"query":"board"') && encodedB.includes('"query":"issues"'), "the envelope carries each connection's query name");
  const body = (text: string) => text.slice(text.indexOf(`"added":`));
  assert(body(encodedA) === body(encodedB), "the encoded added and removed triples are the same bytes");
  assert(encodeStreamMessage(diffA) === encodedA, "encoding the frame again returns the cached string");

  const seen = server.storage.version;
  stopB();
  const missed = server.transaction();
  missed.edit(Issue, "issue_1").title = "Shared-3";
  server.commit(missed);
  const again = server.transaction();
  again.edit(Issue, "issue_1").title = "Shared-4";
  server.commit(again);
  const resumed = open(server, "user_d", renamed, { issues: seen });
  assert(has(resumed, "diff") && !has(resumed, "reset"), "a cursor behind the shared result catches up with a diff");
  assert(texts(resumed, "added").includes("Shared-4"), "catch-up lands on the current title");
  assert(!texts(resumed, "added").includes("Shared-3"), "the intermediate title is not replayed");

  const liveB: StreamMessage[] = [];
  const stopB2 = server.subscribe("user_d", (message) => liveB.push(message), payload(renamed, { issues: server.storage.version }));
  const fromA = ada.length;
  const fromB = liveB.length;
  const next = server.transaction();
  next.edit(Issue, "issue_1").title = "Shared-5";
  server.commit(next);
  const nextA = ada.slice(fromA).find((message) => message.kind === "diff");
  const nextB = liveB.slice(fromB).find((message) => message.kind === "diff");
  assert(nextA?.kind === "diff" && nextB?.kind === "diff", "after catch-up both are on the shared stream");
  if (nextA?.kind !== "diff" || nextB?.kind !== "diff") return;
  assert(body(encodeStreamMessage(nextA)) === body(encodeStreamMessage(nextB)), "the next write is one frame again");
  stopA();
  stopB2();
}

class FakeSocket implements SyncSocket {
  readonly sent: string[] = [];
  #attachment: unknown;
  send(data: string): void {
    this.sent.push(data);
  }
  serializeAttachment(value: unknown): void {
    this.#attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.#attachment;
  }
}

async function runSocketSync(storage: StorageAdapter): Promise<void> {
  const open: FakeSocket[] = [];
  let push: (frames: Parameters<ReturnType<typeof createSocketSync>["push"]>[0], info: { membership: boolean }) => void = () => {};
  const server = new TripleServer({
    schema,
    storage,
    onSyncFrames: (frames, info) => push(frames, info),
  });
  const sockets = createSocketSync(server, () => open);
  push = (frames, info) => sockets.push(frames, info);
  seed(server);
  const extra = server.transaction();
  extra.edit(User, "user_d").name = "D";
  extra.edit(Member, "member_d1").user = { id: "user_d" };
  extra.edit(Member, "member_d1").team = { id: "team_1" };
  server.commit(extra);
  const query = (name: string): SyncSubscribe =>
    toSyncSubscribe(
      Sync.build({ [name]: Sync.from(Issue).where("status", "open").where("team", { id: "team_1" }) }),
      schema.hash,
      { [name]: null },
    );
  const ada = new FakeSocket();
  const dee = new FakeSocket();
  open.push(ada, dee);
  sockets.accept(ada, "user_a", query("board"));
  sockets.accept(dee, "user_d", query("issues"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(ada.sent.some((line) => line.includes('"kind":"reset"')), "a socket's first frame is a reset");
  const before = ada.sent.length;
  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-2";
  server.commit(edit);
  const diffA = ada.sent.slice(before).find((line) => line.includes('"kind":"diff"'));
  const diffD = dee.sent.slice(dee.sent.findIndex((line) => line.includes('"kind":"synced"')) + 1).find((line) => line.includes('"kind":"diff"'));
  assert(typeof diffA === "string" && typeof diffD === "string", "both sockets receive the write");
  if (typeof diffA !== "string" || typeof diffD !== "string") return;
  const body = (text: string) => text.slice(text.indexOf('"added":'));
  assert(body(diffA) === body(diffD), "hibernating sockets share one encoded diff");
  assert(diffA !== diffD, "the envelope still names each socket's query");
}

function runReconnectPolicy(): void {
  assert(reconnectDelay(0, { jitterMs: 1_000 }, 0, () => 0) === 0, "jitter can land on zero");
  assert(reconnectDelay(0, { jitterMs: 1_000 }, 0, () => 1) === 1_000, "the first retry spreads across 0..jitter");
  assert(reconnectDelay(3, { jitterMs: 1_000, maxMs: 30_000 }, 0, () => 1) === 8_000, "the window doubles on each failed attempt");
  assert(reconnectDelay(10, { jitterMs: 1_000, maxMs: 5_000 }, 0, () => 1) === 5_000, "backoff stops at the cap");
  assert(reconnectDelay(0, { jitterMs: 100 }, 2_500, () => 0) === 2_500, "a server retry-after is a floor");
}

function runFastAttach(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const extra = server.transaction();
  extra.edit(User, "user_d").name = "D";
  extra.edit(Member, "member_d1").user = { id: "user_d" };
  extra.edit(Member, "member_d1").team = { id: "team_1" };
  server.commit(extra);
  const board = Sync.build({
    board: Sync.from(Issue).where("status", "open").where("team", { id: "team_1" }),
  });
  open(server, "user_a", board, { board: null });
  open(server, "user_d", board, { board: null });
  const head = server.storage.version;
  const computes = server.syncStats().computes;
  const again = open(server, "user_a", board, { board: head });
  assert(has(again, "synced") && !has(again, "reset") && !has(again, "diff"), "a cursor at the head is an ack");
  assert(server.syncStats().computes === computes, "attaching at the head does not re-run the query");

  const edit = server.transaction();
  edit.edit(Issue, "issue_1").title = "Shared-2";
  server.commit(edit);
  const behindA = open(server, "user_a", board, { board: head });
  const afterOne = server.syncStats().computes;
  const behindD = open(server, "user_d", board, { board: head });
  assert(has(behindA, "diff") && has(behindD, "diff"), "a cursor a version behind is a diff");
  const diffA = behindA.find((message) => message.kind === "diff");
  const diffD = behindD.find((message) => message.kind === "diff");
  assert(diffA?.kind === "diff" && diffD?.kind === "diff" && diffA.added === diffD.added, "clients at the same cursor share one encoded catch-up");
  assert(server.syncStats().computes === afterOne, "the second client does not recompute that catch-up");
  assert(server.syncStats().replays === 0, "a few versions behind folds retained frames instead of replaying the log");
}

function runBusy(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const sockets = createSocketSync(server, () => [], 8, 1);
  const first = new FakeSocket();
  const second = new FakeSocket();
  const query = toSyncSubscribe(sync, schema.hash, { teamIssues: null, myDrafts: null });
  sockets.accept(first, "user_a", query);
  sockets.accept(second, "user_a", query);
  assert(second.sent.some((line) => line.includes('"kind":"retry"')), "a full accept queue tells the socket to retry");
  assert(!first.sent.some((line) => line.includes('"kind":"retry"')), "the socket that fit is not asked to retry");
}

function runScale(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "A";
  tx.edit(User, "user_b").name = "B";
  tx.edit(User, "user_c").name = "C";
  tx.edit(Team, "team_1").name = "One";
  tx.edit(Team, "team_2").name = "Two";
  tx.edit(Member, "member_a").user = { id: "user_a" };
  tx.edit(Member, "member_a").team = { id: "team_1" };
  tx.edit(Member, "member_b").user = { id: "user_b" };
  tx.edit(Member, "member_b").team = { id: "team_1" };
  tx.edit(Member, "member_c").user = { id: "user_c" };
  tx.edit(Member, "member_c").team = { id: "team_2" };
  for (const [id, rank, team] of [
    ["issue_a", 1, "team_1"],
    ["issue_b", 2, "team_1"],
    ["issue_c", 3, "team_1"],
    ["issue_d", 1, "team_2"],
  ] as const) {
    tx.edit(Issue, id).title = id;
    tx.edit(Issue, id).owner = { id: "user_a" };
    tx.edit(Issue, id).team = { id: team };
    tx.edit(Issue, id).status = "open";
    tx.edit(Issue, id).rank = rank;
    tx.edit(Issue, id).updatedAt = Date.now();
  }
  tx.edit(Issue, "issue_draft").title = "Secret";
  tx.edit(Issue, "issue_draft").owner = { id: "user_a" };
  tx.edit(Issue, "issue_draft").team = { id: "team_1" };
  tx.edit(Issue, "issue_draft").status = "draft";
  tx.edit(Issue, "issue_draft").updatedAt = Date.now();
  server.commit(tx);

  const board = Sync.build({
    board: Sync.from(Issue).where("status", "open").where("team", { id: "team_1" }),
  });
  const before = server.syncStats().computes;
  const stopA = server.subscribe("user_a", () => {}, payload(board, { board: null }));
  const stopB = server.subscribe("user_b", () => {}, payload(board, { board: null }));
  assert(server.syncStats().computes === before + 1, "two teammates with the same membership share one evaluation");

  const everything = Sync.build({ all: Sync.from(Issue).where("team", { id: "team_1" }) });
  const ada = texts(open(server, "user_a", everything, { all: null }), "reset");
  const bee = texts(open(server, "user_b", everything, { all: null }), "reset");
  assert(ada.includes("Secret"), "the owner still receives their draft");
  assert(!bee.includes("Secret"), "a teammate does not receive that draft — me() is not shared");

  const computes = server.syncStats().computes;
  const ivm = server.syncStats().ivm;
  const edit = server.transaction();
  edit.edit(Issue, "issue_a").title = "renamed";
  server.commit(edit);
  assert(server.syncStats().computes === computes, "a title edit patches the result instead of re-querying");
  assert(server.syncStats().ivm > ivm, "the patch is counted as incremental maintenance");

  const other: StreamMessage[] = [];
  const stopOther = server.subscribe("user_c", (message) => other.push(message), payload(board, { board: null }));
  const mark = other.length;
  const noise = server.transaction();
  noise.edit(Issue, "issue_d").title = "elsewhere";
  server.commit(noise);
  assert(texts(other.slice(mark), "added").length === 0, "a write on another team does not fan out to this board");
  stopA();
  stopB();
  stopOther();

  const window = Sync.build({
    window: Sync.from(Issue).where("team", { id: "team_1" }).where("status", "open").orderBy("rank", "desc").limit(2),
  });
  const messages: StreamMessage[] = [];
  const stopW = server.subscribe("user_a", (message) => messages.push(message), payload(window, { window: null }));
  const shown = texts(messages, "reset");
  assert(shown.includes("issue_c") && shown.includes("issue_b") && !shown.includes("issue_a"), "the window is the top two ranks");
  const at = messages.length;
  const beforeWindow = server.syncStats().computes;
  const add = server.transaction();
  add.edit(Issue, "issue_top").title = "issue_top";
  add.edit(Issue, "issue_top").owner = { id: "user_a" };
  add.edit(Issue, "issue_top").team = { id: "team_1" };
  add.edit(Issue, "issue_top").status = "open";
  add.edit(Issue, "issue_top").rank = 9;
  add.edit(Issue, "issue_top").updatedAt = Date.now();
  server.commit(add);
  assert(texts(messages.slice(at), "added").includes("issue_top"), "the new top row is added");
  assert(texts(messages.slice(at), "removed").includes("issue_b"), "the row that fell out of the window is removed");
  assert(server.syncStats().computes === beforeWindow, "the window backfill does not re-run the query");
  stopW();

  const retained = new TripleServer({
    schema,
    storage,
    retain: { rules: new Map([["issue", () => true]]) },
  });
  const stopR = retained.subscribe("user_a", () => {}, payload(board, { board: null }));
  const keep = retained.transaction();
  keep.edit(Issue, "issue_a").title = "still";
  retained.commit(keep);
  assert(retained.syncStats().fallbacks.includes("retention"), "a custom retention rule falls back to a re-run and is logged");
  stopR();
}

function runExpiry(storage: StorageAdapter): Promise<void> {
  const UserE = Schema.from({ name: Schema.string() });
  const TeamE = Schema.from({ name: Schema.string() });
  const MemberE = Schema.from({ user: Schema.ref(UserE), team: Schema.ref(TeamE) });
  const IssueE = Schema.from({
    title: Schema.string(),
    owner: Schema.ref(UserE),
    team: Schema.ref(TeamE),
    status: Schema.string(),
    updatedAt: Schema.number(),
  }).access((r) => [r.via("team", MemberE, "user")]).relevance((r) => [r.for("updatedAt", "1s")]);
  const schemaE = Schema.build({ user: UserE, team: TeamE, member: MemberE, issue: IssueE });
  const server = new TripleServer({ schema: schemaE, storage });
  const tx = server.transaction();
  tx.edit(UserE, "user_a").name = "A";
  tx.edit(TeamE, "team_1").name = "One";
  tx.edit(MemberE, "member_a").user = { id: "user_a" };
  tx.edit(MemberE, "member_a").team = { id: "team_1" };
  tx.edit(IssueE, "issue_soon").title = "Soon";
  tx.edit(IssueE, "issue_soon").owner = { id: "user_a" };
  tx.edit(IssueE, "issue_soon").team = { id: "team_1" };
  tx.edit(IssueE, "issue_soon").status = "closed";
  tx.edit(IssueE, "issue_soon").updatedAt = Date.now() - 1000 + 80;
  server.commit(tx);
  const query = Sync.build({ board: Sync.from(IssueE).where("team", { id: "team_1" }) });
  const messages: StreamMessage[] = [];
  const stop = server.subscribe(
    "user_a",
    (message) => messages.push(message),
    toSyncSubscribe(query, schemaE.hash, { board: null }),
  );
  assert(texts(messages, "reset").includes("Soon"), "a row inside its .for window is synced");
  const mark = messages.length;
  return new Promise((resolve) => {
    setTimeout(() => {
      assert(texts(messages.slice(mark), "removed").includes("Soon"), "the server drops it when the .for rule lapses, with no sweepRetention call");
      stop();
      resolve();
    }, 250);
  });
}

function runCoverage(storage: StorageAdapter): void {
  const server = new TripleServer({ schema, storage });
  seed(server);
  const loopback = (actor: string): Transport => ({
    query: (message) => Promise.resolve(server.query(message, actor)),
    transact: (message) => Promise.resolve(server.transact(message, actor)),
    broadcast: () => Promise.resolve(),
    deltas: (_since, onMessage, getSync) => server.subscribe(actor, onMessage, getSync?.() ?? undefined),
  });
  const windowed = Sync.build({
    top: Query.from(Issue).where("status", "open").include(Comment, "issue").orderBy("rank", "desc").limit(2),
  });
  const ada = new TripleClient({ schema, transport: loopback("user_a"), sync: windowed });
  ada.connect();
  const open = Query.from(Issue).where("status", "open").orderBy("rank", "desc").limit(2);
  assert(ada.isCovered(open), "the synced query is covered");
  assert(
    ada.isCovered(open.where("team", { id: "team_1" }).limit(1)),
    "an extra where and a smaller limit are a narrowing",
  );
  assert(
    ada.isCovered(Query.from(Issue).where("status", "open").include(Comment, "issue").orderBy("rank", "desc").limit(1)),
    "the same includes and a smaller limit are covered",
  );
  assert(!ada.isCovered(Query.from(Issue).where("status", "open").orderBy("rank", "desc").limit(3)), "a larger limit is not covered");
  assert(!ada.isCovered(Query.from(Issue).where("status", "open").orderBy("rank", "asc").limit(1)), "a different order is not covered");
  assert(!ada.isCovered(Query.from(Issue).where("status", "open")), "dropping the limit asks for rows the window does not hold");
  assert(!ada.isCovered(Query.from(Issue).orderBy("rank", "desc").limit(2)), "dropping a where asks for rows the sync filtered out");
  assert(!ada.isCovered(Query.from(Comment).select({ body: true })), "an included entity is not a query root");
  assert(
    !ada.isCovered(
      Query.from(Issue)
        .where("status", "open")
        .whereEither(
          (branch) => branch.where("title", "Shared"),
          (branch) => branch.where("title", "Other"),
        )
        .orderBy("rank", "desc")
        .limit(1),
    ),
    "whereEither is not a proved narrowing",
  );
  let readThrew = false;
  try {
    ada.read(Query.from(Issue).select({ title: true }));
  } catch (error) {
    readThrew = error instanceof UncoveredQueryError && error.message.includes("client.query");
  }
  assert(readThrew, "an uncovered read throws and points at client.query");
  let watchThrew = false;
  try {
    ada.watch(Query.from(Comment).select({ body: true }));
  } catch (error) {
    watchThrew = error instanceof UncoveredQueryError;
  }
  assert(watchThrew, "an uncovered watch throws the same error");
  const rows = ada.read(
    Query.from(Issue).where("status", "open").where("title", "Shared").orderBy("rank", "desc").limit(1).select({ title: true }),
  );
  assert(rows.length === 1 && rows[0]!.title === "Shared", "a covered narrowing reads the local store");
  ada.disconnect();

  const recent = Sync.build({ recent: Query.from(Issue).where("updatedAt", "within", "30d") });
  const bee = new TripleClient({ schema, transport: loopback("user_a"), sync: recent });
  bee.connect();
  assert(bee.isCovered(Query.from(Issue).where("updatedAt", "within", "7d")), "a shorter rolling window is a narrowing");
  assert(
    bee.isCovered(Query.from(Issue).where("updatedAt", "within", "7d").where("status", "open")),
    "a rolling window plus a where is a narrowing",
  );
  assert(!bee.isCovered(Query.from(Issue).where("updatedAt", "within", "90d")), "a longer rolling window is not covered");
  assert(!bee.isCovered(Query.from(Issue)), "a query with no time bound is wider than the sync");
  bee.disconnect();

  const whole = new TripleClient({ schema, transport: loopback("user_a"), sync });
  whole.connect();
  assert(
    whole.isCovered(Query.from(Issue).orderBy("title", "asc").limit(1)),
    "a sync with no window covers a local window",
  );
  whole.disconnect();

  let refused = false;
  try {
    Sync.build({
      bad: Query.from(Issue).whereEither(
        (branch) => branch.where("title", "Shared"),
        (branch) => branch.where("title", "Other"),
      ),
    });
  } catch (error) {
    refused = error instanceof Error && error.message.includes("client.query");
  }
  assert(refused, "a sync query cannot use whereEither");
}

function runRelevanceGuard(storage: StorageAdapter): void {
  const IssueR = Schema.from({
    title: Schema.string(),
    status: Schema.string(),
  }).relevance((r) => [r.while("status", "open")]);
  const schemaR = Schema.build({ issue: IssueR });
  const server = new TripleServer({ schema: schemaR, storage });
  const tx = server.transaction();
  tx.edit(IssueR, "issue_open").title = "Open";
  tx.edit(IssueR, "issue_open").status = "open";
  tx.edit(IssueR, "issue_closed").title = "Closed";
  tx.edit(IssueR, "issue_closed").status = "closed";
  server.commit(tx);
  const definition = Sync.build({ all: Query.from(IssueR) });
  const messages = openOn(server, schemaR, definition);
  const shown = texts(messages, "reset");
  assert(shown.includes("Open") && !shown.includes("Closed"), "relevance is the max sync scope, even with no where");
  const fetched = server.query(
    {
      kind: "query",
      schema: schemaR.hash,
      payload: toPayload(Query.from(IssueR).where("status", "closed").select({ title: true })),
    },
    "user_a",
  );
  assert(
    fetched.triples.some((triple) => triple[2] === "Closed"),
    "client.query ignores relevance and still returns the closed row",
  );
}

function openOn(
  server: TripleServer,
  built: { hash: string },
  definition: SyncSchema,
): StreamMessage[] {
  const messages: StreamMessage[] = [];
  const stop = server.subscribe(
    "user_a",
    (message) => messages.push(message),
    toSyncSubscribe(definition, built.hash, { all: null }),
  );
  stop();
  return messages;
}

function runWithin(storage: StorageAdapter): Promise<void> {
  const IssueW = Schema.from({
    title: Schema.string(),
    updatedAt: Schema.number(),
  });
  const schemaW = Schema.build({ issue: IssueW });
  const server = new TripleServer({ schema: schemaW, storage });
  const tx = server.transaction();
  tx.edit(IssueW, "issue_fresh").title = "Fresh";
  tx.edit(IssueW, "issue_fresh").updatedAt = Date.now();
  tx.edit(IssueW, "issue_stale").title = "Stale";
  tx.edit(IssueW, "issue_stale").updatedAt = Date.now() - 5_000;
  server.commit(tx);
  const definition = Sync.build({
    recent: Query.from(IssueW).where("updatedAt", "within", "1s"),
  });
  const messages: StreamMessage[] = [];
  const stop = server.subscribe(
    "user_a",
    (message) => messages.push(message),
    toSyncSubscribe(definition, schemaW.hash, { recent: null }),
  );
  const shown = texts(messages, "reset");
  assert(shown.includes("Fresh") && !shown.includes("Stale"), "a rolling where keeps rows inside the window");
  const edit = server.transaction();
  edit.edit(IssueW, "issue_fresh").updatedAt = Date.now() - 1000 + 80;
  server.commit(edit);
  const mark = messages.length;
  return new Promise((resolve) => {
    setTimeout(() => {
      assert(
        texts(messages.slice(mark), "removed").includes("Fresh"),
        "a rolling where leaves on the same timer as relevance",
      );
      stop();
      resolve();
    }, 250);
  });
}

async function main(): Promise<void> {
  const memory = () => new MemoryStorage();
  runReconnectPolicy();
  runCatchUp(memory());
  runFreshness(memory());
  runGuardrails(memory());
  runDedupe(memory());
  runLargeResult(memory());
  runSharedBytes(memory());
  await runSocketSync(memory());
  runFastAttach(memory());
  runBusy(memory());
  runScale(memory());
  await runExpiry(memory());
  runWindow(memory());
  runMembership(memory());
  runMove(memory());
  runWriteAndQuery(memory());
  await runClient(memory());
  runCoverage(memory());
  runRelevanceGuard(memory());
  await runWithin(memory());
  runRetention(memory());

  const dir = tmpdir();
  const files: string[] = [];
  const sqlite = () => {
    const path = join(dir, `triple-sync-${files.length}-${process.pid}.db`);
    files.push(path);
    return new SqliteStorage(path);
  };
  runCatchUp(sqlite());
  runFreshness(sqlite());
  runGuardrails(sqlite());
  runDedupe(sqlite());
  runLargeResult(sqlite());
  runSharedBytes(sqlite());
  await runSocketSync(sqlite());
  runFastAttach(sqlite());
  runBusy(sqlite());
  runScale(sqlite());
  await runExpiry(sqlite());
  runWindow(sqlite());
  runMembership(sqlite());
  runMove(sqlite());
  runWriteAndQuery(sqlite());
  await runClient(sqlite());
  runCoverage(sqlite());
  runRelevanceGuard(sqlite());
  await runWithin(sqlite());
  runRetention(sqlite());
  for (const path of files) rmSync(path, { force: true });

  console.log(`sync: ok (${checks} checks, memory + sqlite)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
