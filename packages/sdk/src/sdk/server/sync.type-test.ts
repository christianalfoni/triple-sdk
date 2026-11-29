/**
 * Type-level tests for model access and the sync schema.
 * `pnpm --filter triple-sdk typecheck` is the assertion.
 */

import { TripleClient } from "../client/client.ts";
import { Query } from "../shared/query.ts";
import { Schema, type SyncContract } from "../shared/schema.ts";
import { Sync } from "./sync.ts";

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
  closedAt: Schema.number().optional(),
  tags: Schema.string().multiple(),
}).access((r) => [
  r.me("owner").when("status", "draft"),
  r.via("team", Member, "user").whenNot("status", "draft"),
]);
const Comment = Schema.from({
  body: Schema.string(),
  issue: Schema.ref(Issue),
});

const teamIssues = Sync.from(Issue).include(Comment, "issue").snapshotBy("team");
const myDrafts = Sync.from(Issue).where("status", "draft").snapshotBy("owner");
const sync = Sync.build({ teamIssues, myDrafts });

type Models = typeof sync extends SyncContract<infer M> ? M : never;
type _ownerInStore = Expect<typeof Issue extends Models ? true : false>;
type _commentInStore = Expect<typeof Comment extends Models ? true : false>;
type _userNotInStore = Expect<typeof User extends Models ? false : true>;

declare const client: TripleClient<Models>;
const local = client.read(Query.from(Issue).select({ title: true, status: true }));
type _localTitle = Expect<Equal<(typeof local)[number]["title"], string>>;

const found = client.query(Query.from(Comment).select({ body: true }));
type _queryBody = Expect<Equal<Awaited<typeof found>[number]["body"], string>>;

export type _syncAssertions = [_ownerInStore, _commentInStore, _userNotInStore, _localTitle, _queryBody];

// @ts-expect-error — User is not delivered by this sync schema
client.read(Query.from(User).select({ name: true }));

// @ts-expect-error — "nope" is not a field
Sync.from(Issue).where("nope", "x");

// @ts-expect-error — status is a string
Sync.from(Issue).where("status", 1);

// @ts-expect-error — body is not a ref to Issue
Sync.from(Issue).include(Comment, "body");

// @ts-expect-error — owner refs User, not Issue
Sync.from(Issue).include(Issue, "owner");

// @ts-expect-error — tags is a list, not a snapshot key
Sync.from(Issue).snapshotBy("tags");

// @ts-expect-error — nope is not a field
Sync.from(Issue).snapshotBy("nope");

Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
  status: Schema.string(),
  closedAt: Schema.number().optional(),
}).access((r) => [
  // @ts-expect-error — nope is not a field
  r.me("nope"),
  // @ts-expect-error — closedAt is a number, not an actor id
  r.me("closedAt"),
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
