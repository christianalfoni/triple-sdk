/** The shared issue tracker, imported by the WebSocket server and its clients. */

import { defineRegistry, query } from "../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema } from "../../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../../packages/sdk/src/sdk/shared/types.ts";

export const TEAMS = 20;
export const PER_TEAM = 25;

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
export const Member = Schema.from({
  team: Schema.ref(Team),
  user: Schema.ref(User),
});
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
}).query((db, me) => db.self.where({ team: db(Member).where({ user: me }).pick("team") }));
export const TeamModel = Team;
export const UserModel = User;

export const schema = Schema.build({ user: User, team: Team, member: Member, issue: Issue });

export const openCount = query(async (db, args: { team: Ref<typeof Team> }) => {
  const issues = await db.find(Issue, { team: args.team });
  return issues.filter((issue) => issue.status !== "done").length;
});

export const registry = defineRegistry({ [openCount.hash]: openCount });
