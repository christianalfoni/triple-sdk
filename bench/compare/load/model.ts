/** Issue tracker used by the sustained-load WebSocket server and its workers. */

import { defineMutations } from "../../../packages/sdk/src/sdk/shared/fnmutate.ts";
import { Query, defineRegistry } from "../../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../../../packages/sdk/src/sdk/shared/schema.ts";
import type { Ref } from "../../../packages/sdk/src/sdk/shared/types.ts";

export const TEAMS = 20;
export const PER_TEAM = 500;
export const SUBSCRIBERS = 200;
export const WORKERS = 4;
export const WRITER_TEAMS = [0, 1, 2, 3];
export const WARMUP_MS = 4_000;
export const DURATION_MS = 12_000;
export const WRITE_EVERY_MS = 500;
export const RUNS = 3;

const actor = Schema.configure({ actor: { isAdmin: Schema.boolean(), teamId: Schema.string().optional() } });
const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
// Team and Member refer to each other, so each side is typed explicitly.
type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
type MemberFields = {
  team: FieldBuilder<"ref", false, false, TeamFields>;
  user: FieldBuilder<"ref", false, false, typeof User>;
};
const Team: TeamFields = actor.from({
  name: Schema.string(),
  members: Schema.many((): MemberFields => Member, "team"),
});
export const Member: MemberFields = actor.from({
  team: Schema.ref((): TeamFields => Team),
  user: Schema.ref(User),
});
export const Issue = actor.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
})
  .roles({ member: ["team.members.user.actor", "=", "$actor"] })
  .rules({ read: ["member"], update: ["member"] });
/**
 * The claim model is Triplit's rule, `team = $session.team`: the team comes
 * from the sign-in (`$actor.teamId`), with no membership rows read.
 */
export const IssueClaim = actor.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
})
  .roles({ onTeam: ["$actor.teamId", "=", "team"] })
  .rules({ read: ["onTeam"], update: ["onTeam"] });
export const app = actor.build({ user: User, team: Team, member: Member, issue: Issue });
export const claimApp = actor.build({ user: User, team: Team, member: Member, issue: IssueClaim });
export const Actor = app.$actor;
export const TeamModel = Team;
export const UserModel = User;
export const schema = app.schema;
export const claimSchema = claimApp.schema;

export const openCount = app.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});

export const openList = app.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});

export const issueDetail = app.query(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row._id, title: row.title, status: row.status };
});

export const registry = defineRegistry({
  [openCount.hash]: openCount,
  [openList.hash]: openList,
  [issueDetail.hash]: issueDetail,
});

export const claimCount = claimApp.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});

export const claimList = claimApp.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});

export const claimDetail = claimApp.query(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row._id, title: row.title, status: row.status };
});

export const claimRegistry = defineRegistry({
  [claimCount.hash]: claimCount,
  [claimList.hash]: claimList,
  [claimDetail.hash]: claimDetail,
});

export const setIssue = app.mutation(
  async (db, _ctx, args: { key: string; title: string; counterKey: string; counterStatus: string }) => {
    await db.issues.update(args.key, { status: "open", title: args.title });
    await db.issues.update(args.counterKey, { status: args.counterStatus });
  },
);

export const mutations = defineMutations({ [setIssue.hash]: setIssue });

export function teamOf(index: number): number {
  return index % TEAMS;
}

export function workerOf(index: number): number {
  return teamOf(index) % WORKERS;
}
