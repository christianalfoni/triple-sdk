/**
 * Type-level tests for auth, roles, rules, and select. `npm run typecheck` is the assertion.
 */

import { Query, type Selected } from "./fnquery.ts";
import { Schema, type FieldBuilder, type FieldReads, type ManyBuilder } from "./schema.ts";
import type { Ref } from "./types.ts";
import type { TripleServer } from "../server/server.ts";

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } });

const User = AppSchema.from({
  name: Schema.string(),
  email: Schema.string(),
  auth: Schema.ref("$Auth"),
});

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

const Team: TeamFields = AppSchema.from({
  name: Schema.string(),
  members: Schema.many((): MemberFields => Member, "team"),
  issues: Schema.many((): IssueFields => Issue, "team"),
});

const Member: MemberFields = AppSchema.from({
  team: Schema.ref((): TeamFields => Team),
  user: Schema.ref(User),
});

const Issue: IssueFields = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("draft", "open", "done"),
  notes: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref((): TeamFields => Team),
  comments: Schema.many((): CommentFields => Comment, "issue"),
})
  .roles({ owner: ["owner.auth", "=", "$auth"], teammate: ["team.members.user.auth", "=", "$auth"], admin: ["$auth.isAdmin", "=", true] })
  .rules({
    read: ["owner", "teammate", "admin", { roles: ["owner", "teammate"], where: { status: Query.not("draft") } }],
    update: ["owner", "admin"],
    fields: {
      notes: { read: ["owner", "admin"] },
      status: { write: ["owner", "teammate", "admin"] },
    },
  });

const Comment: CommentFields = AppSchema.from({
  body: Schema.string(),
  author: Schema.ref(User),
  issue: Schema.ref((): IssueFields => Issue),
})
  .roles({ author: ["author.auth", "=", "$auth"], reader: ["issue.team.members.user.auth", "=", "$auth"] })
  .rules({ read: ["author", "reader"], update: ["author"] });

const app = AppSchema.build({ User, Team, Member, Issue, Comment });

const openByAuth = app.query(async (db, { auth }) =>
  db.issues.where({ owner: { auth }, status: Query.not("done") }).select({ title: true, status: true }),
);
type _nestedTitle = Expect<Equal<Awaited<ReturnType<typeof openByAuth.fn>>[number]["title"], string>>;

const openForMe = app.query(async (db, { auth }) => {
  if (!auth) return [];
  const mine = await db.users.where({ auth: { _id: auth._id } });
  const me = mine[0];
  if (!me) return [];
  return db.issues.where({ owner: { _id: me._id }, status: Query.not("done") }).select({ title: true, status: true });
});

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

const addComment = app.mutation(async (db, { auth }, args: { issue: Ref<typeof Issue>; body: string; author: Ref<typeof User> }) => {
  if (!auth) return;
  await db.comments.create({ issue: args.issue, body: args.body, author: args.author });
});

type OpenRow = Awaited<ReturnType<typeof openForMe.fn>> extends (infer R)[] ? R : never;
type _openTitle = Expect<Equal<OpenRow["title"], string>>;
type _openStatus = Expect<Equal<OpenRow["status"], "draft" | "open" | "done">>;

type Detail = NonNullable<Awaited<ReturnType<typeof issueDetail.fn>>>;
type _notes = Expect<Equal<Detail["notes"], string | undefined>>;
type _detailTitle = Expect<Equal<Detail["title"], string>>;
type _ownerName = Expect<Equal<Detail["owner"], ({ readonly _id: string } & { name: string }) | null>>;
type _comments = Expect<Equal<Detail["comments"][number]["body"], string>>;

const kept = Query.not("done");
export const keptStatus = app.query(async (db) => db.issues.where({ status: kept }));

const Note = AppSchema.from({ meta: Schema.object({ x: Schema.number(), y: Schema.number() }) });
const notes = AppSchema.build({ Note });
const replaceMeta = notes.mutation(async (db, _ctx, { id }: { id: Ref<typeof Note> }) => {
  await db.notes.update(id, { meta: { x: 1, y: 2 } });
});

export type _anchors = [
  _openTitle,
  _openStatus,
  _notes,
  _detailTitle,
  _ownerName,
  _comments,
  _noSchemaNot,
  _authAdmin,
  _nestedTitle,
  typeof closeIssue,
  typeof addComment,
  typeof replaceMeta,
  _listedNotes,
  _listedTitle,
  _conditionedNotes,
  _conditionedTitle,
  Selected<IssueFields, { title: true }>,
];

