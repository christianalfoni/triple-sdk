/**
 * The product's queries and mutations. The build stamps each with the hash of
 * its syntax tree: the client bundle carries the hashes, and the generated
 * registry (registry.ts) gives the server the functions under them.
 */

import type { Ref } from "../../packages/sdk/src/sdk/shared/types.ts";
import { Team, User, app } from "./schema.ts";

/** A team's 50 most urgent open issues: the board, a page as a real list shows. Shared by the team. */
export const teamIssues = app.query(async (db, _ctx, { team }: { team: Ref<typeof Team> }) =>
  db.issues
    .where({ team, status: "open" })
    .orderBy("priority", "desc")
    .limit(50)
    .select({ title: true, priority: true, owner: { name: true } }),
);

/** How many open issues a team has: the badge. */
export const teamCount = app.query(async (db, _ctx, { team }: { team: Ref<typeof Team> }) =>
  (await db.issues.where({ team, status: "open" })).length,
);

/** The caller's own issues, with their notes: one per person. */
export const myIssues = app.query(async (db, { actor }) =>
  db.issues.where({ owner: { actor } }).select({ title: true, status: true, notes: true }),
);

/** One issue, with notes when it is yours. */
export const issueDetail = app.query(async (db, _ctx, { id }: { id: string }) => {
  const issue = await db.issues.get(id);
  return issue ? { title: issue.title, status: issue.status, priority: issue.priority, notes: issue.notes ?? null } : null;
});

/** Urgent open issues across every team the caller may see. */
export const urgent = app.query(async (db) =>
  db.issues.where({ priority: 4, status: "open" }).select({ title: true, team: { name: true } }),
);

export const renameIssue = app.mutation(async (db, _ctx, { id, title }: { id: string; title: string }) => {
  await db.issues.update(id, { title });
});

export const setStatus = app.mutation(async (db, _ctx, { id, status }: { id: string; status: "open" | "blocked" | "done" }) => {
  await db.issues.update(id, { status });
});

export const reassign = app.mutation(async (db, _ctx, { id, owner }: { id: string; owner: Ref<typeof User> }) => {
  await db.issues.update(id, { owner });
});

export const createIssue = app.mutation(
  async (db, _ctx, { team, owner, title, priority }: { team: Ref<typeof Team>; owner: Ref<typeof User>; title: string; priority: number }) => {
    await db.issues.create({ title, status: "open", priority, team, owner });
  },
);
