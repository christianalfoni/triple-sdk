import { query } from "../../sdk/shared/fnquery.ts";
import { not } from "../../sdk/shared/schema.ts";
import { schema } from "./schema.ts";

/** Open issues for the signed-in caller. `me` comes from the connection, not the arguments. */
export const openForMe = query<typeof schema>()(async (db, { me }) => {
  const open = await db.issues.where({ owner: me, status: not("done") });
  return open.map((issue) => ({ id: issue.id, title: issue.title }));
});
