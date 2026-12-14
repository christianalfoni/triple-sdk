/**
 * An app for the worker-thread tests: issues readable by members of their
 * team. Worker threads import it (they cannot be handed the app), so it is
 * a module of its own; the tests import the same one.
 */

import { Schema, type FieldBuilder, type ManyBuilder } from "../../sdk/shared/schema.ts";
import { defineRegistry } from "../../sdk/shared/fnquery.ts";

const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
export const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
export const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
export const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
export const Issue = AppSchema.from({ title: Schema.string(), urgent: Schema.boolean(), team: Schema.ref(Team), owner: Schema.ref(User).optional() })
  .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
  .rules({ read: ["owner", "teammate"], update: ["owner", "teammate"] });
export const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });

/** Urgent issues the caller may see, as `id:title`. */
export const urgentTitles = app.query(async (db) =>
  (await db.issues.where({ urgent: true }).select({ title: true })).map((row) => `${row._id}:${row.title}`).sort(),
);

/** The caller's own issues: a find through the owner's actor, which asks "is user_x mine?". */
export const mine = app.query(async (db, { actor }) =>
  (await db.issues.where({ owner: { actor } }).select({ title: true })).map((row) => row._id).sort(),
);

export const queries = defineRegistry({ [urgentTitles.hash]: urgentTitles, [mine.hash]: mine });
