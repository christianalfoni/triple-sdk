/** Issue tracker used by the sustained-load WebSocket server and its workers. */

import { defineMutations, mutation } from "../../../packages/sdk/src/sdk/shared/fnmutate.ts";
import { defineRegistry, query } from "../../../packages/sdk/src/sdk/shared/fnquery.ts";
import { Schema, not } from "../../../packages/sdk/src/sdk/shared/schema.ts";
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
const issueClaim = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  team: Schema.ref(Team),
});
const app = Schema.define({ user: User, team: Team, member: Member, issue });
const claimApp = Schema.define({ user: User, team: Team, member: Member, issue: issueClaim });
export const Issue = app.issue.query((db, me) =>
  db.issues.where({ team: db.members.where({ user: me }).pick("team") }),
);
/** Session claim: the connection's actor is the team, with no membership read. */
export const IssueClaim = claimApp.issue.query((db, me) => db.issues.where({ team: me }));
export const TeamModel = Team;
export const UserModel = User;
export const schema = app.schema;
export const claimSchema = claimApp.schema;

export const openCount = query<typeof schema>()(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: not("done") });
  return open.length;
});

export const openList = query<typeof schema>()(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: not("done") });
  return open.map((row) => ({ id: row.id, title: row.title, status: row.status }));
});

export const issueDetail = query<typeof schema>()(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row.id, title: row.title, status: row.status };
});

export const registry = defineRegistry({
  [openCount.hash]: openCount,
  [openList.hash]: openList,
  [issueDetail.hash]: issueDetail,
});

export const claimCount = query<typeof claimSchema>()(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: not("done") });
  return open.length;
});

export const claimList = query<typeof claimSchema>()(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: not("done") });
  return open.map((row) => ({ id: row.id, title: row.title, status: row.status }));
});

export const claimDetail = query<typeof claimSchema>()(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  if (!row) return null;
  return { id: row.id, title: row.title, status: row.status };
});

export const claimRegistry = defineRegistry({
  [claimCount.hash]: claimCount,
  [claimList.hash]: claimList,
  [claimDetail.hash]: claimDetail,
});

export const setIssue = mutation(
  async (db, args: { key: string; title: string; counterKey: string; counterStatus: string }) => {
    await db.set(args.key, { status: "open", title: args.title });
    await db.set(args.counterKey, { status: args.counterStatus });
  },
);

export const mutations = defineMutations({ [setIssue.hash]: setIssue });

export function teamOf(index: number): number {
  return index % TEAMS;
}

export function workerOf(index: number): number {
  return teamOf(index) % WORKERS;
}
