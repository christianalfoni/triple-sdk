/**
 * Type-level tests for model access and snapshotless sync.
 * `pnpm --filter triple-sdk typecheck` is the assertion.
 */

import { TripleClient } from "../client/client.ts";
import { Query } from "../shared/query.ts";
import { Schema, type SyncContract } from "../shared/schema.ts";
import { Sync } from "../shared/sync.ts";

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
const Member = Schema.from({
  user: Schema.ref(User),
  team: Schema.ref(Team),
  role: Schema.string(),
});
const Issue = Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
  status: Schema.string(),
  rank: Schema.number().optional(),
  tags: Schema.string().multiple(),
}).access((r) => [
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]).relevance((r) => [
  r.while("status", ["open", "draft"]),
  r.for("rank", "30d"),
]);
const Comment = Schema.from({
  body: Schema.string(),
  issue: Schema.ref(Issue),
});

const teamIssues = Query.from(Issue).include(Comment, "issue");
const latest = Query.from(Issue).where("rank", "within", "7d").orderBy("rank", "desc").limit(50);
const sync = Sync.build({ teamIssues, latest });

type Models = typeof sync extends SyncContract<infer M> ? M : never;
type _issueInStore = Expect<typeof Issue extends Models ? true : false>;
type _commentInStore = Expect<typeof Comment extends Models ? true : false>;
type _userNotInStore = Expect<typeof User extends Models ? false : true>;

declare const client: TripleClient<Models>;
const local = client.read(Query.from(Issue).select({ title: true, status: true }));
type _localTitle = Expect<Equal<(typeof local)[number]["title"], string>>;

const found = client.query(Query.from(Comment).select({ body: true }));
type _queryBody = Expect<Equal<Awaited<typeof found>[number]["body"], string>>;

const people = client.query(Query.from(User).select({ name: true }));
type _queryUser = Expect<Equal<Awaited<typeof people>[number]["name"], string>>;

export type _syncAssertions = [
  _issueInStore,
  _commentInStore,
  _userNotInStore,
  _localTitle,
  _queryBody,
  _queryUser,
];

// @ts-expect-error — User is not delivered by this sync schema
client.read(Query.from(User).select({ name: true }));

// @ts-expect-error — "nope" is not a field
Query.from(Issue).where("nope", "x");

// @ts-expect-error — status is a string, not a timestamp
Query.from(Issue).where("status", "within", "30d");

// @ts-expect-error — a duration is 30d, 12h, 45m, or 10s
Query.from(Issue).where("rank", "within", "nope");

// @ts-expect-error — status is a string
Sync.from(Issue).where("status", 1);

// @ts-expect-error — body is not a ref to Issue
Sync.from(Issue).include(Comment, "body");

// @ts-expect-error — owner refs User, not Issue
Sync.from(Issue).include(Issue, "owner");

// @ts-expect-error — tags is a list, not an order key
Sync.from(Issue).orderBy("tags", "desc");

// @ts-expect-error — owner is a ref, and refs do not rank
Sync.from(Issue).orderBy("owner", "asc");

// @ts-expect-error — nope is not a field
Sync.from(Issue).orderBy("nope", "asc");

Schema.from({
  status: Schema.string(),
  rank: Schema.number().optional(),
  title: Schema.string(),
  tags: Schema.string().multiple(),
}).relevance((r) => [
  // @ts-expect-error — nope is not a field
  r.while("nope", "open"),
  // @ts-expect-error — status is a string
  r.while("status", [1]),
  // @ts-expect-error — title is not a timestamp
  r.for("title", "30d"),
  // @ts-expect-error — tags is a list, not a timestamp
  r.for("tags", "1d"),
  // @ts-expect-error — a duration is 30d, 12h, 45m, or 10s
  r.for("rank", "nope"),
  r.while("status", ["open"]),
  r.for("rank", "30d"),
]);

Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
  status: Schema.string(),
  rank: Schema.number().optional(),
}).access((r) => [
  // @ts-expect-error — nope is not a field
  r.me("nope"),
  // @ts-expect-error — rank is a number, not an actor id
  r.me("rank"),
  // @ts-expect-error — status is not a ref
  r.via("status", Member, "user"),
  // @ts-expect-error — Comment has no team ref
  r.via("team", Comment, "issue"),
  // @ts-expect-error — role is a string, not a ref to the actor
  r.via("team", Member, "role"),
  // @ts-expect-error — status is a string, not a number
  r.me("owner").when("status", 1),
  // @ts-expect-error — nope is not a field
  r.me("owner").when("nope", "draft"),
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]);
