import { ANYONE_CAN, createBuilder, createSchema, definePermissions, defineQueries, defineQuery, string, table } from "@rocicorp/zero";

const issue = table("issue")
  .columns({
    id: string(),
    team: string(),
    title: string(),
    status: string(),
  })
  .primaryKey("id");

export const schema = createSchema({
  tables: [issue],
  enableLegacyQueries: true,
});

export const permissions = definePermissions(schema, () => ({
  issue: {
    row: { select: ANYONE_CAN },
  },
}));

const zql = createBuilder(schema);

export const queries = defineQueries({
  issues: {
    open: defineQuery(({ args }) => zql.issue.where("team", "=", args.team).where("status", "!=", "done")),
  },
});
