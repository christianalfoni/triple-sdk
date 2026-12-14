/**
 * The lightweight client against a real server: its watches answer and
 * update, its writes land, and it lets go of what it closes.
 *
 *   npx tsx sim/light-check.ts   (from packages/sdk)
 */
import { listenTripleSockets } from "../packages/sdk/src/sdk/server/ws.ts";
import { MemoryStorage } from "../packages/sdk/src/sdk/shared/storage.ts";
import { createAppServer } from "./app/server.ts";
import { startLightClient } from "./app/light.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import { teamIssues } from "./app/queries.ts";

const server = createAppServer(new MemoryStorage());
const tx = server.transaction();
tx.edit(Team, "team_0").name = "Team 0";
for (const user of [0, 1]) {
  tx.edit(app.$actor, `$actor_u${user}`).isAdmin = false;
  tx.edit(User, `user_${user}`).name = `User ${user}`;
  tx.edit(User, `user_${user}`).actor = { _id: `$actor_u${user}` } as never;
  const member = tx.edit(Member, `member_${user}_0`);
  member.team = { _id: "team_0" } as never;
  member.user = { _id: `user_${user}` } as never;
}
for (let issue = 0; issue < 5; issue++) {
  const row = tx.edit(Issue, `issue_${issue}`);
  row.title = `Issue ${issue}`;
  row.status = "open";
  row.priority = issue % 4;
  row.team = { _id: "team_0" } as never;
  row.owner = { _id: "user_0" } as never;
}
server.commit(tx);
const port = 41_000 + Math.floor(Math.random() * 5000);
const listener = await listenTripleSockets(server, port);
const url = `ws://127.0.0.1:${port}/api/ws`;
const until = async (done: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 20));
  return done();
};
let failed = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${label}${ok ? "" : ` ${detail}`}`);
  if (!ok) failed++;
};
const a = startLightClient({ url, actorId: "$actor_u0" });
const b = startLightClient({ url, actorId: "$actor_u1" });
a.openBoard("team_0");
b.openBoard("team_0");
b.openMine();
check("a board answers", await until(() => a.board().length === 5), JSON.stringify(a.board()));
await a.rename("issue_2", "Renamed");
check("a write lands", server.storage.match(["issue_2", "issue/title", undefined])[0]?.[2] === "Renamed");
check("another person's board takes the patch", await until(() => b.board().some((row) => row.title === "Renamed")), JSON.stringify(b.board()));
const actors = () => server.functions.inspectState().executions.filter((exec) => exec.hash === teamIssues.hash).flatMap((exec) => Object.keys(exec.actors));
check("both on the board's run", actors().length === 2, JSON.stringify(actors()));
a.goOffline();
check("offline lets go on the server", await until(() => !actors().includes("$actor_u0")), JSON.stringify(actors()));
const write = b.rename("issue_3", "While away");
await write;
a.goOnline();
check("back online, the board catches up", await until(() => a.board().some((row) => row.title === "While away")), JSON.stringify(a.board()));
a.openBoard("team_0");
check("reopening the same board keeps one watch", await until(() => actors().filter((actorId) => actorId === "$actor_u0").length === 1), JSON.stringify(server.functions.inspectState().executions.map((exec) => exec.actors)));
b.goOffline();
a.goOffline();
await listener.close();
console.log(failed === 0 ? "light client: all checks passed" : `light client: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
