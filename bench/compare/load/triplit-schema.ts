import { Schema } from "@triplit/client";

/**
 * Issues are visible when a `members` row ties the issue's team to the
 * token's `sub`. The server applies this filter. The client query's team
 * clause is on top of it.
 */
const memberOfTeam = {
  exists: {
    _extends: "members",
    where: [["user", "=", "$session.sub"]],
  },
};

export const triplitSchema = {
  issues: {
    schema: Schema.Schema({
      id: Schema.String(),
      team: Schema.String(),
      title: Schema.String(),
      status: Schema.String(),
    }),
    relationships: {
      members: Schema.RelationMany("members", {
        where: [["team", "=", "$1.team"]],
      }),
    },
    permissions: {
      authenticated: {
        read: { filter: [memberOfTeam] },
        update: { filter: [memberOfTeam] },
      },
    },
  },
  members: {
    schema: Schema.Schema({
      id: Schema.String(),
      team: Schema.String(),
      user: Schema.String(),
    }),
    permissions: {
      authenticated: {
        read: { filter: [["user", "=", "$session.sub"]] },
      },
    },
  },
};
