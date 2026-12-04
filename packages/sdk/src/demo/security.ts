/**
 * Access-control regressions. Each test names the hole it closes, and fails
 * on the code before the fix.
 *
 *   tsx src/demo/security.ts
 */

import { pathToFileURL } from "node:url";
import * as Y from "yjs";
import { TripleServer } from "../sdk/server/server.ts";
import { fieldsWriteAllowed } from "../sdk/shared/access.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import { withDelta } from "../sdk/shared/store.ts";

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

/** Issues readable and writable by members of the issue's team. */
function teamApp() {
  const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), auth: Schema.ref("$Auth") });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  const Team: TeamFields = AppSchema.from({
    name: Schema.string(),
    members: Schema.many((): MemberFields => Member, "team"),
  });
  const Member: MemberFields = AppSchema.from({
    team: Schema.ref((): TeamFields => Team),
    user: Schema.ref(User),
  });
  const Issue = AppSchema.from({ title: Schema.string(), body: Schema.collabText(), team: Schema.ref(Team) })
    .roles({ teammate: "team.members.user.auth" })
    .rules({ read: ["teammate"], update: ["teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  return { app, User, Team, Member, Issue };
}

function yUpdate(text: string): string {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

/**
 * A membership role's team set was cached per store object. The server's
 * storage is one long-lived object, so a caller removed from a team kept the
 * role on every check that read storage directly (collaborative text).
 */
async function testRemovedTeammate(): Promise<void> {
  const { app, User, Team, Member, Issue } = teamApp();
  const server = new TripleServer({ app });
  const seed = server.transaction();
  seed.edit(app.$Auth, "$Auth_bea").isAdmin = false;
  seed.edit(User, "user_bea").name = "Bea";
  seed.edit(User, "user_bea").auth = { _id: "$Auth_bea" };
  seed.edit(Team, "team_1").name = "T";
  seed.edit(Member, "member_1").team = { _id: "team_1" };
  seed.edit(Member, "member_1").user = { _id: "user_bea" };
  seed.edit(Issue, "issue_1").title = "Fix login";
  seed.edit(Issue, "issue_1").team = { _id: "team_1" };
  server.commit(seed);

  const write = (text: string) =>
    server.collab(
      { kind: "collab", schema: app.schema.hash, subject: "issue_1", field: "body", update: yUpdate(text) },
      "$Auth_bea",
    );
  check("a teammate can write collaborative text", write("a").kind === "collabResult");

  const leave = server.transaction();
  leave.delete("member_1");
  server.commit(leave);
  const fresh = withDelta(server.storage, { added: [], removed: [] });
  check(
    "a removed teammate loses the role on the server's own storage",
    !fieldsWriteAllowed(server.storage, Issue, "$Auth_bea", "issue_1", ["body"]),
  );
  check("…and on a fresh view of it", !fieldsWriteAllowed(fresh, Issue, "$Auth_bea", "issue_1", ["body"]));
  const after = write("b");
  check("a removed teammate cannot write collaborative text", after.kind === "reject", after.kind);

  const rejoin = server.transaction();
  rejoin.edit(Member, "member_2").team = { _id: "team_1" };
  rejoin.edit(Member, "member_2").user = { _id: "user_bea" };
  server.commit(rejoin);
  check("rejoining restores the role", write("c").kind === "collabResult");
}

export async function testSecurity(): Promise<void> {
  console.log("security");
  await testRemovedTeammate();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await testSecurity();
  console.log("\nsecurity: all checks passed");
}
