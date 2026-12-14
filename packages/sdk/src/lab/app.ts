/**
 * The lab's app: a small issue tracker, shared by the server and the three
 * clients. Every export that is a query or a mutation is registered on the
 * server under its source hash (see server.ts).
 */

// Loads the function runtime: `app.query` and `app.mutation` need it.
import "../sdk/shared/fnquery.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";

const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });

export const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: [{ where: {} }] });

// Team and Member refer to each other, so each side is typed explicitly.
type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
/** A team: its members may see it; only an admin may change it. */
export const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") })
  .roles({ member: ["members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({
    read: ["member", "admin"],
    create: ["admin"],
    update: ["admin"],
    delete: ["admin"],
  });
/** Someone on a team: their teammates may see it; an admin adds people, and anyone may leave. */
export const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) })
  .roles({ self: ["user.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({
    read: ["teammate", "admin"],
    create: ["admin"],
    delete: ["self", "admin"],
  });

export const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("open", "done"),
  notes: Schema.string().optional(),
  closedAt: Schema.number().optional(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
})
  .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
  .rules({
    read: ["owner", "teammate"],
    update: ["owner", "teammate"],
    fields: { notes: { read: ["owner"] } },
  });

export const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });

// ---- queries --------------------------------------------------------------

/** The open issues of one team: the same answer for everyone on it. */
export const teamIssues = app.query(async (db, _ctx, { team }: { team: Ref<typeof Team> }) =>
  db.issues.where({ team, status: "open" }).select({ title: true, owner: { name: true } }),
);

/** The caller's own issues, with their notes, which only the owner may read: an answer per person. */
export const myIssues = app.query(async (db, { actor }) =>
  db.issues.where({ owner: { actor } }).select({ title: true, status: true, notes: true }),
);

/** One issue. Teammates looking at the same issue share one run. */
export const issueDetail = app.query(async (db, _ctx, { id }: { id: string }) => {
  const issue = await db.issues.get(id);
  return issue ? { title: issue.title, status: issue.status, owner: issue.owner._id } : null;
});

// ---- mutations ------------------------------------------------------------

export const closeIssue = app.mutation(async (db, _ctx, { id }: { id: string }) => {
  await db.issues.update(id, { status: "done", closedAt: db.now() });
});

export const reopenIssue = app.mutation(async (db, _ctx, { id }: { id: string }) => {
  await db.issues.update(id, { status: "open" });
});

export const renameIssue = app.mutation(async (db, _ctx, { id, title }: { id: string; title: string }) => {
  await db.issues.update(id, { title });
});

export const addIssue = app.mutation(
  async (db, _ctx, { team, owner, title }: { team: Ref<typeof Team>; owner: Ref<typeof User>; title: string }) => {
    await db.issues.create({ title, status: "open", team, owner });
  },
);

