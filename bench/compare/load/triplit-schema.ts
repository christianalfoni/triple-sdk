import { Schema } from "@triplit/client";

/**
 * The signed-in user's team is a claim on the token, taken from their
 * membership. The rule is an equality on `issues.team`. An exists-join
 * against `members` for every row never finished the list subscription on a
 * team that had already been written: three watches stayed empty for the
 * whole ready budget, with the connection open and no error.
 */
const sameTeam = ["team", "=", "$session.team"] as const;

export const triplitSchema = {
  issues: {
    schema: Schema.Schema({
      id: Schema.String(),
      team: Schema.String(),
      title: Schema.String(),
      status: Schema.String(),
    }),
    permissions: {
      authenticated: {
        read: { filter: [sameTeam] },
        update: { filter: [sameTeam] },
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
