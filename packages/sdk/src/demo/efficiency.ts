/**
 * Work the server should not do. Each test counts re-runs or executions for
 * one case, and fails on the code before the change that removed the work.
 *
 *   tsx src/demo/efficiency.ts
 */

import { pathToFileURL } from "node:url";
import { TripleClient, type Transport } from "../sdk/client/index.ts";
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

/**
 * A run that read more keys than `maxKeys` is widened on the server: it wakes
 * on whole attributes. The client still holds exactly what the run read, and
 * a second watch of it should paint from those rows instead of waiting.
 */
async function testWidenedCoverage(): Promise<void> {
  const AppSchema = Schema.configure();
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  // Twelve point reads: one (issue, title) key each, past maxKeys.
  const open = app.query(async (db) => {
    let titled = 0;
    for (let index = 0; index < 12; index++) {
      const row = await db.issues.get(`issue_${index}`).select({ title: true });
      if (row?.title) titled++;
    }
    return titled;
  });
  const server = new TripleServer({ app, queries: defineRegistry({ [open.hash]: open }), fnLimits: { maxKeys: 4 } });
  const seed = server.transaction();
  for (let index = 0; index < 12; index++) {
    seed.edit(Issue, `issue_${index}`).title = `Issue ${index}`;
    seed.edit(Issue, `issue_${index}`).status = "open";
  }
  server.commit(seed);

  let calls = 0;
  let release: () => void = () => {};
  const transport: Transport = {
    query: async (message) => server.query(message, "x"),
    transact: async (message) => server.transact(message, "x"),
    broadcast: async () => {},
    fn: async (message) => {
      calls++;
      // Hold every request after the first, so the second watch shows what it
      // painted before the server answered.
      if (calls > 1) await new Promise<void>((resolve) => (release = resolve));
      return server.functions.watch(message, "x");
    },
    fnUnwatch: async (message) => server.functions.unwatch(message, "x"),
    deltas: () => () => {},
  };
  const client = new TripleClient({ app, transport });
  const probe = await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: open.hash, args: {} }, "x");
  check("the run widens past maxKeys", (probe as { widened?: boolean }).widened === true);
  const first = client.watch(open);
  await first.ready;
  check("the first watch gets every row", first.data === 12);
  // Closed, but its rows stay for the grace period. A new watch has only the
  // covered keys to go on.
  first.close();
  const second = client.watch(open);
  // The server is held, so only a local paint can make this ready.
  await Promise.race([second.ready, new Promise((resolve) => setTimeout(resolve, 300))]);
  check("a second watch of a widened run paints from local rows", second.status === "local" && second.data === 12, `${second.status} ${String(second.data)}`);
  release();
  client.disconnect();
}

/**
 * `.where(…).select({ title: true })` loads the selected field and the one it
 * matched on, not every field of every row. Ten fields × 50 rows is 500
 * triples; the selection needs 100, so a 200-triple cap is enough. A field the
 * selection did not name still loads on first read (fnquery.ts re-run tests).
 */
async function testSelectedPrefetch(): Promise<void> {
  const AppSchema = Schema.configure();
  const fields = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`extra${index}`, Schema.string()]));
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string(), ...fields });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => db.issues.where({ status: "open" }).select({ title: true }));
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titles.hash]: titles }),
    fnLimits: { maxReads: 200 },
  });
  const seed = server.transaction();
  for (let index = 0; index < 50; index++) {
    const row = seed.edit(Issue, `issue_${index}`) as unknown as Record<string, string>;
    row.title = `Issue ${index}`;
    row.status = "open";
    for (let extra = 0; extra < 8; extra++) row[`extra${extra}`] = "x";
  }
  server.commit(seed);
  const run = (hash: string) => server.functions.run({ kind: "fn", schema: app.schema.hash, hash, args: {} }, "x");
  const selected = await run(titles.hash).catch((cause: Error) => cause);
  check("a selected find stays under the read cap", !(selected instanceof Error), selected instanceof Error ? selected.message : "");
  check("…and returns every row", Array.isArray((selected as { result?: unknown[] }).result) && (selected as { result: unknown[] }).result.length === 50);
}

/**
 * Query runs started together let the event loop in between them. A run never
 * waits on I/O, so 20 first runs started at once used to finish as one block:
 * with 200 clients connecting, the server stopped answering for 100 to 200 ms.
 */
async function testRunsYield(): Promise<void> {
  const AppSchema = Schema.configure();
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db, _ctx, args: { team: string }) => db.issues.where({ team: args.team }).select({ title: true }));
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titles.hash]: titles }),
    fnLimits: { maxReads: 1_000_000, maxMs: 60_000 },
  });
  const seed = server.transaction();
  for (let team = 0; team < 20; team++) {
    for (let index = 0; index < 2_000; index++) {
      const row = seed.edit(Issue, `issue_${team}_${index}`);
      row.title = `Issue ${index}`;
      row.team = `team_${team}`;
    }
  }
  server.commit(seed);
  let finished = 0;
  const runs = Array.from({ length: 20 }, (_, team) =>
    server.functions
      .watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: { team: `team_${team}` }, watch: true }, "x")
      .then(() => finished++),
  );
  const atFirstTurn = await new Promise<number>((resolve) => setImmediate(() => resolve(finished)));
  await Promise.all(runs);
  check("the event loop gets a turn while 20 runs are pending", atFirstTurn < 20, `${atFirstTurn} of 20 had finished`);
}

/**
 * A re-run for a screen already open goes ahead of first runs for new
 * watches. During a burst of connections, an existing watch's update used to
 * wait behind every newcomer's first load.
 */
async function testUpdatesFirst(): Promise<void> {
  const AppSchema = Schema.configure();
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db, _ctx, args: { team: string }) => db.issues.where({ team: args.team }).select({ title: true }));
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titles.hash]: titles }),
    fnLimits: { maxReads: 1_000_000, maxMs: 60_000 },
  });
  const seed = server.transaction();
  for (let team = 0; team < 20; team++) {
    for (let index = 0; index < 2_000; index++) {
      const row = seed.edit(Issue, `issue_${team}_${index}`);
      row.title = `Issue ${index}`;
      row.team = `team_${team}`;
    }
  }
  seed.edit(Issue, "issue_small").title = "Small";
  seed.edit(Issue, "issue_small").team = "small";
  server.commit(seed);
  const request = (team: string) => ({ kind: "fn" as const, schema: app.schema.hash, hash: titles.hash, args: { team }, watch: true });
  let finished = 0;
  let finishedAtUpdate = -1;
  const send = (message: { kind: string }) => {
    if (message.kind === "fn" && finishedAtUpdate < 0) finishedAtUpdate = finished;
  };
  server.subscribe("x", send as never);
  await server.functions.watch(request("small"), "x", send as never);
  const heavy = Array.from({ length: 20 }, (_, team) => server.functions.watch(request(`team_${team}`), "y").then(() => finished++));
  const write = server.transaction();
  write.edit(Issue, "issue_small").title = "Small, renamed";
  server.commit(write);
  await Promise.all(heavy);
  await server.functions.idle();
  check("an open watch's update goes ahead of 20 first runs", finishedAtUpdate >= 0 && finishedAtUpdate < 20, `${finishedAtUpdate} of 20 first runs had finished`);
}

export async function testEfficiency(): Promise<void> {
  console.log("efficiency");
  await testWriteOnlyRoles();
  await testUnusedAuthFields();
  await testWidenedCoverage();
  await testSelectedPrefetch();
  await testRunsYield();
  await testUpdatesFirst();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await testEfficiency();
  console.log("\nefficiency: all checks passed");
}
