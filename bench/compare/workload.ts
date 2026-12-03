/** The shared issue tracker, imported by the WebSocket server and its clients. */

import { defineRegistry, query } from "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema, not } from "../../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../../packages/sdk/src/sdk/shared/types.ts";

export const TEAMS = 20;
export const PER_TEAM = 25;

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
export const Member = Schema.from({
  team: Schema.ref(Team),
  user: Schema.ref(User),
});
const issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
});
const app = Schema.define({ user: User, team: Team, member: Member, issue });
export const Issue = app.issue.query((db, me) => db.issues.where({ team: db.members.where({ user: me }).pick("team") }));
export const TeamModel = Team;
export const UserModel = User;

export const schema = app.schema;

export const openCount = query<typeof schema>()(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: not("done") });
  return open.length;
});

export const registry = defineRegistry({ [openCount.hash]: openCount });
