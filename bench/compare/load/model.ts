/** Issue tracker used by the sustained-load WebSocket server and its workers. */

import { Mutation, defineMutations } from "../../../packages/sdk/src/sdk/shared/fnmutate.ts";
import { Query, defineRegistry } from "../../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema } from "../../../packages/sdk/src/sdk/shared/schema.ts";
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
/** Session claim: the connection's actor is the team id. No membership read. */
export const IssueClaim = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
}).rules({
  read: [{ role: "everyone", when: { team: "$me" } }],
  write: [{ role: "everyone", when: { team: "$me" } }],
});
const app = Schema.define({ user: User, team: Team, member: Member, issue: Issue });
const claimApp = Schema.define({ user: User, team: Team, member: Member, issue: IssueClaim });
export const TeamModel = Team;
export const UserModel = User;
export const schema = app.schema;
export const claimSchema = claimApp.schema;

export const openCount = Query.from(schema)(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});

export const openList = Query.from(schema)(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});

export const issueDetail = Query.from(schema)(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row.id, title: row.title, status: row.status };
});

export const registry = defineRegistry({
  [openCount.hash]: openCount,
  [openList.hash]: openList,
  [issueDetail.hash]: issueDetail,
});

export const claimCount = Query.from(claimSchema)(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});

export const claimList = Query.from(claimSchema)(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});

export const claimDetail = Query.from(claimSchema)(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row.id, title: row.title, status: row.status };
});

export const claimRegistry = defineRegistry({
  [claimCount.hash]: claimCount,
  [claimList.hash]: claimList,
  [claimDetail.hash]: claimDetail,
});

export const setIssue = Mutation.from(schema)(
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
