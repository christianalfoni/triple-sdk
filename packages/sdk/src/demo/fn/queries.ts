import { Query } from "../../sdk/shared/fnquery.ts";
import { app } from "./schema.ts";

/** Open issues for the signed-in caller. `$auth` comes from the connection, not the arguments. */
export const openForMe = app.query(async (db, { $auth }) => {
  const open = await db.issues.where({ owner: $auth?.id, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((issue) => ({ title: issue.title, status: issue.status }));
});
