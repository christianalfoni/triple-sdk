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
export const Issue = Schema.grants({ user: User, team: Team, member: Member, issue }).issue.query(({ issues, members }, me) =>
  issues.where({ team: members.where({ user: me }).pick("team") }),
);
export const TeamModel = Team;
export const UserModel = User;

export const schema = Schema.build({ user: User, team: Team, member: Member, issue: Issue });

export const openCount = query(schema, async ({ issues }, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await issues.where({ team: args.team, status: not("done") });
  return open.length;
});

export const registry = defineRegistry({ [openCount.hash]: openCount });
