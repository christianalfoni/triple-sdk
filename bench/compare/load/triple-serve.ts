/**
 * The triple-sdk server for the comparison, run in its own container like
 * Convex and Triplit (`docker-compose.yml`, service `triple`). SQLite with WAL:
 * a write is acked and shown only after its WAL is fsynced. WebSocket on PORT.
 * The seed is committed before the port opens, so an open port means ready.
 */
import { mkdirSync } from "node:fs";
import { TripleServer } from "../../../packages/sdk/src/sdk/server/server.ts";
import { SqliteStorage } from "../../../packages/sdk/src/sdk/server/sqlite.ts";
import { listenTripleSockets } from "../../../packages/sdk/src/sdk/server/ws.ts";
import { Actor, Issue, Member, PER_TEAM, SUBSCRIBERS, TEAMS, TeamModel, UserModel, app, mutations, registry } from "./model.ts";

const port = Number(process.env.PORT ?? 8788);
const file = process.env.TRIPLE_DB ?? "/tmp/triple-bench.db";
mkdirSync(file.slice(0, file.lastIndexOf("/")) || ".", { recursive: true });

const server = new TripleServer({ app, queries: registry, mutations, storage: new SqliteStorage(file) });
const tx = server.transaction();
for (let team = 0; team < TEAMS; team++) {
  tx.edit(TeamModel, `team_${team}`).name = `Team ${team}`;
  for (let index = 0; index < PER_TEAM; index++) {
    const issue = tx.edit(Issue, `issue_${team}_${index}`);
    issue.title = `Issue ${team}.${index}`;
    issue.status = "open";
    issue.team = { _id: `team_${team}` };
  }
}
for (let index = 0; index < SUBSCRIBERS; index++) {
  const user = `user_${index}`;
  tx.edit(Actor, `$actor_${index}`).isAdmin = false;
  tx.edit(UserModel, user).name = user;
  tx.edit(UserModel, user).actor = { _id: `$actor_${index}` };
  const member = tx.edit(Member, `member_${index}`);
  member.team = { _id: `team_${index % TEAMS}` };
  member.user = { _id: user };
}
server.commit(tx);
await listenTripleSockets(server, port);
process.stdout.write(`ready ${port} sqlite=${file} issues=${TEAMS * PER_TEAM}\n`);
