/**
 * Type-level tests for roles, rules, and select. `npm run typecheck` is the assertion.
 */

import { Query, type Selected } from "./fnquery.ts";
import { Schema, type FieldBuilder, type FieldReads, type ManyBuilder } from "./schema.ts";
import type { Ref } from "./types.ts";

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const User = Schema.from({
  name: Schema.string(),
  email: Schema.string(),
  isAdmin: Schema.boolean(),
})
  .roles({ self: "$me", admin: "$me.isAdmin" })
  .rules({ read: "everyone", write: ["self", "admin"], fields: { email: { read: ["self", "admin"] } } });

// Cycles need a type alias, the same constraint mutual refs already have.
type TeamFields = {
  name: FieldBuilder<"string", false, false>;
  members: ManyBuilder<MemberFields, "team">;
  issues: ManyBuilder<IssueFields, "team">;
};
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
type IssueFields = FieldReads<"notes"> & {
  title: FieldBuilder<"string", false, false>;
  status: FieldBuilder<"string", false, false, never, "draft" | "open" | "done">;
  notes: FieldBuilder<"string", false, false>;
  owner: FieldBuilder<"ref", false, false, typeof User>;
  team: FieldBuilder<"ref", false, false, TeamFields>;
  comments: ManyBuilder<CommentFields, "issue">;
};
type CommentFields = {
  body: FieldBuilder<"string", false, false>;
  author: FieldBuilder<"ref", false, false, typeof User>;
  issue: FieldBuilder<"ref", false, false, IssueFields>;
};

const Team: TeamFields = Schema.from({
  name: Schema.string(),
  members: Schema.many((): MemberFields => Member, "team"),
  issues: Schema.many((): IssueFields => Issue, "team"),
})
  .roles({ member: "members.user", admin: "$me.isAdmin" })
  .rules({ read: ["member", "admin"], write: ["admin"] });

const Member: MemberFields = Schema.from({
  team: Schema.ref((): TeamFields => Team),
  user: Schema.ref(User),
})
  .roles({ self: "user", teammate: "team.members.user", admin: "$me.isAdmin" })
  .rules({ read: ["self", "teammate", "admin"], write: ["admin"] });

const Issue: IssueFields = Schema.from({
  title: Schema.string(),
  status: Schema.oneOf("draft", "open", "done"),
  notes: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref((): TeamFields => Team),
  comments: Schema.many((): CommentFields => Comment, "issue"),
})
  .roles({ owner: "owner", teammate: "team.members.user", admin: "$me.isAdmin" })
  .rules({
    read: ["owner", { role: "teammate", when: { status: Query.not("draft") } }, "admin"],
    write: ["owner", "admin"],
    fields: {
      notes: { read: ["owner", "admin"] },
      status: { write: ["owner", "teammate", "admin"] },
    },
  });

const Comment: CommentFields = Schema.from({
  body: Schema.string(),
  author: Schema.ref(User),
  issue: Schema.ref((): IssueFields => Issue),
})
  .roles({ author: "author", reader: "issue.team.members.user" })
  .rules({ read: ["author", "reader"], write: ["author"] });

const app = Schema.define({ User, Team, Member, Issue, Comment });

const openForMe = app.query(async (db, { me }) =>
  db.issues.where({ owner: me, status: Query.not("done") }).select({ title: true, status: true }),
);

const myTeams = app.query(async (db, { me }) =>
  db.teams.where({ members: { user: me } }).select({ name: true, members: { user: { name: true } } }),
);

const issueDetail = app.query(async (db, _ctx, { id }: { id: Ref<typeof Issue> }) =>
  db.issues.get(id).select({
    title: true,
    status: true,
    notes: true,
    owner: { name: true },
    team: { name: true, members: { user: { name: true } } },
    comments: { body: true, author: { name: true } },
  }),
);

const closeIssue = app.mutation(async (db, _ctx, { id }: { id: Ref<typeof Issue> }) => {
  await db.issues.update(id, { status: "done" });
});

const addComment = app.mutation(async (db, { me }, { issue, body }: { issue: Ref<typeof Issue>; body: string }) => {
  await db.comments.create({ issue, body, author: me });
});

type OpenRow = Awaited<ReturnType<typeof openForMe.fn>> extends (infer R)[] ? R : never;
type _openTitle = Expect<Equal<OpenRow["title"], string>>;
type _openStatus = Expect<Equal<OpenRow["status"], "draft" | "open" | "done">>;

type Detail = NonNullable<Awaited<ReturnType<typeof issueDetail.fn>>>;
type _notes = Expect<Equal<Detail["notes"], string | undefined>>;
type _detailTitle = Expect<Equal<Detail["title"], string>>;
type _ownerName = Expect<Equal<Detail["owner"], { name: string } | null>>;
type _comments = Expect<Equal<Detail["comments"][number]["body"], string>>;

const kept = Query.not("done");
export const keptStatus = app.query(async (db) => db.issues.where({ status: kept }));

export type _anchors = [_openTitle, _openStatus, _notes, _detailTitle, _ownerName, _comments, _noSchemaNot, typeof closeIssue, typeof addComment, typeof myTeams, Selected<IssueFields, { title: true }>];

Schema.from({ name: Schema.string() }).roles({ self: "$me" });

// @ts-expect-error bad path segment
Schema.from({ owner: Schema.ref(User) }).roles({ owner: "ownerr" });

// @ts-expect-error a role path must end at the caller, not at a team
Schema.from({ team: Schema.ref(Team), owner: Schema.ref(User) }).roles({ member: "team" });

// @ts-expect-error $me.email is a string, not a boolean
User.roles({ admin: "$me.email" });

const BadRules = Schema.from({ title: Schema.string(), owner: Schema.ref(User) }).roles({ owner: "owner" });
// @ts-expect-error unknown role
BadRules.rules({ read: ["nope"] });
// @ts-expect-error unknown field
BadRules.rules({ read: "owner", fields: { missing: { read: ["owner"] } } });

// @ts-expect-error "dne" is not one of draft | open | done
app.query(async (db) => db.issues.where({ status: Query.not("dne") }));

const notDraft = Query.not("draft");
Schema.from({ status: Schema.oneOf("draft", "open", "done"), owner: Schema.ref(User) })
  .roles({ owner: "owner" })
  .rules({ read: [{ role: "owner", when: { status: notDraft } }] });

Schema.from({ status: Schema.oneOf("draft", "open", "done"), owner: Schema.ref(User) })
  .roles({ owner: "owner" })
  // @ts-expect-error "dne" is not one of draft | open | done
  .rules({ read: [{ role: "owner", when: { status: Query.not("dne") } }] });

type _noSchemaNot = Expect<Equal<"not" extends keyof typeof Schema ? true : false, false>>;

// @ts-expect-error unknown select field
app.query(async (db) => db.issues.where({}).select({ nope: true }));
