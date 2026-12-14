// SHAPE ONLY — imported by client AND server. The rules live here too, as
// data: `.roles()` names who a caller can be for a row (a path that reaches
// their `$actor` row: `["owner.actor", "=", "$actor"]`), `.rules()` lists which roles may do what. Clients never
// evaluate them; the server applies them inside every scan and write.
//
// Why entities: an entity is just its fields — the NAME is the key in
// Schema.build, written once; wire predicates (todo/text) are generated — and
// Schema.ref(User) carries its target in the TYPE, which is what
// lets queries and role paths nest with bare keys and computed result types.
// Why required-by-default: the type claims `string`, and the server enforces it on
// every write — types that cannot lie. Cost of it all: ~500 bytes per triple in
// memory, ~35 bytes serialized.

import { Schema, type FieldBuilder, type ManyBuilder } from "../../sdk/shared/schema.ts";

// The caller is a `$actor` row (`$actor_christian`); each User points at one.
// The demo writes with client.transact (raw operations), so it opts in.
const AppSchema = Schema.configure({ actor: { email: Schema.string() }, rawWrites: true });

// Names are public; only you may create, change or delete your own user.
// `"anyone"` is the built-in role every caller holds. `[]` is the opposite: nobody.
export const User = AppSchema.from({
  name: Schema.string(),
  actor: Schema.ref("$actor"),
})
  .roles({ self: ["actor", "=", "$actor"] })
  .rules({ read: ["anyone"], update: ["self"] });

// Team ↔ Member is a cycle, so each side gets a type alias: TypeScript cannot
// infer it (the same constraint a mutual Schema.ref has).
type TeamFields = {
  name: FieldBuilder<"string", false, false>;
  members: ManyBuilder<MemberFields, "team">;
};
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};

// A team is visible to and editable by its members. Teams are made by the
// server (seed), so create and delete are listed empty: denied.
export const Team: TeamFields = AppSchema.from({
  name: Schema.string(),
  members: Schema.many((): MemberFields => Member, "team"), // reverse relation: Member where team = this
})
  .roles({ member: ["members.user.actor", "=", "$actor"] })
  .rules({ read: ["member"], update: ["member"], create: [], delete: [] });

// One row per (team, user). Members see each other, and a member may remove a
// membership of their team (leaving is deleting your own row). Adding one is
// server-only, like teams: a create is judged on the row as it lands, and a new
// row naming you would make you its own teammate, so `create` is listed empty.
// `update` is empty too: repointing a row's team would grant the same way.
export const Member: MemberFields = AppSchema.from({
  team: Schema.ref((): TeamFields => Team),
  user: Schema.ref(User),
})
  .roles({ teammate: ["team.members.user.actor", "=", "$actor"] })
  .rules({ read: ["teammate"], create: [], update: [], delete: ["teammate"] });

export const Todo = AppSchema.from({
  text: Schema.string(), // required → `string`, no ?? "" anywhere
  completed: Schema.boolean(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(), // private todos have no team → `Ref | undefined`
  tags: Schema.string().multiple(), // → `string[]`, [] when absent
  // §4.7 — a structured value WITHOUT identity: one triple, replaced whole, so
  // x and y can never tear under concurrent edits. Members can never be refs.
  position: Schema.object({ x: Schema.number(), y: Schema.number() }).optional(),
})
  // Read: yours, or your team's. Write: yours. A create is judged on the row as
  // it lands, so it must name you as owner.
  .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
  .rules({
    read: ["owner", "teammate"],
    update: ["owner"],
    // A field-sized exception: team members may toggle `completed` on a team
    // todo. Text, owner and delete stay owner-only.
    fields: { completed: { write: ["owner", "teammate"] } },
  });

// an entity is just its fields — the KEY here is its name (and its id prefix)
export const app = AppSchema.build({ user: User, team: Team, member: Member, todo: Todo });
export const schema = app.schema;

// User ids, as stored in data (`todo.owner`, `member.user`).
export const DEMO_USER = "user_christian";
export const OTHER_USER = "user_ada";
// The callers: the `$actor` rows those users point at. The server and clients act as these.
export const DEMO_ACTOR = "$actor_christian";
export const OTHER_ACTOR = "$actor_ada";
export const DEMO_TEAM = "team_platform";

/** One membership row per (team, user), so adding the same member twice is one row. */
export const memberId = (team: string, user: string): string => `member_${team}__${user}`;
