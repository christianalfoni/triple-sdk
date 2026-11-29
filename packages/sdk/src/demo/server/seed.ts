import type { TripleServer } from "../../sdk/server/server.ts";
import { privateGroupId, WORKSPACE_GROUP } from "../../sdk/shared/groups.ts";
import { DEMO_TEAM, DEMO_USER, OTHER_USER, Team, Todo, User } from "../shared/schema.ts";

/**
 * Users, the team, and the team todo live in the workspace group — both members
 * load it. Each person's unshared todos live in their private group, so the
 * other member never receives them. Policy still filters inside a group.
 */
export function seed(server: TripleServer): void {
  server.ensureActor(DEMO_USER);
  server.ensureActor(OTHER_USER);

  const shared = server.transaction();
  shared.edit(User, DEMO_USER).name = "Christian";
  shared.edit(User, OTHER_USER).name = "Ada";
  shared.edit(Team, DEMO_TEAM).name = "Platform";
  shared.edit(Team, DEMO_TEAM).member.push({ id: DEMO_USER });
  shared.edit(Team, DEMO_TEAM).member.push({ id: OTHER_USER });
  shared.create(Todo, {
    text: "Decide on the traversal design",
    completed: false,
    owner: { id: OTHER_USER },
    team: { id: DEMO_TEAM },
  });
  server.commit(shared, "system", { group: WORKSPACE_GROUP });

  const christian = server.transaction();
  christian.create(Todo, {
    text: "Understand what a triple is",
    completed: true,
    owner: { id: DEMO_USER },
    tags: ["rdf", "basics"],
  });
  christian.create(Todo, {
    text: "Build the query engine",
    completed: false,
    owner: { id: DEMO_USER },
    tags: ["sdk"],
    position: { x: 120, y: 80 },
  });
  server.commit(christian, "system", { group: privateGroupId(DEMO_USER) });

  const ada = server.transaction();
  ada.create(Todo, {
    text: "Ada's private todo",
    completed: false,
    owner: { id: OTHER_USER },
  });
  server.commit(ada, "system", { group: privateGroupId(OTHER_USER) });
}
