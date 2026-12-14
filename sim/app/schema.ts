/**
 * The product: an issue tracker for many teams. An owner or a teammate may
 * read and update an issue; only its owner may read its notes.
 */

// Loads the function runtime: `app.query` and `app.mutation` need it.
import "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../../packages/sdk/src/sdk/shared/schema.ts";

const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });

export const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: [{ where: {} }] });

// Team and Member refer to each other, so each side is typed explicitly.
type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
export const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
export const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });

export const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("open", "blocked", "done"),
  priority: Schema.number(),
  notes: Schema.string().optional(),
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
