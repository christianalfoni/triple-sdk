import { SqliteStorage } from "../packages/sdk/src/sdk/server/sqlite.ts";
import { createAppServer } from "./app/server.ts";
import { Issue, Member, Team, User, app } from "./app/schema.ts";
import { urgent } from "./app/queries.ts";
import { authId, issueId, memberId, teamId, userId } from "./model.ts";
const server = createAppServer(new SqliteStorage(":memory:"));
const tx = server.transaction();
for (const t of [0, 1, 2]) tx.edit(Team, teamId(t)).name = `T${t}`;
for (const u of [0, 1]) { tx.edit(app.$Auth, authId(u)).isAdmin = false; tx.edit(User, userId(u)).name = `U${u}`; tx.edit(User, userId(u)).auth = { _id: authId(u) } as never; }
tx.edit(Member, memberId(0, 0)).team = { _id: teamId(0) } as never; tx.edit(Member, memberId(0, 0)).user = { _id: userId(0) } as never;
for (let i = 0; i < 9; i++) { const r = tx.edit(Issue, issueId(i)); r.title = `I${i}`; r.status = "open"; r.priority = i < 6 ? 4 : 1; r.team = { _id: teamId(i % 3) } as never; r.owner = { _id: userId(i % 2) } as never; }
server.commit(tx);
const send = () => {};
server.subscribe(authId(0), send);
await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: urgent.hash, args: {}, watch: true } as never, authId(0), send);
const e = server.inspectState().executions[0]!;
console.log("result", JSON.stringify(e.result));
console.log("asked", e.asked.map((a) => `${a.question} → ${a.answer}`).join(" | "));
console.log("keys", e.keys.map((k) => k.replace(/\u0000/g, " ")).join("\n     "));
console.log("ranges", JSON.stringify(e.ranges));
process.exit(0);
