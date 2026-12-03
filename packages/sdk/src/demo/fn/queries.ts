import { Query } from "../../sdk/shared/fnquery.ts";
import { app } from "./schema.ts";

/** Open issues for the signed-in caller. `me` comes from the connection, not the arguments. */
export const openForMe = app.query(async (db, { me }) => {
  const open = await db.issues.where({ owner: me, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((issue) => ({ title: issue.title, status: issue.status }));
});
