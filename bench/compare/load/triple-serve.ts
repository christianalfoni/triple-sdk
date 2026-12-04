/**
 * Sustained-load server. SQLite WAL, synchronous=FULL, WebSocket on PORT.
 *   tsx triple-serve.ts
 */
import { mkdirSync } from "node:fs";
import { TripleServer } from "../../../packages/sdk/src/sdk/server/server.ts";
import { SqliteStorage } from "../../../packages/sdk/src/sdk/server/sqlite.ts";
import { listenTripleSockets } from "../../../packages/sdk/src/sdk/server/ws.ts";
import {
  Auth,
  Issue,
  IssueClaim,
  Member,
  PER_TEAM,
  SUBSCRIBERS,
  TEAMS,
  TeamModel,
  UserModel,
  claimRegistry,
  claimSchema,
  mutations,
  registry,
  schema,
} from "./model.ts";

process.env.WRITE_TRACE = "1";
const port = Number(process.env.PORT ?? 8788);
const file = process.env.TRIPLE_DB ?? "/tmp/triple-bench.db";
mkdirSync(file.slice(0, file.lastIndexOf("/")) || ".", { recursive: true });

const claim = process.env.GRANT === "claim";
const storage = new SqliteStorage(file);
const server = new TripleServer({
  schema: claim ? claimSchema : schema,
  queries: claim ? claimRegistry : registry,
  mutations,
  storage,
});
const tx = server.transaction();
for (let team = 0; team < TEAMS; team++) {
  tx.edit(TeamModel, `team_${team}`).name = `Team ${team}`;
  for (let index = 0; index < PER_TEAM; index++) {
    const issue = tx.edit(claim ? IssueClaim : Issue, `issue_${team}_${index}`);
    issue.title = `Issue ${team}.${index}`;
    issue.status = "open";
    issue.team = { _id: `team_${team}` };
  }
}
for (let index = 0; index < SUBSCRIBERS; index++) {
  const team = index % TEAMS;
  const user = `user_${index}`;
  tx.edit(Auth, `$Auth_${index}`).isAdmin = false;
  tx.edit(UserModel, user).name = user;
  tx.edit(UserModel, user).auth = { _id: `$Auth_${index}` };
  const member = tx.edit(Member, `member_${index}`);
  member.team = { _id: `team_${team}` };
  member.user = { _id: user };
}
if (claim) {
  for (let team = 0; team < TEAMS; team++) {
    tx.edit(Auth, `$Auth_team_${team}`).teamId = `team_${team}`;
  }
}
server.commit(tx);
await listenTripleSockets(server, port);
process.stdout.write(`ready ${port} sqlite=${file} synchronous=FULL wal=on maxMs=100 issues=${TEAMS * PER_TEAM}\n`);
