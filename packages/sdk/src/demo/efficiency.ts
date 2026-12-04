/**
 * Work the server should not do. Each test counts re-runs or executions for
 * one case, and fails on the code before the change that removed the work.
 *
 *   tsx src/demo/efficiency.ts
 */

import { pathToFileURL } from "node:url";
import { TripleServer } from "../sdk/server/server.ts";
import { defineRegistry } from "../sdk/shared/fnquery.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import type { Ref } from "../sdk/shared/types.ts";

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

/**
 * Issues a teammate reads and only the owner edits, with an auth field
 * (`email`) no role uses.
 */
function teamApp() {
  const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean(), email: Schema.string().optional() } });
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
  const Issue = AppSchema.from({ title: Schema.string(), owner: Schema.ref(User), team: Schema.ref(Team) })
    .roles({ owner: "owner.auth", teammate: "team.members.user.auth" })
    .rules({ read: ["teammate"], update: ["owner"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const titles = app.query(async (db, _ctx, args: { team: Ref<typeof Team> }) =>
    db.issues.where({ team: args.team }).select({ title: true }),
  );
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  for (const name of ["ada", "bea", "cy"]) {
    seed.edit(app.$Auth, `$Auth_${name}`).isAdmin = false;
    seed.edit(app.$Auth, `$Auth_${name}`).email = `${name}@example.com`;
    seed.edit(User, `user_${name}`).name = name;
    seed.edit(User, `user_${name}`).auth = { _id: `$Auth_${name}` };
    seed.edit(Member, `member_${name}`).team = { _id: "team_1" };
    seed.edit(Member, `member_${name}`).user = { _id: `user_${name}` };
  }
  seed.edit(Team, "team_1").name = "Platform";
  const issue = seed.edit(Issue, "issue_1");
  issue.title = "Fix login";
  issue.owner = { _id: "user_ada" };
  issue.team = { _id: "team_1" };
  server.commit(seed);
  const watch = (actor: string) =>
    server.functions.watch(
      { kind: "fn", schema: app.schema.hash, hash: titles.hash, args: { team: { _id: "team_1" } }, watch: true },
      actor,
    );
  return { app, server, Issue, watch };
}

/**
 * The read rule names `teammate` only. Checking it must not evaluate the
 * `owner` role, which only `update` names: that put `issue/owner` in the read
 * set, so handing the issue to someone else re-ran a title list it cannot change.
 */
async function testWriteOnlyRoles(): Promise<void> {
  const { server, Issue, watch } = teamApp();
  await watch("$Auth_bea");
  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(Issue, "issue_1").owner = { _id: "user_cy" };
  server.commit(tx);
  await server.functions.idle();
  check("a write only an update rule reads does not re-run a read", server.functions.stats.runs === 0, String(server.functions.stats.runs));
}

/**
 * Callers share a run when their roles resolve the same. An auth field no role
 * reads (`email`) is not part of that, so two teammates with different emails
 * are one execution.
 */
async function testUnusedAuthFields(): Promise<void> {
  const { server, Issue, watch } = teamApp();
  await watch("$Auth_bea");
  await watch("$Auth_cy");
  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(Issue, "issue_1").title = "Fix login timeout";
  server.commit(tx);
  await server.functions.idle();
  check("an auth field no role reads does not split the run", server.functions.stats.runs === 1, `${server.functions.stats.runs} re-runs for one write`);
}

export async function testEfficiency(): Promise<void> {
  console.log("efficiency");
  await testWriteOnlyRoles();
  await testUnusedAuthFields();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await testEfficiency();
  console.log("\nefficiency: all checks passed");
}
