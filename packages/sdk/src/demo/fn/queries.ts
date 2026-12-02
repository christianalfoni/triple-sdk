import { query } from "../../sdk/shared/fnquery.ts";
import type { Ref } from "../../sdk/shared/types.ts";
import { Issue } from "./schema.ts";

/** The shape from the design note: filter in JavaScript, return a projection. */
export const openForMe = query(async (db, { me }: { me: Ref }) => {
  const issues = await db.find(Issue, { owner: me });
  return issues
    .filter((issue) => issue.status !== "done")
    .map((issue) => ({ id: issue.id, title: issue.title }));
});
