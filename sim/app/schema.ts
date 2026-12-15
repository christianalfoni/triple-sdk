/**
 * The product: an issue tracker for many teams. An owner or a teammate may
 * read and update an issue; only its owner may read its notes.
 */

// Loads the function runtime: `app.query` and `app.mutation` need it.
import "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema } from "../../packages/sdk/src/sdk/shared/schema.ts";

const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });

export const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });

// Team and Member refer to each other, so each side is typed explicitly.
type TeamSchema = { name: Schema.String; members: Schema.Many<MemberSchema, "team"> };
type MemberSchema = {
  team: Schema.Ref<TeamSchema>;
  user: Schema.Ref<typeof User>;
};
export const Team = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberSchema => Member, "team") });
export const Member = AppSchema.from({ team: Schema.ref((): TeamSchema => Team), user: Schema.ref(User) });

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
