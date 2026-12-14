import { i } from "@instantdb/core";

/**
 * The issue tracker in InstantDB. Ids must be UUIDs, so every row also has a
 * unique `key` (`team_3`, `issue_3_17`) that the seed, the queries and the
 * writes look rows up by.
 *
 * Membership is a link between a team and the users on it, the same fact as
 * triple-sdk's and Convex's members rows. The read rule walks it: an issue is
 * visible to, and may be changed by, a user linked to its team.
 */
export const instantSchema = i.schema({
  entities: {
    $users: i.entity({
      email: i.string().unique().indexed(),
    }),
    teams: i.entity({
      key: i.string().unique().indexed(),
      name: i.string(),
    }),
    issues: i.entity({
      key: i.string().unique().indexed(),
      title: i.string(),
      status: i.string().indexed(),
    }),
  },
  links: {
    issueTeam: {
      forward: { on: "issues", has: "one", label: "team" },
      reverse: { on: "teams", has: "many", label: "issues" },
    },
    teamMembers: {
      forward: { on: "teams", has: "many", label: "members" },
      reverse: { on: "$users", has: "many", label: "teams" },
    },
  },
});

const member = "auth.id in data.ref('team.members.id')";

export const instantRules = {
  issues: { allow: { view: member, update: member, create: "false", delete: "false" } },
  teams: { allow: { view: "auth.id in data.ref('members.id')", create: "false", update: "false", delete: "false" } },
};