const seesAdmin = app.query(async (_db, { auth }) => auth?.isAdmin === true);
type _authAdmin = Expect<Equal<Awaited<ReturnType<typeof seesAdmin.fn>>, boolean>>;
type _noSchemaNot = Expect<Equal<"not" extends keyof typeof Schema ? true : false, false>>;

// @ts-expect-error auth fields are primitives
Schema.configure({ auth: { owner: Schema.ref(User) } });

// @ts-expect-error path must end on $Auth
AppSchema.from({ owner: Schema.ref(User) }).roles({ owner: ["owner", "=", "$auth"] });

// @ts-expect-error bad path segment
AppSchema.from({ owner: Schema.ref(User) }).roles({ owner: ["ownerr.auth", "=", "$auth"] });

// @ts-expect-error unknown auth field
AppSchema.from({ owner: Schema.ref(User) }).roles({ admin: ["$auth.nope", "=", true] });

const labeled = Schema.configure({ auth: { isAdmin: Schema.boolean(), label: Schema.string() } });
const LabeledUser = labeled.from({ auth: Schema.ref("$Auth") });
labeled.from({ owner: Schema.ref(LabeledUser) }).roles({ admin: ["$auth.isAdmin", "=", true] });
// @ts-expect-error label is not a boolean
labeled.from({ owner: Schema.ref(LabeledUser) }).roles({ tag: ["$auth.label", "=", true] });

const listed = AppSchema
  .from({ title: Schema.string(), notes: Schema.string(), owner: Schema.ref(User) })
  .roles({ owner: ["owner.auth", "=", "$auth"], admin: ["$auth.isAdmin", "=", true] })
  .rules({
    read: ["owner", "admin"],
    update: ["owner"],
    fields: { notes: { read: ["owner", "admin"] } },
  });
const listedApp = AppSchema.build({ Listed: listed });
const listedNotes = listedApp.query(async (db) => db.listeds.where({}).select({ notes: true, title: true }));
type ListedRow = Awaited<ReturnType<typeof listedNotes.fn>> extends (infer R)[] ? R : never;
type _listedNotes = Expect<Equal<ListedRow["notes"], string | undefined>>;
type _listedTitle = Expect<Equal<ListedRow["title"], string>>;

const conditioned = AppSchema
  .from({
    title: Schema.string(),
    status: Schema.oneOf("draft", "open", "done"),
    notes: Schema.string(),
    owner: Schema.ref(User),
  })
  .roles({ owner: ["owner.auth", "=", "$auth"], admin: ["$auth.isAdmin", "=", true] })
  .rules({
    read: [{ roles: ["admin"], where: { status: Query.not("draft"), owner: { name: "Ada" } } }],
    fields: { notes: { read: [{ roles: ["owner"], where: { status: Query.not("draft") } }] } },
  });
const conditionedApp = AppSchema.build({ Conditioned: conditioned });
const conditionedNotes = conditionedApp.query(async (db) => db.conditioneds.where({}).select({ notes: true, title: true }));
type ConditionedRow = Awaited<ReturnType<typeof conditionedNotes.fn>> extends (infer R)[] ? R : never;
type _conditionedNotes = Expect<Equal<ConditionedRow["notes"], string | undefined>>;
type _conditionedTitle = Expect<Equal<ConditionedRow["title"], string>>;

AppSchema
  .from({ title: Schema.string(), status: Schema.string(), owner: Schema.ref(User) })
  .roles({ owner: ["owner.auth", "=", "$auth"] })
  .rules({
    read: [
      {
        roles: ["owner"],
        where: {
          // @ts-expect-error unknown field
          missing: true,
        },
      },
    ],
  });

AppSchema
  .from({ title: Schema.string(), owner: Schema.ref(User) })
  .roles({ owner: ["owner.auth", "=", "$auth"] })
  // @ts-expect-error a function is not a rule list
  .rules((role: { readonly owner: boolean }) => ({ read: role.owner }));

AppSchema
  .from({ title: Schema.string(), owner: Schema.ref(User) })
  .roles({ owner: ["owner.auth", "=", "$auth"] })
  // @ts-expect-error unknown role
  .rules({ read: ["nope"] });

app.query(async (db, { auth }) =>
  db.issues.where({
    owner: {
      // @ts-expect-error $Auth has no name field, and a ref value is { _id }
      auth: { name: auth?._id },
    },
  }),
);

// @ts-expect-error "dne" is not one of draft | open | done
app.query(async (db) => db.issues.where({ status: Query.not("dne") }));

// @ts-expect-error unknown select field
app.query(async (db) => db.issues.where({}).select({ nope: true }));

