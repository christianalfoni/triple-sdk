/** The shared issue tracker, imported by the WebSocket server and its clients. */

import { Query, defineRegistry } from "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema } from "../../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../../packages/sdk/src/sdk/shared/types.ts";

export const TEAMS = 20;
export const PER_TEAM = 25;

const User = Schema.from({ name: Schema.string() }).roles({ self: "$me" });
const Team = Schema.from({
  name: Schema.string(),
  members: Schema.many(() => Member, "team"),
});
export const Member = Schema.from({
  team: Schema.ref(Team),
  user: Schema.ref(User),
});
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
})
  .roles({ member: "team.members.user" })
  .rules({ read: "member", write: "member" });
const app = Schema.define({ user: User, team: Team, member: Member, issue: Issue });
export const TeamModel = Team;
export const UserModel = User;

export const schema = app.schema;

export const openCount = Query.from(schema)(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});

export const registry = defineRegistry({ [openCount.hash]: openCount });
