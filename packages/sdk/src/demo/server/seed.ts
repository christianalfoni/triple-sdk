import type { TripleServer } from "../../sdk/server/server.ts";
import { DEMO_ACTOR, DEMO_TEAM, DEMO_USER, memberId, OTHER_ACTOR, OTHER_USER, Member, Team, Todo, User, app } from "../shared/schema.ts";

export function seed(server: TripleServer): void {
  const tx = server.transaction();

  // The callers. In production the server writes these from a verified token
  // with `server.actor.upsert`; the seed writes them in the same transaction.
  tx.edit(app.$actor, DEMO_ACTOR).email = "christian@demo.test";
  tx.edit(app.$actor, OTHER_ACTOR).email = "ada@demo.test";

  tx.edit(User, DEMO_USER).name = "Christian";
  tx.edit(User, DEMO_USER).actor = { _id: DEMO_ACTOR };
  tx.edit(User, OTHER_USER).name = "Ada";
  tx.edit(User, OTHER_USER).actor = { _id: OTHER_ACTOR };

  tx.edit(Team, DEMO_TEAM).name = "Platform";
  tx.edit(Member, memberId(DEMO_TEAM, DEMO_USER)).team = { _id: DEMO_TEAM };
  tx.edit(Member, memberId(DEMO_TEAM, DEMO_USER)).user = { _id: DEMO_USER };
  tx.edit(Member, memberId(DEMO_TEAM, OTHER_USER)).team = { _id: DEMO_TEAM };
  tx.edit(Member, memberId(DEMO_TEAM, OTHER_USER)).user = { _id: OTHER_USER };

  tx.create(Todo, {
    text: "Understand what a triple is",
    completed: true,
    owner: { _id: DEMO_USER },
    tags: ["rdf", "basics"],
  });

  tx.create(Todo, {
    text: "Build the query engine",
    completed: false,
    owner: { _id: DEMO_USER },
    tags: ["sdk"],
    position: { x: 120, y: 80 },
  });

  tx.create(Todo, {
    text: "Decide on the traversal design",
    completed: false,
    owner: { _id: OTHER_USER },
    team: { _id: DEMO_TEAM },
  });

  tx.create(Todo, {
    text: "Ada's private todo",
    completed: false,
    owner: { _id: OTHER_USER },
  });

  server.commit(tx);
}