notes.mutation(async (db, _ctx, { id }: { id: Ref<typeof Note> }) => {
  // @ts-expect-error a partial object is not a write
  await db.notes.update(id, { meta: { x: 1 } });
});

app.mutation(async (db) => {
  // @ts-expect-error clients cannot write auth
  await db.auths.where({});
});

// @ts-expect-error an object cannot hold a ref
Schema.object({ owner: Schema.ref(User) });

// The server takes the app, so `auth.upsert` is typed from the configured auth fields.
declare const server: TripleServer<typeof app>;
server.auth.upsert("ada", { isAdmin: false });
// @ts-expect-error not an auth field
server.auth.upsert("ada", { isAdmn: true });
// @ts-expect-error isAdmin is a boolean
server.auth.upsert("ada", { isAdmin: "yes" });
// @ts-expect-error a required auth field cannot be left out
server.auth.upsert("ada", {});

// A model derived from one configured schema is not accepted by another's build at runtime;
// the type does not see the factory, so this is checked by `fnquery.ts`, not here.

// Comparison roles: an auth field against a row field, typed on both sides.
const OrgSchema = Schema.configure({ auth: { orgId: Schema.string(), email: Schema.string() } });
const OrgProject = OrgSchema.from({ orgId: Schema.string(), owner: Schema.ref(User) });
OrgSchema.from({ title: Schema.string(), orgId: Schema.string(), invited: Schema.string().multiple(), project: Schema.ref(OrgProject) })
  .roles({
    sameOrg: ["$auth.orgId", "=", "orgId"],
    projectOrg: ["$auth.orgId", "=", "project.orgId"],
    invitee: ["$auth.email", "=", "invited"],
  })
  .rules({ read: ["sameOrg", "projectOrg", "invitee"] });
// @ts-expect-error no such field on the auth row
OrgSchema.from({ orgId: Schema.string() }).roles({ bad: ["$auth.tenant", "=", "orgId"] });
// @ts-expect-error no such field on the row
OrgSchema.from({ orgId: Schema.string() }).roles({ bad: ["$auth.orgId", "=", "tenantId"] });
// A ref compares by the id it points at.
OrgSchema.from({ project: Schema.ref(OrgProject) }).roles({ inProject: ["$auth.orgId", "=", "project"] });
// @ts-expect-error a collaborative text field cannot be compared
OrgSchema.from({ body: Schema.collabText() }).roles({ bad: ["$auth.orgId", "=", "body"] });

// `after` belongs to write lists only.
OrgSchema.from({ orgId: Schema.string(), status: Schema.string() })
  .roles({ sameOrg: ["$auth.orgId", "=", "orgId"] })
  .rules({ update: [{ roles: ["sameOrg"], after: { where: { status: ["open", "done"] } } }] });
OrgSchema.from({ orgId: Schema.string() })
  .roles({ sameOrg: ["$auth.orgId", "=", "orgId"] })
  // @ts-expect-error a read has no row "as it lands"
  .rules({ read: [{ roles: ["sameOrg"], after: { roles: ["sameOrg"] } }] });

// A function where: the row's own fields, typed. It is not given the caller.
OrgSchema.from({ orgId: Schema.string(), seats: Schema.number(), owner: Schema.ref(User) })
  .roles({ sameOrg: ["$auth.orgId", "=", "orgId"] })
  .rules({
    read: [
      {
        roles: ["sameOrg"],
        where: (row) => {
          const seats: number | undefined = row.seats;
          const owner: string | undefined = row.owner?._id;
          return seats !== undefined && owner !== undefined;
        },
      },
    ],
    update: [{ roles: ["sameOrg"], after: { where: (row) => (row.seats ?? 0) >= 0 } }],
  });
OrgSchema.from({ orgId: Schema.string() }).rules({
  // @ts-expect-error no such field on the row
  read: [{ where: (row) => row.tenant === "x" }],
});
OrgSchema.from({ orgId: Schema.string() }).rules({
  // @ts-expect-error a function is a where, not an entry of its own
  read: [(row) => row.orgId === "x"],
});

// Comparison roles take an operator.
const LevelSchema = Schema.configure({ auth: { level: Schema.number(), orgId: Schema.string() } });
LevelSchema.from({ clearance: Schema.number(), orgId: Schema.string() }).roles({
  cleared: ["$auth.level", ">=", "clearance"],
  below: ["$auth.level", "<", "clearance"],
  otherOrg: ["$auth.orgId", "!=", "orgId"],
});
// @ts-expect-error not an operator
LevelSchema.from({ clearance: Schema.number() }).roles({ bad: ["$auth.level", "=>", "clearance"] });
