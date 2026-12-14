/**
 * Function queries (§6.11): registered functions, triple-native read sets,
 * access filtering, isomorphic re-runs, and the extract step.
 *
 *   pnpm --filter triple-sdk fn
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TripleClient, indexedDbPersistence, memoryPersistence, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import {
  FnQueryError,
  coveredKeys,
  defineRegistry,
  overlapsReadSet,
  Query,
  readSetFromCovered,
  applyResultPatch,
  resultSplices,
  wireHash,
  type SealedReadSet,
} from "../sdk/shared/fnquery.ts";
import { SchemaMismatchError, type FnResultMessage } from "../sdk/shared/protocol.ts";
import { hashQueryAst } from "../sdk/fn/extract.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { Schema, modelRules, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import { tripleKey } from "../sdk/shared/value.ts";
import type { Ref } from "../sdk/shared/types.ts";
import { renderRegistry, transformQueryModule } from "../sdk/fn/extract.ts";
import { seed as demoSeed } from "./server/seed.ts";
import { DEMO_ACTOR, app as demoApp } from "./shared/schema.ts";
import { Issue, User, app, schema } from "./fn/schema.ts";
import { openForMe } from "./fn/queries.ts";
import { testMutations } from "./fnmutate.ts";
import { testCollab } from "./collab.ts";
import { testSecurity } from "./security.ts";
import { testEfficiency } from "./efficiency.ts";

const openCount = app.query(async (db, { actor }) => {
  const open = await db.issues.where({ owner: actor?._id, status: Query.not("done") });
  return open.length;
});

const openByStatus = app.query(async (db) => {
  const open = await db.issues.where({ status: "open" });
  return open.length;
});

const inWindow = app.query(async (db) => {
  const rows = await db.issues.where({ updatedAt: { gte: 10, lt: 20 } });
  return rows.map((issue) => issue._id).sort();
});

const statusOf = app.query(async (db, _ctx, args: { id: string }) => {
  const issue = await db.issues.get(args.id);
  return issue ? issue.status : null;
});

const ownerNames = app.query(async (db, { actor }) => {
  const open = await db.issues.where({ owner: actor?._id, status: Query.not("done") });
  const names: string[] = [];
  for (const issue of open) {
    const owner = await db.issues.follow(issue, "owner");
    if (owner) names.push(owner.name);
  }
  return names;
});

// The same shape as ./fn/schema.ts, with a caller: each user points at the
// `$actor` row it signs in as, and an issue is its owner's alone. Users have no
// `.rules()`, so they stay public. The wire predicates (issue/title, user/name)
// are the same as the open app's.
const Guarded = Schema.configure({ actor: { name: Schema.string() }, rawWrites: true });
const GuardedUser = Guarded.from({
  name: Schema.string(),
  actor: Schema.ref("$actor"),
});
const GuardedIssue = Guarded.from({
  title: Schema.string(),
  status: Schema.string(),
  note: Schema.string().optional(),
  owner: Schema.ref(GuardedUser),
  updatedAt: Schema.number(),
})
  .roles({ owner: ["owner.actor", "=", "$actor"] })
  .rules({ read: ["owner"], update: ["owner"] });
const guardedApp = Guarded.build({ user: GuardedUser, issue: GuardedIssue });

// The callers of the guarded app. Its user ids stay user_a / user_b in data.
const ACTOR_A = "$actor_a";
const ACTOR_B = "$actor_b";

const guardedOpenCount = guardedApp.query(async (db, { actor }) => {
  if (!actor) return 0;
  const open = await db.issues.where({ owner: { actor }, status: Query.not("done") });
  return open.length;
});

const guardedStatusOf = guardedApp.query(async (db, _ctx, args: { id: string }) => {
  const issue = await db.issues.get(args.id);
  return issue ? issue.status : null;
});

const guardedOpenForMe = guardedApp.query(async (db, { actor }) => {
  if (!actor) return [];
  const open = await db.issues.where({ owner: { actor }, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((issue) => ({ title: issue.title, status: issue.status }));
});

function guardedServer(): TripleServer {
  return new TripleServer({
    app: guardedApp,
    queries: defineRegistry({
      [guardedOpenCount.hash]: guardedOpenCount,
      [guardedStatusOf.hash]: guardedStatusOf,
      [guardedOpenForMe.hash]: guardedOpenForMe,
    }),
  });
}

/** The same rows as `seed`, plus the `$actor` rows the users point at. */
function seedGuarded(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(guardedApp.$actor, ACTOR_A).name = "a";
  tx.edit(guardedApp.$actor, ACTOR_B).name = "b";
  tx.edit(GuardedUser, "user_a").name = "Ada";
  tx.edit(GuardedUser, "user_a").actor = { _id: ACTOR_A };
  tx.edit(GuardedUser, "user_b").name = "Bea";
  tx.edit(GuardedUser, "user_b").actor = { _id: ACTOR_B };
  for (const [id, owner, title, status, updatedAt] of ISSUES) {
    const issue = tx.edit(GuardedIssue, id);
    issue.title = title;
    issue.status = status;
    issue.owner = { _id: owner };
    issue.updatedAt = updatedAt;
  }
  server.commit(tx);
}

function guardedReq(hash: string, args: Record<string, unknown>, watch = false) {
  return { ...req(hash, args, watch), schema: guardedApp.schema.hash };
}

function serverFor(options: {
  storage?: StorageAdapter;
  limits?: { maxReads?: number; maxMs?: number; maxKeys?: number };
  registry?: ReturnType<typeof defineRegistry>;
}): TripleServer {
  return new TripleServer({
    app,
    storage: options.storage,
    queries: options.registry ?? defineRegistry({
      [openForMe.hash]: openForMe,
      [openCount.hash]: openCount,
      [openByStatus.hash]: openByStatus,
      [inWindow.hash]: inWindow,
      [statusOf.hash]: statusOf,
      [ownerNames.hash]: ownerNames,
    }),
    ...(options.limits ? { fnLimits: options.limits } : {}),
  });
}

const ISSUES: readonly [string, string, string, string, number][] = [
  ["issue_a1", "user_a", "Ship it", "open", 5],
  ["issue_a2", "user_a", "Wait", "done", 15],
  ["issue_a3", "user_a", "Later", "open", 50],
  ["issue_b1", "user_b", "Bea's", "open", 12],
];

function seed(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "Ada";
  tx.edit(User, "user_b").name = "Bea";
  for (const [id, owner, title, status, updatedAt] of ISSUES) {
    const issue = tx.edit(Issue, id);
    issue.title = title;
    issue.status = status;
    issue.owner = { _id: owner };
    issue.updatedAt = updatedAt;
  }
  server.commit(tx);
}

async function settle(server: TripleServer): Promise<void> {
  await server.functions.idle();
}

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

async function main(): Promise<void> {
  console.log("\nfunction queries");
  await testReads();
  await testRanges();
  await testWiden();
  await testGroup();
  await testLimits();
  await testAccess();
  await testDemoRules();
  await testShare();
  await testClient();
  await testSqliteAgrees();
  await testExtract();
  await testHashAndSchema();
  await testAccessClass();
  await testFieldRules();
  await testActor();
  await testRowCondition();
  await testNestedWhere();
  await testCoverage();
  await testFirstPaint();
  await testLargeMembership();
  await testRolePaths();
  await testMutations();
  await testCollab();
  await testSecurity();
  await testEfficiency();
  console.log("\nfunction queries: all checks passed");
}

async function testReads(): Promise<void> {
  const server = serverFor({});
  seed(server);
  const count = await server.functions.run(req(openCount.hash, {}), "user_a");
  check("open count", count.result === 2, JSON.stringify(count.result));

  const projected = await server.functions.run(req(openForMe.hash, {}), "user_a");
  check(
    "projection drops done issues",
    JSON.stringify(projected.result) === JSON.stringify([
      { status: "open", title: "Ship it" },
      { status: "open", title: "Later" },
    ]),
    JSON.stringify(projected.result),
  );

  const watched = await server.functions.watch(req(openCount.hash, {}, true), "user_a");
  check("watch returns the same count", watched.result === 2);

  server.functions.resetStats();
  rename("issue_a1", "Ship it now", server);
  await settle(server);
  check("title write does not re-run a status read", server.functions.stats.runs === 0, String(server.functions.stats.runs));

  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(Issue, "issue_a1").note = "aside";
  server.commit(tx);
  await settle(server);
  check("unread note does not re-run", server.functions.stats.runs === 0);

  server.functions.resetStats();
  const flip = server.transaction();
  flip.edit(Issue, "issue_a1").status = "done";
  server.commit(flip);
  await settle(server);
  check("status write re-runs once", server.functions.stats.runs === 1, String(server.functions.stats.runs));
  check("status write delivers the new count", server.functions.stats.delivered === 1);

  server.functions.resetStats();
  const same = server.transaction();
  same.edit(Issue, "issue_a3").title = "Later";
  server.commit(same);
  await settle(server);
  check("old value == new value does not re-run", server.functions.stats.runs === 0);

  const noop = overlapsReadSet(emptyRead(["ea\u0000issue_a1\u0000issue/title"]), {
    removed: [["issue_a1", "issue/title", "Later"]],
    added: [["issue_a1", "issue/title", "Later"]],
  });
  check("equal replace overlaps nothing", noop === false);

  const names = await server.functions.run(req(ownerNames.hash, {}), "user_a");
  // issue_a1 was just closed, so only issue_a3 is still open.
  check(
    "follow loads the owner",
    JSON.stringify(names.result) === JSON.stringify(["Ada"]),
    JSON.stringify(names.result),
  );

  const missing = await server.functions.run(req(statusOf.hash, { id: "issue_missing" }), "user_a");
  check("missing get is null", missing.result === null);
  const watchedStatus = await server.functions.watch(req(statusOf.hash, { id: "issue_a3" }, true), "user_a");
  check("get reads one entity", watchedStatus.result === "open");
  server.functions.resetStats();
  rename("issue_a3", "Much later", server);
  await settle(server);
  check("title write does not wake a status get", server.functions.stats.runs === 0, String(server.functions.stats.runs));
}

async function testRanges(): Promise<void> {
  const server = serverFor({});
  seed(server);
  const window = await server.functions.watch(req(inWindow.hash, {}, true), "user_a");
  check(
    "range is the sorted window",
    JSON.stringify(window.result) === JSON.stringify(["issue_a2", "issue_b1"]),
    JSON.stringify(window.result),
  );

  server.functions.resetStats();
  rename("issue_a2", "Still waiting", server);
  await settle(server);
  check("title write does not wake a range read", server.functions.stats.runs === 0);

  server.functions.resetStats();
  const outside = server.transaction();
  outside.edit(Issue, "issue_a3").updatedAt = 60;
  server.commit(outside);
  await settle(server);
  check("value staying outside the range does not re-run", server.functions.stats.runs === 0);

  server.functions.resetStats();
  const enter = server.transaction();
  enter.edit(Issue, "issue_a3").updatedAt = 12;
  server.commit(enter);
  await settle(server);
  check("value entering the range re-runs", server.functions.stats.runs === 1);
  check("window gained the row", server.functions.stats.delivered === 1);
}

async function testWiden(): Promise<void> {
  const server = serverFor({ limits: { maxKeys: 3 } });
  seed(server);
  const watched = await server.functions.watch(req(openCount.hash, {}, true), "user_a");
  check(
    "equality find stays on the owner, not a widened attribute",
    watched.widened !== true,
    JSON.stringify(watched.covered),
  );

  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(Issue, "issue_b1").status = "done";
  server.commit(tx);
  await settle(server);
  check("another owner's status write stays quiet", server.functions.stats.runs === 0);

  server.functions.resetStats();
  const own = server.transaction();
  own.edit(Issue, "issue_a1").status = "done";
  server.commit(own);
  await settle(server);
  check("own status write re-runs once", server.functions.stats.runs === 1);

  server.functions.resetStats();
  const note = server.transaction();
  note.edit(Issue, "issue_a1").note = "nope";
  server.commit(note);
  await settle(server);
  check("widening stays on the attributes that were read", server.functions.stats.runs === 0);
}

async function testGroup(): Promise<void> {
  const server = serverFor({});
  seed(server);
  await server.functions.watch(req(openCount.hash, {}, true), "user_a");
  server.functions.resetStats();
  const status = (id: string, value: string) => {
    const tx = server.transaction();
    tx.edit(Issue, id).status = value;
    return tx.build().operations;
  };
  const first = server.transactJoined(
    { kind: "transact", schema: server.schemaHash, mutationId: "g1", operations: status("issue_a1", "done") },
    "user_a",
  );
  const second = server.transactJoined(
    { kind: "transact", schema: server.schemaHash, mutationId: "g2", operations: status("issue_a3", "done") },
    "user_a",
  );
  const [closedA, closedB] = await Promise.all([first, second]);
  await settle(server);
  check("grouped commits both ack", closedA.kind === "ack" && closedB.kind === "ack");
  if (closedA.kind === "ack" && closedB.kind === "ack") {
    check("grouped commits keep order", closedA.version < closedB.version);
  }
  check("a batch re-runs the shared count once", server.functions.stats.runs === 1, String(server.functions.stats.runs));
  const after = await server.functions.run(req(openCount.hash, {}), "user_a");
  check("both closes are visible", after.result === 0, String(after.result));

  const version = server.storage.version;
  const again = await server.transactJoined(
    { kind: "transact", schema: server.schemaHash, mutationId: "g1b", operations: status("issue_a1", "done") },
    "user_a",
  );
  check("a repeated close does not move the log", again.kind === "ack" && server.storage.version === version);

  const one = server.transaction();
  one.edit(Issue, "issue_a1").title = "one";
  const two = server.transaction();
  two.edit(Issue, "issue_a1").title = "two";
  const [renamed, renamedAgain] = await Promise.all([
    server.transactJoined(
      { kind: "transact", schema: server.schemaHash, mutationId: "t1", operations: one.build().operations },
      "user_a",
    ),
    server.transactJoined(
      { kind: "transact", schema: server.schemaHash, mutationId: "t2", operations: two.build().operations },
      "user_a",
    ),
  ]);
  check("later title in the batch wins", server.storage.match(["issue_a1", "issue/title", "two"]).length === 1);
  if (renamed.kind === "ack" && renamedAgain.kind === "ack") {
    check("title commits stay ordered", renamed.version < renamedAgain.version);
  }
}

async function testLimits(): Promise<void> {
  const tight = serverFor({ limits: { maxReads: 1 } });
  seed(tight);
  const reads = await catches(tight.functions.run(req(openCount.hash, {}), "user_a"));
  check("read cap names the limit", reads instanceof FnQueryError && reads.code === "read_limit", detail(reads));

  const clock = serverFor({ limits: { maxMs: 0 } });
  seed(clock);
  const time = await catches(clock.functions.run(req(openCount.hash, {}), "user_a"));
  check("time cap names the limit", time instanceof FnQueryError && time.code === "time_limit", detail(time));

  const server = serverFor({});
  seed(server);
  const unknown = await catches(
    server.functions.run(req("not-a-registered-hash", {}), "user_a"),
  );
  check(
    "unknown hash is refused",
    unknown instanceof FnQueryError && unknown.code === "unknown_query" && unknown.message.includes("registered"),
    detail(unknown),
  );

  const injected = await server.functions.run(
    { ...req(openCount.hash, {}), source: "process.exit(1)" } as never,
    "user_a",
  );
  check("a client-sent source string is ignored", injected.result === 2);
}

async function testAccess(): Promise<void> {
  const server = guardedServer();
  seedGuarded(server);
  const own = await server.functions.run(guardedReq(guardedOpenCount.hash, {}), ACTOR_A);
  check("owner sees open issues", own.result === 2);
  const other = await server.functions.run(guardedReq(guardedOpenCount.hash, {}), ACTOR_B);
  check("the other caller sees only their own", other.result === 1, JSON.stringify(other.result));

  const hidden = await server.functions.run(guardedReq(guardedStatusOf.hash, { id: "issue_a1" }), ACTOR_B);
  check("get past the read rule is null", hidden.result === null);

  server.functions.resetStats();
  const watched = await server.functions.watch(guardedReq(guardedOpenCount.hash, {}, true), ACTOR_A);
  check("rules do not record unread attributes", watched.result === 2);
  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(GuardedIssue, "issue_a1").title = "Still shipping";
  server.commit(tx);
  await settle(server);
  check("title write stays quiet under rules", server.functions.stats.runs === 0, String(server.functions.stats.runs));
}

async function testDemoRules(): Promise<void> {
  const texts = demoApp.query(async (db) => {
    const rows = await db.todos.where({});
    return rows.map((todo) => todo.text).sort();
  });
  const server = new TripleServer({
    app: demoApp,
    queries: defineRegistry({ [texts.hash]: texts }),
  });
  demoSeed(server);
  const result = await server.functions.run(
    { kind: "fn", schema: server.schemaHash, hash: texts.hash, args: {} },
    DEMO_ACTOR,
  );
  const titles = result.result as string[];
  check("demo rules hide the private todo", !titles.includes("Ada's private todo"), titles.join(" | "));
  check("demo rules keep the team todo", titles.includes("Decide on the traversal design"));

  const [subject] = server.storage.match([undefined, "todo/text", "Ada's private todo"])[0] ?? [];
  check("private id is in the store", typeof subject === "string");
  const one = demoApp.query(async (db, _ctx, args: { id: string }) => db.todos.get(args.id));
  const server2 = new TripleServer({
    app: demoApp,
    queries: defineRegistry({ [one.hash]: one }),
  });
  // The second server has its own storage; re-seed.
  demoSeed(server2);
  const [id] = server2.storage.match([undefined, "todo/text", "Ada's private todo"])[0] ?? [];
  const hidden = await server2.functions.run(
    { kind: "fn", schema: server2.schemaHash, hash: one.hash, args: { id: id! } },
    DEMO_ACTOR,
  );
  check("demo get of a private todo is null", hidden.result === null);
}

async function testShare(): Promise<void> {
  const open = serverFor({});
  seed(open);
  await open.functions.watch(req(openByStatus.hash, {}, true), "user_a");
  await open.functions.watch(req(openByStatus.hash, {}, true), "user_b");
  open.functions.resetStats();
  const flip = open.transaction();
  flip.edit(Issue, "issue_a1").status = "done";
  open.commit(flip);
  await settle(open);
  check("no rules: two callers share one re-run", open.functions.stats.runs === 1, String(open.functions.stats.runs));

  const closed = guardedServer();
  seedGuarded(closed);
  await closed.functions.watch(guardedReq(guardedOpenCount.hash, {}, true), ACTOR_A);
  await closed.functions.watch(guardedReq(guardedOpenCount.hash, {}, true), ACTOR_A);
  closed.functions.resetStats();
  const again = closed.transaction();
  again.edit(GuardedIssue, "issue_a3").status = "done";
  closed.commit(again);
  await settle(closed);
  check("same actorId shares one re-run", closed.functions.stats.runs === 1, String(closed.functions.stats.runs));

  const split = guardedServer();
  seedGuarded(split);
  await split.functions.watch(guardedReq(guardedOpenCount.hash, {}, true), ACTOR_A);
  await split.functions.watch(guardedReq(guardedOpenCount.hash, {}, true), ACTOR_B);
  split.functions.resetStats();
  const third = split.transaction();
  // Owner is the attribute both reads scanned. A status write would not overlap
  // the caller who was filtered out before touching status.
  third.edit(GuardedIssue, "issue_a1").owner = { _id: "user_b" };
  split.commit(third);
  await settle(split);
  check("two actors re-run separately", split.functions.stats.runs === 2, String(split.functions.stats.runs));
}

async function testClient(): Promise<void> {
  const server = serverFor({});
  seed(server);
  const gate = {
    open: (): void => {
      throw new Error("transact was not called");
    },
  };
  const transport: Transport = {
    transact: (message) =>
      new Promise((resolve) => {
        gate.open = () => {
          resolve(server.transact(message, "user_a"));
        };
      }),
    broadcast: async () => {},
    fn: async (message) =>
      message.watch ? server.functions.watch(message, "user_a") : server.functions.run(message, "user_a"),
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, "user_a");
    },
    stream: (onMessage) => server.subscribe("user_a", onMessage),
  };
  const client = new TripleClient({ app, transport, actor: "user_a" });
  const live = client.watch(openCount);
  await live.ready;
  check("client watch is live", live.data === 2, String(live.data));

  const once = await client.run(openForMe);
  check("client run is the projection", once.length === 2 && once[0]?.title === "Ship it");

  server.functions.resetStats();
  const renaming = client.transact((tx) => {
    tx.edit(Issue, "issue_a1").title = "Renamed locally";
  });
  await flush();
  check("title write does not change a status count locally", live.data === 2);
  gate.open();
  await renaming;
  await settle(server);
  await flush();
  check("server also skips the title write", server.functions.stats.runs === 0);

  const closing = client.transact((tx) => {
    tx.edit(Issue, "issue_a1").status = "done";
  });
  await flush();
  check("local status write updates before the ack", live.data === 1, String(live.data));
  check("the write is still pending", client.pendingCount === 1);
  gate.open();
  await closing;
  await settle(server);
  await flush();
  check("server result reconciles to the same count", live.data === 1, String(live.data));
  live.close();
  client.disconnect();
}

async function testSqliteAgrees(): Promise<void> {
  const memory = serverFor({ storage: new MemoryStorage() });
  seed(memory);
  const mem = await memory.functions.run(req(inWindow.hash, {}), "user_a");

  const file = path.join(tmpdir(), `fn-range-${process.pid}.db`);
  const sqlite = new SqliteStorage(file);
  const sqlServer = serverFor({ storage: sqlite });
  seed(sqlServer);
  const sql = await sqlServer.functions.run(req(inWindow.hash, {}), "user_a");
  check(
    "memory and sqlite ranges agree",
    JSON.stringify(mem.result) === JSON.stringify(sql.result),
    `${JSON.stringify(mem.result)} vs ${JSON.stringify(sql.result)}`,
  );
  sqlite.close();
  rmSync(file, { force: true });
}

async function testExtract(): Promise<void> {
  const source = readFileSync(new URL("./fn/queries.ts", import.meta.url), "utf8");
  const transformed = transformQueryModule(source, "queries.ts");
  check("extract finds openForMe", transformed.entries.length === 1 && transformed.entries[0]?.name === "openForMe");
  const hash = transformed.entries[0]!.hash;
  check("transform stamps the source hash", transformed.code.includes(JSON.stringify(hash)));

  // A call formatted with a trailing comma, as Prettier writes a multi-line
  // call, must still parse once stamped.
  const trailing = [
    'export const listed = app.query(async (db) =>',
    '  db.issues.where({ status: "open" }),',
    ');',
    'export const closed = app.mutation(',
    '  async (db, _ctx, { id }: { id: string }) => {',
    '    await db.issues.update(id, { status: "done" });',
    '  },',
    ');',
  ].join("\n");
  const stamped = transformQueryModule(trailing, "trailing.ts");
  const ts = (await import("typescript")).default;
  const parsed = ts.transpileModule(stamped.code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  check("a stamped call with a trailing comma still parses", stamped.entries.length === 2 && (parsed.diagnostics ?? []).length === 0, stamped.code);

  const fixtureDir = path.dirname(fileURLToPath(new URL("./fn/queries.ts", import.meta.url)));
  const builtPath = path.join(fixtureDir, "_queries.built.ts");
  const registryPath = path.join(fixtureDir, "_registry.ts");
  try {
    writeFileSync(builtPath, transformed.code);
    writeFileSync(
      registryPath,
      renderRegistry({
        entries: [{ name: "openForMe", hash, from: "./_queries.built.ts" }],
        fnImport: "../../sdk/shared/fnquery.ts",
      }),
    );
    const loaded = (await import(pathToFileURL(registryPath).href)) as {
      queryRegistry: ReturnType<typeof defineRegistry>;
    };
    const registered = loaded.queryRegistry.get(hash);
    check("registry serves the stamped function", registered?.hash === hash);
    check("unknown hash is absent", loaded.queryRegistry.get("deadbeef") === undefined);

    const server = new TripleServer({ app, queries: loaded.queryRegistry });
    seed(server);
    const result = await server.functions.run(req(hash, {}), "user_a");
    const rows = result.result as { title: string }[];
    check("registered function runs", rows.length === 2 && rows[0]?.title === "Ship it", JSON.stringify(rows));
  } finally {
    rmSync(builtPath, { force: true });
    rmSync(registryPath, { force: true });
  }
}

function req(hash: string, args: Record<string, unknown>, watch = false) {
  return {
    kind: "fn" as const,
    schema: schema.hash,
    hash,
    args,
    ...(watch ? { watch: true } : {}),
  };
}

function rename(id: string, title: string, server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(Issue, id).title = title;
  server.commit(tx);
}

function detail(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function emptyRead(keys: string[]): SealedReadSet {
  return { keys: new Set(keys), ranges: [], widened: false };
}

async function catches(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (cause) {
    return cause;
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function testHashAndSchema(): Promise<void> {
  const spaced = `async ({ issues }, { me }) => {\n  const open = await issues.where({ owner: me });\n  return open;\n}`;
  const tight = `async({issues},{me})=>{const open=await issues.where({owner:me});return open}`;
  const commented = `async ({ issues }, { me }) => {\n  // owner filter\n  const open = await issues.where({ owner: me });\n  return open;\n}`;
  check("formatting does not change the hash", hashQueryAst(spaced) === hashQueryAst(tight));
  check("a comment does not change the hash", hashQueryAst(spaced) === hashQueryAst(commented));
  check("a different body does change the hash", hashQueryAst(spaced) !== hashQueryAst(spaced.replace("return open", "return []")));

  const server = serverFor({});
  seed(server);
  const wrong = await catches(
    server.functions.run(req(wireHash(openCount.hash, "deadbeef"), {}), "user_a"),
  );
  check("schema fingerprint mismatch is schema_mismatch", wrong instanceof SchemaMismatchError, String(wrong));

  const grace = new TripleServer({
    app,
    queries: defineRegistry(
      { [openCount.hash]: openCount },
      { previous: { previoushash: openCount } },
    ),
  });
  seed(grace);
  const old = await grace.functions.run(req("previoushash", {}), "user_a");
  check("a previous hash still runs during grace", old.result === 2);
}

async function testAccessClass(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() }, rawWrites: true });
  const AUser = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type ATeamFields = {
    name: FieldBuilder<"string", false, false>;
    members: ManyBuilder<AMemberFields, "team">;
  };
  type AMemberFields = {
    team: FieldBuilder<"ref", false, false, ATeamFields>;
    user: FieldBuilder<"ref", false, false, typeof AUser>;
  };
  const ATeam: ATeamFields = actor.from({
    name: Schema.string(),
    members: Schema.many((): AMemberFields => AMember, "team"),
  });
  const AMember: AMemberFields = actor.from({
    team: Schema.ref((): ATeamFields => ATeam),
    user: Schema.ref(AUser),
  });
  const AIssue = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    team: Schema.ref(ATeam),
  })
    .roles({ member: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["member"], update: ["member"] });
  const accessApp = actor.build({ user: AUser, team: ATeam, member: AMember, issue: AIssue });
  const accessSchema = accessApp.schema;
  const titles = accessApp.query(async (db, _ctx, args: { team: Ref }) => {
    const rows = await db.issues.where({ team: args.team });
    return rows.map((issue) => issue.title).sort();
  });
  const server = new TripleServer({
    app: accessApp,
    queries: defineRegistry({ [titles.hash]: titles }),
  });
  const tx = server.transaction();
  tx.edit(accessApp.$actor, "$actor_a").isAdmin = false;
  tx.edit(accessApp.$actor, "$actor_b").isAdmin = false;
  tx.edit(accessApp.$actor, "$actor_c").isAdmin = false;
  tx.edit(AUser, "user_a").name = "Ada";
  tx.edit(AUser, "user_a").actor = { _id: "$actor_a" };
  tx.edit(AUser, "user_b").name = "Bea";
  tx.edit(AUser, "user_b").actor = { _id: "$actor_b" };
  tx.edit(AUser, "user_c").name = "Cy";
  tx.edit(AUser, "user_c").actor = { _id: "$actor_c" };
  tx.edit(ATeam, "team_0").name = "Zero";
  tx.edit(ATeam, "team_1").name = "One";
  tx.edit(AMember, "member_a").team = { _id: "team_0" };
  tx.edit(AMember, "member_a").user = { _id: "user_a" };
  tx.edit(AMember, "member_b").team = { _id: "team_0" };
  tx.edit(AMember, "member_b").user = { _id: "user_b" };
  const issue = tx.edit(AIssue, "issue_0");
  issue.title = "Shared";
  issue.status = "open";
  issue.team = { _id: "team_0" };
  const other = tx.edit(AIssue, "issue_1");
  other.title = "Elsewhere";
  other.status = "open";
  other.team = { _id: "team_1" };
  server.commit(tx);

  const team = { _id: "team_0" };
  const request = {
    kind: "fn" as const,
    schema: accessSchema.hash,
    hash: titles.hash,
    args: { team },
    watch: true,
  };
  await server.functions.watch(request, "$actor_a");
  await server.functions.watch(request, "$actor_b");
  const outsider = await server.functions.watch(request, "$actor_c");
  check("a non-member sees nothing", JSON.stringify(outsider.result) === "[]");

  const heard: unknown[] = [];
  server.functions.attach("$actor_c", (message) => {
    if (message.result !== undefined) heard.push(message.result);
  });

  server.functions.resetStats();
  const rename = server.transaction();
  rename.edit(AIssue, "issue_0").title = "Shared still";
  server.commit(rename);
  await server.functions.idle();
  check("two teammates share one re-run", server.functions.stats.runs === 1, String(server.functions.stats.runs));

  server.functions.resetStats();
  const join = server.transaction();
  join.edit(AMember, "member_c").team = { _id: "team_0" };
  join.edit(AMember, "member_c").user = { _id: "user_c" };
  server.commit(join);
  await server.functions.idle();
  check(
    "joining the team moves the caller onto the shared result",
    heard.some((result) => JSON.stringify(result) === JSON.stringify(["Shared still"])),
    JSON.stringify(heard),
  );

  const hidden = await server.functions.run(
    { kind: "fn", schema: accessSchema.hash, hash: titles.hash, args: { team: { _id: "team_1" } } },
    "$actor_a",
  );
  check("another team's issue stays hidden", JSON.stringify(hidden.result) === "[]", JSON.stringify(hidden.result));

  const fresh = new TripleServer({
    app: accessApp,
    queries: defineRegistry({ [titles.hash]: titles }),
  });
  const seedTx = fresh.transaction();
  seedTx.edit(accessApp.$actor, "$actor_a").isAdmin = false;
  seedTx.edit(accessApp.$actor, "$actor_b").isAdmin = false;
  seedTx.edit(accessApp.$actor, "$actor_d").isAdmin = false;
  seedTx.edit(AUser, "user_a").name = "Ada";
  seedTx.edit(AUser, "user_a").actor = { _id: "$actor_a" };
  seedTx.edit(AUser, "user_b").name = "Bea";
  seedTx.edit(AUser, "user_b").actor = { _id: "$actor_b" };
  seedTx.edit(AUser, "user_d").name = "Dee";
  seedTx.edit(AUser, "user_d").actor = { _id: "$actor_d" };
  seedTx.edit(ATeam, "team_0").name = "Zero";
  seedTx.edit(ATeam, "team_1").name = "One";
  seedTx.edit(AMember, "member_a").team = { _id: "team_0" };
  seedTx.edit(AMember, "member_a").user = { _id: "user_a" };
  seedTx.edit(AMember, "member_b").team = { _id: "team_0" };
  seedTx.edit(AMember, "member_b").user = { _id: "user_b" };
  seedTx.edit(AMember, "member_d").team = { _id: "team_1" };
  seedTx.edit(AMember, "member_d").user = { _id: "user_d" };
  const sharedIssue = seedTx.edit(AIssue, "issue_0");
  sharedIssue.title = "Shared";
  sharedIssue.status = "open";
  sharedIssue.team = { _id: "team_0" };
  const otherIssue = seedTx.edit(AIssue, "issue_1");
  otherIssue.title = "Elsewhere";
  otherIssue.status = "open";
  otherIssue.team = { _id: "team_1" };
  fresh.commit(seedTx);
  await fresh.functions.idle();
  await new Promise((resolve) => setImmediate(resolve));

  const watchTeam = (team: string) => ({
    kind: "fn" as const,
    schema: accessSchema.hash,
    hash: titles.hash,
    args: { team: { _id: team } },
    watch: true,
  });
  await fresh.functions.watch(watchTeam("team_0"), "$actor_a");
  await fresh.functions.watch(watchTeam("team_0"), "$actor_b");
  await fresh.functions.watch(watchTeam("team_1"), "$actor_d");
  const frames = new Map<string, string>();
  const stops = ["$actor_a", "$actor_b", "$actor_d"].map((actorId) =>
    fresh.subscribe(actorId, (message, bytes) => {
      if (message.kind === "fn" && bytes !== undefined) frames.set(actorId, bytes);
    }),
  );
  const both = fresh.transaction();
  both.edit(AIssue, "issue_0").title = "Shared bytes";
  both.edit(AIssue, "issue_1").title = "Other bytes";
  fresh.commit(both);
  await fresh.functions.idle();
  const ada = frames.get("$actor_a");
  const bea = frames.get("$actor_b");
  const dee = frames.get("$actor_d");
  check(
    "two actors on one execution get the same bytes",
    ada !== undefined && ada === bea,
    ada?.slice(0, 80),
  );
  check(
    "a different role input does not get those bytes",
    dee !== undefined && dee !== ada && !dee.includes("Shared bytes") && dee.includes("Other bytes"),
    dee?.slice(0, 160),
  );
  for (const stop of stops) stop();
}

async function testFieldRules(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  type TeamFields = {
    name: FieldBuilder<"string", false, false>;
    members: ManyBuilder<MemberFields, "team">;
  };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof Owner>;
  };
  const Owner = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Team: TeamFields = actor.from({
    name: Schema.string(),
    members: Schema.many((): MemberFields => Mate, "team"),
  });
  const Mate: MemberFields = actor.from({
    team: Schema.ref((): TeamFields => Team),
    user: Schema.ref(Owner),
  });
  const Item = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    notes: Schema.string(),
    owner: Schema.ref(Owner),
    team: Schema.ref(Team),
  })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
    .rules({
      read: ["owner", "teammate", "admin"],
      update: ["owner", "admin"],
      fields: {
        notes: { read: ["owner", "admin"] },
        status: { write: ["owner", "teammate", "admin"] },
      },
    });
  const fieldApp = actor.build({ user: Owner, team: Team, member: Mate, issue: Item });
  const fieldSchema = fieldApp.schema;
  const detail = fieldApp.query(async (db, _ctx, args: { id: string }) => {
    const row = await db.issues.get(args.id).select({ title: true, notes: true, status: true });
    return row;
  });
  const teams = fieldApp.query(async (db, { actor }) => {
    if (!actor) return [];
    const mine = await db.users.where({ actor: { _id: actor._id } });
    const me = mine[0];
    if (!me) return [];
    const rows = await db.teams.where({ members: { user: { _id: me._id } } }).select({ name: true });
    return rows.map((row) => row.name);
  });
  const server = new TripleServer({
    app: fieldApp,
    queries: defineRegistry({ [detail.hash]: detail, [teams.hash]: teams }),
    mutations: defineMutations({}),
  });
  const tx = server.transaction();
  tx.edit(fieldApp.$actor, "$actor_owner").isAdmin = false;
  tx.edit(fieldApp.$actor, "$actor_team").isAdmin = false;
  tx.edit(fieldApp.$actor, "$actor_admin").isAdmin = true;
  tx.edit(Owner, "user_owner").name = "Ada";
  tx.edit(Owner, "user_owner").actor = { _id: "$actor_owner" };
  tx.edit(Owner, "user_team").name = "Bea";
  tx.edit(Owner, "user_team").actor = { _id: "$actor_team" };
  tx.edit(Owner, "user_admin").name = "Cy";
  tx.edit(Owner, "user_admin").actor = { _id: "$actor_admin" };
  tx.edit(Team, "team_1").name = "Platform";
  tx.edit(Mate, "member_team").team = { _id: "team_1" };
  tx.edit(Mate, "member_team").user = { _id: "user_team" };
  const issue = tx.edit(Item, "issue_1");
  issue.title = "Secret title";
  issue.status = "open";
  issue.notes = "private";
  issue.owner = { _id: "user_owner" };
  issue.team = { _id: "team_1" };
  server.commit(tx);

  const request = {
    kind: "fn" as const,
    schema: fieldSchema.hash,
    hash: detail.hash,
    args: { id: "issue_1" },
  };
  const ownerView = await server.functions.run(request, "$actor_owner");
  const teamView = await server.functions.run(request, "$actor_team");
  const adminView = await server.functions.run(request, "$actor_admin");
  check("the owner reads notes", JSON.stringify(ownerView.result) === JSON.stringify({ _id: "issue_1", notes: "private", status: "open", title: "Secret title" }), JSON.stringify(ownerView.result));
  check("a teammate does not receive notes", JSON.stringify(teamView.result) === JSON.stringify({ _id: "issue_1", status: "open", title: "Secret title" }), JSON.stringify(teamView.result));
  check("an admin reads notes", (adminView.result as { notes?: string }).notes === "private");

  const named = await server.functions.run(
    { kind: "fn", schema: fieldSchema.hash, hash: teams.hash, args: {} },
    "$actor_team",
  );
  check("where on a many-relation is the teams you belong to", JSON.stringify(named.result) === JSON.stringify(["Platform"]), JSON.stringify(named.result));

  const setStatus = fieldApp.mutation(async (db, _ctx, args: { id: string; status: string }) => {
    await db.issues.update(args.id, { status: args.status });
  });
  const setTitle = fieldApp.mutation(async (db, _ctx, args: { id: string; title: string }) => {
    await db.issues.update(args.id, { title: args.title });
  });
  const host = new TripleServer({
    app: fieldApp,
    queries: defineRegistry({}),
    mutations: defineMutations({ [setStatus.hash]: setStatus, [setTitle.hash]: setTitle }),
  });
  const copy = host.transaction();
  copy.edit(fieldApp.$actor, "$actor_owner").isAdmin = false;
  copy.edit(fieldApp.$actor, "$actor_team").isAdmin = false;
  copy.edit(Owner, "user_owner").name = "Ada";
  copy.edit(Owner, "user_owner").actor = { _id: "$actor_owner" };
  copy.edit(Owner, "user_team").name = "Bea";
  copy.edit(Owner, "user_team").actor = { _id: "$actor_team" };
  copy.edit(Team, "team_1").name = "Platform";
  copy.edit(Mate, "member_team").team = { _id: "team_1" };
  copy.edit(Mate, "member_team").user = { _id: "user_team" };
  const copied = copy.edit(Item, "issue_1");
  copied.title = "Secret title";
  copied.status = "open";
  copied.notes = "private";
  copied.owner = { _id: "user_owner" };
  copied.team = { _id: "team_1" };
  host.commit(copy);
  const seed = { now: 5, nonce: "abcd1234" };
  const statusWrite = await host.mutations.run(
    { kind: "mutate", schema: fieldSchema.hash, hash: setStatus.hash, args: { id: "issue_1", status: "done" }, seed, mutationId: "s1" },
    "$actor_team",
  );
  check("a teammate may set status", statusWrite.kind === "ack", JSON.stringify(statusWrite));
  const titleWrite = await host.mutations.run(
    { kind: "mutate", schema: fieldSchema.hash, hash: setTitle.hash, args: { id: "issue_1", title: "nope" }, seed: { now: 6, nonce: "abcd1235" }, mutationId: "s2" },
    "$actor_team",
  );
  check("a teammate may not set title", titleWrite.kind === "reject" && titleWrite.code === "access", JSON.stringify(titleWrite));
}

async function testActor(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Note = actor.from({
    text: Schema.string(),
    author: Schema.ref(User),
    meta: Schema.object({ x: Schema.number(), y: Schema.number() }),
  })
    .roles({ author: ["author.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
    .rules({ read: ["author", "admin"], update: ["author", "admin"] });
  const app = actor.build({ User, Note });
  const titles = app.query(async (db) => {
    const rows = await db.notes.where({});
    return rows.map((row) => row.text).sort();
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titles.hash]: titles }),
    // Re-runs are counted: a run kept after its caller left would be one more.
    fnLingerMs: 0,
  });
  // The verified token is what writes actor. The client never does.
  server.actor.upsert("ada", { isAdmin: false });
  const tx = server.transaction();
  tx.edit(User, "User_ada").name = "Ada";
  tx.edit(User, "User_ada").actor = { _id: "$actor_ada" };
  const note = tx.edit(Note, "Note_1");
  note.text = "hello";
  note.author = { _id: "User_ada" };
  note.meta = { x: 1, y: 2 };
  server.commit(tx);

  const meta = server.storage.match(["Note_1", undefined, undefined]).filter((triple) => triple[1].endsWith("/meta"));
  check(
    "an object is one triple",
    meta.length === 1 && JSON.stringify(meta[0]?.[2]) === JSON.stringify({ x: 1, y: 2 }),
    JSON.stringify(meta),
  );
  const replaced = server.transaction();
  replaced.edit(Note, "Note_1").meta = { x: 3, y: 4 };
  server.commit(replaced);
  const next = server.storage.match(["Note_1", undefined, undefined]).filter((triple) => triple[1].endsWith("/meta"));
  check("an object is replaced whole", next.length === 1 && JSON.stringify(next[0]?.[2]) === JSON.stringify({ x: 3, y: 4 }));

  let partial = false;
  try {
    const bad = server.transaction();
    bad.edit(Note, "Note_1").meta = { x: 1 } as never;
    server.commit(bad);
  } catch {
    partial = true;
  }
  check("a partial object is rejected", partial);

  let refField = false;
  try {
    Schema.configure({ actor: { owner: Schema.ref(User) } as never });
  } catch {
    refField = true;
  }
  check("an actor field cannot be a ref", refField);

  const Orphan = actor.from({ name: Schema.string() });
  const Bad = actor.from({ owner: Schema.ref(Orphan) }).roles({ member: ["owner", "=", "$actor"] } as never);
  const badApp = actor.build({ Orphan, Bad });
  let badPath = false;
  try {
    new TripleServer({ app: badApp });
  } catch {
    badPath = true;
  }
  check("a role path that does not end on $actor is rejected", badPath);

  const Linked = actor.from({ author: Schema.ref(User) }).roles({ author: ["author", "=", "$actor"] } as never);
  const linkedApp = actor.build({ User, Linked });
  let stopped = false;
  try {
    new TripleServer({ app: linkedApp });
  } catch {
    stopped = true;
  }
  check("a path that stops before $actor is not completed", stopped);

  const Missing = actor.from({ name: Schema.string() }).roles({ admin: ["$actor.nope", "=", true] } as never);
  const missingApp = actor.build({ Missing });
  let missingFlag = false;
  try {
    new TripleServer({ app: missingApp });
  } catch {
    missingFlag = true;
  }
  check("an unknown actor field is rejected", missingFlag);

  const labeled = Schema.configure({ actor: { label: Schema.string() } });
  const Tagged = labeled.from({ name: Schema.string() }).roles({ tag: ["$actor.label", "=", true] } as never);
  const taggedApp = labeled.build({ Tagged });
  let stringFlag = false;
  try {
    new TripleServer({ app: taggedApp });
  } catch {
    stringFlag = true;
  }
  check("a non-boolean actor field is rejected", stringFlag);

  const Draft = actor.from({ status: Schema.string(), author: Schema.ref(User) })
    .roles({ author: ["author.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
    .rules({ read: [{ roles: ["author", "admin"] }] });
  const draftApp = actor.build({ User, Draft });
  const draftTitles = draftApp.query(async (db) => {
    const rows = await db.drafts.where({});
    return rows.map((row) => row.status).sort();
  });
  const draftServer = new TripleServer({
    app: draftApp,
    queries: defineRegistry({ [draftTitles.hash]: draftTitles }),
  });
  draftServer.actor.upsert("ada", { isAdmin: false });
  const draftTx = draftServer.transaction();
  draftTx.edit(User, "User_ada").name = "Ada";
  draftTx.edit(User, "User_ada").actor = { _id: "$actor_ada" };
  const hiddenDraft = draftTx.edit(Draft, "Draft_1");
  hiddenDraft.status = "draft";
  hiddenDraft.author = { _id: "User_ada" };
  const shown = draftTx.edit(Draft, "Draft_2");
  shown.status = "open";
  shown.author = { _id: "User_ada" };
  draftServer.commit(draftTx);
  const draftView = await draftServer.functions.run(
    { kind: "fn", schema: draftApp.schema.hash, hash: draftTitles.hash, args: {} },
    "$actor_ada",
  );
  check(
    "author and admin are both required",
    JSON.stringify(draftView.result) === JSON.stringify([]),
    JSON.stringify(draftView.result),
  );
  draftServer.actor.upsert("ada", { isAdmin: true });
  const asAdmin = await draftServer.functions.run(
    { kind: "fn", schema: draftApp.schema.hash, hash: draftTitles.hash, args: {} },
    "$actor_ada",
  );
  check(
    "author and admin together read both rows",
    JSON.stringify(asAdmin.result) === JSON.stringify(["draft", "open"]),
    JSON.stringify(asAdmin.result),
  );

  let foreign = false;
  try {
    actor.build({ Foreign: Schema.configure().from({ name: Schema.string() }) });
  } catch {
    foreign = true;
  }
  check("build accepts only models derived from this schema", foreign);

  const sneak = server.transaction();
  sneak.edit(app.$actor, "$actor_ada").isAdmin = true;
  const rejected = server.transact(
    {
      kind: "transact",
      schema: app.schema.hash,
      mutationId: "actor-write",
      operations: sneak.build().operations,
    },
    "$actor_ada",
  );
  check("a client cannot write $actor", rejected.kind === "reject", JSON.stringify(rejected));

  const request = {
    kind: "fn" as const,
    schema: app.schema.hash,
    hash: titles.hash,
    args: {},
    watch: true,
  };
  const author = await server.functions.watch(request, "$actor_ada");
  check("the author reads the note", JSON.stringify(author.result) === JSON.stringify(["hello"]), JSON.stringify(author.result));
  const stranger = await server.functions.watch(request, "$actor_bea");
  check("a caller with no actor row sees nothing", JSON.stringify(stranger.result) === "[]", JSON.stringify(stranger.result));

  const heard: unknown[] = [];
  const stop = server.subscribe("$actor_bea", (message) => {
    if (message.kind === "fn" && message.result !== undefined) heard.push(message.result);
  });
  server.actor.upsert("bea", { isAdmin: true });
  await server.functions.idle();
  check(
    "granting admin reveals the note",
    heard.some((result) => JSON.stringify(result) === JSON.stringify(["hello"])),
    JSON.stringify(heard),
  );
  server.functions.unwatch({ kind: "fnUnwatch", schema: app.schema.hash, hash: titles.hash, args: {} }, "$actor_ada");
  server.actor.upsert("cy", { isAdmin: true });
  await server.functions.watch(request, "$actor_cy");
  server.functions.resetStats();
  const shared = server.transaction();
  shared.edit(Note, "Note_1").text = "shared";
  server.commit(shared);
  await server.functions.idle();
  check("two admins share one re-run", server.functions.stats.runs === 1, String(server.functions.stats.runs));
  heard.length = 0;
  server.actor.upsert("bea", { isAdmin: false });
  await server.functions.idle();
  check(
    "revoking admin removes the note",
    heard.some((result) => JSON.stringify(result) === "[]"),
    JSON.stringify(heard),
  );
  server.actor.delete("bea");
  stop();
}

async function testRowCondition(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type TeamFields = {
    name: FieldBuilder<"string", false, false>;
    members: ManyBuilder<MemberFields, "team">;
  };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  const Team: TeamFields = actor.from({
    name: Schema.string(),
    members: Schema.many((): MemberFields => Member, "team"),
  });
  const Member: MemberFields = actor.from({
    team: Schema.ref((): TeamFields => Team),
    user: Schema.ref(User),
  });
  const Post = actor
    .from({
      title: Schema.string(),
      status: Schema.string(),
      notes: Schema.string(),
      owner: Schema.ref(User),
      team: Schema.ref(Team),
    })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({
      read: ["owner", "teammate"],
      fields: {
        notes: { read: ["owner", { roles: ["teammate"], where: { status: Query.not("draft") } }] },
      },
    });
  const app = actor.build({ user: User, team: Team, member: Member, post: Post });
  const posts = app.query(async (db) => {
    const rows = await db.posts.where({});
    return rows
      .map((row) => ({ title: row.title, status: row.status, notes: row.notes }))
      .sort((a, b) => a.title.localeCompare(b.title));
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [posts.hash]: posts }),
  });
  const tx = server.transaction();
  tx.edit(app.$actor, "$actor_ada").isAdmin = false;
  tx.edit(app.$actor, "$actor_bea").isAdmin = false;
  tx.edit(app.$actor, "$actor_cy").isAdmin = false;
  tx.edit(app.$actor, "$actor_dee").isAdmin = false;
  tx.edit(User, "user_ada").name = "Ada";
  tx.edit(User, "user_ada").actor = { _id: "$actor_ada" };
  tx.edit(User, "user_bea").name = "Bea";
  tx.edit(User, "user_bea").actor = { _id: "$actor_bea" };
  tx.edit(User, "user_cy").name = "Cy";
  tx.edit(User, "user_cy").actor = { _id: "$actor_cy" };
  tx.edit(User, "user_dee").name = "Dee";
  tx.edit(User, "user_dee").actor = { _id: "$actor_dee" };
  tx.edit(Team, "team_1").name = "Platform";
  for (const [id, user] of [
    ["member_ada", "user_ada"],
    ["member_bea", "user_bea"],
    ["member_cy", "user_cy"],
  ] as const) {
    tx.edit(Member, id).team = { _id: "team_1" };
    tx.edit(Member, id).user = { _id: user };
  }
  const draft = tx.edit(Post, "post_draft");
  draft.title = "Draft";
  draft.status = "draft";
  draft.notes = "secret";
  draft.owner = { _id: "user_ada" };
  draft.team = { _id: "team_1" };
  const open = tx.edit(Post, "post_open");
  open.title = "Open";
  open.status = "open";
  open.notes = "shared";
  open.owner = { _id: "user_ada" };
  open.team = { _id: "team_1" };
  const beaPost = tx.edit(Post, "post_bea");
  beaPost.title = "Bea";
  beaPost.status = "open";
  beaPost.notes = "bea";
  beaPost.owner = { _id: "user_bea" };
  beaPost.team = { _id: "team_1" };
  server.commit(tx);

  const postReq = { kind: "fn" as const, schema: app.schema.hash, hash: posts.hash, args: {}, watch: true };
  const ada = await server.functions.watch(postReq, "$actor_ada");
  const bea = await server.functions.watch(postReq, "$actor_bea");
  const adaRows = ada.result as { title: string; status: string; notes?: string }[];
  const beaRows = bea.result as { title: string; status: string; notes?: string }[];
  const byTitle = (rows: { title: string; notes?: string }[], title: string) => rows.find((row) => row.title === title);
  check(
    "the owner reads the draft and its notes",
    adaRows.length === 3 && byTitle(adaRows, "Draft")?.notes === "secret" && byTitle(adaRows, "Open")?.notes === "shared",
    JSON.stringify(ada.result),
  );
  check(
    "a teammate reads the draft row without its notes",
    beaRows.length === 3 &&
      byTitle(beaRows, "Draft")?.notes === undefined &&
      byTitle(beaRows, "Open")?.notes === "shared" &&
      byTitle(beaRows, "Bea")?.notes === "bea",
    JSON.stringify(bea.result),
  );
  server.functions.resetStats();
  const rename = server.transaction();
  rename.edit(Post, "post_open").title = "Opened";
  server.commit(rename);
  await server.functions.idle();
  check("an owner and a non-owner do not share one re-run", server.functions.stats.runs === 2, String(server.functions.stats.runs));
  const adaAfter = await server.functions.run(postReq, "$actor_ada");
  const beaAfter = await server.functions.run(postReq, "$actor_bea");
  check(
    "the owner still sees the draft after the shared write",
    JSON.stringify(adaAfter.result).includes("Draft") && JSON.stringify(adaAfter.result).includes("secret"),
    JSON.stringify(adaAfter.result),
  );
  check(
    "the non-owner still does not see the draft notes",
    JSON.stringify(beaAfter.result).includes("Draft") && !JSON.stringify(beaAfter.result).includes("secret"),
    JSON.stringify(beaAfter.result),
  );

  const cards = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const CardUser = cards.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type CardTeamFields = {
    name: FieldBuilder<"string", false, false>;
    members: ManyBuilder<CardMemberFields, "team">;
  };
  type CardMemberFields = {
    team: FieldBuilder<"ref", false, false, CardTeamFields>;
    user: FieldBuilder<"ref", false, false, typeof CardUser>;
  };
  const CardTeam: CardTeamFields = cards.from({
    name: Schema.string(),
    members: Schema.many((): CardMemberFields => CardMember, "team"),
  });
  const CardMember: CardMemberFields = cards.from({
    team: Schema.ref((): CardTeamFields => CardTeam),
    user: Schema.ref(CardUser),
  });
  const Card = cards
    .from({
      title: Schema.string(),
      status: Schema.string(),
      owner: Schema.ref(CardUser),
      team: Schema.ref(CardTeam),
    })
    .roles({ teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({
      read: [{ roles: ["teammate"], where: { status: Query.not("draft"), owner: { name: "Ada" } } }],
    });
  const cardApp = cards.build({ user: CardUser, team: CardTeam, member: CardMember, card: Card });
  const cardTitles = cardApp.query(async (db) => {
    const rows = await db.cards.where({});
    return rows.map((row) => row.title).sort();
  });
  const cardServer = new TripleServer({
    app: cardApp,
    queries: defineRegistry({ [cardTitles.hash]: cardTitles }),
  });
  const seedCards = cardServer.transaction();
  seedCards.edit(cardApp.$actor, "$actor_ada").isAdmin = false;
  seedCards.edit(cardApp.$actor, "$actor_bea").isAdmin = false;
  seedCards.edit(cardApp.$actor, "$actor_cy").isAdmin = false;
  seedCards.edit(cardApp.$actor, "$actor_dee").isAdmin = false;
  seedCards.edit(CardUser, "user_ada").name = "Ada";
  seedCards.edit(CardUser, "user_ada").actor = { _id: "$actor_ada" };
  seedCards.edit(CardUser, "user_bea").name = "Bea";
  seedCards.edit(CardUser, "user_bea").actor = { _id: "$actor_bea" };
  seedCards.edit(CardUser, "user_cy").name = "Cy";
  seedCards.edit(CardUser, "user_cy").actor = { _id: "$actor_cy" };
  seedCards.edit(CardUser, "user_dee").name = "Dee";
  seedCards.edit(CardUser, "user_dee").actor = { _id: "$actor_dee" };
  seedCards.edit(CardTeam, "team_1").name = "Platform";
  for (const [id, user] of [
    ["member_ada", "user_ada"],
    ["member_bea", "user_bea"],
    ["member_cy", "user_cy"],
  ] as const) {
    seedCards.edit(CardMember, id).team = { _id: "team_1" };
    seedCards.edit(CardMember, id).user = { _id: user };
  }
  const cardDraft = seedCards.edit(Card, "card_draft");
  cardDraft.title = "Card draft";
  cardDraft.status = "draft";
  cardDraft.owner = { _id: "user_ada" };
  cardDraft.team = { _id: "team_1" };
  const cardOpen = seedCards.edit(Card, "card_open");
  cardOpen.title = "Card open";
  cardOpen.status = "open";
  cardOpen.owner = { _id: "user_ada" };
  cardOpen.team = { _id: "team_1" };
  const cardBea = seedCards.edit(Card, "card_bea");
  cardBea.title = "Card bea";
  cardBea.status = "open";
  cardBea.owner = { _id: "user_bea" };
  cardBea.team = { _id: "team_1" };
  cardServer.commit(seedCards);
  const cardReq = {
    kind: "fn" as const,
    schema: cardApp.schema.hash,
    hash: cardTitles.hash,
    args: {},
    watch: true,
  };
  const cyCards = await cardServer.functions.watch(cardReq, "$actor_cy");
  const beaCards = await cardServer.functions.watch(cardReq, "$actor_bea");
  const deeCards = await cardServer.functions.run(cardReq, "$actor_dee");
  check(
    "a teammate reads the open row whose owner matches the nested where",
    JSON.stringify(cyCards.result) === JSON.stringify(["Card open"]) &&
      JSON.stringify(beaCards.result) === JSON.stringify(["Card open"]),
    JSON.stringify({ cy: cyCards.result, bea: beaCards.result }),
  );
  check("someone outside the team sees no row", JSON.stringify(deeCards.result) === "[]", JSON.stringify(deeCards.result));
  cardServer.functions.resetStats();
  const publish = cardServer.transaction();
  publish.edit(Card, "card_draft").status = "open";
  cardServer.commit(publish);
  await cardServer.functions.idle();
  check(
    "two non-owners with the same roles share one re-run",
    cardServer.functions.stats.runs === 1,
    String(cardServer.functions.stats.runs),
  );
  const revealed = await cardServer.functions.run(cardReq, "$actor_cy");
  check(
    "the row condition hides the draft until its status matches",
    JSON.stringify(revealed.result) === JSON.stringify(["Card draft", "Card open"]),
    JSON.stringify(revealed.result),
  );

  let threw = false;
  try {
    actor.from({ title: Schema.string() }).rules((() => ({})) as never);
  } catch {
    threw = true;
  }
  check("rules() rejects a function", threw);

  const finger = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Person = finger.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Plain = finger
    .from({ status: Schema.string(), owner: Schema.ref(Person) })
    .roles({ owner: ["owner.actor", "=", "$actor"] })
    .rules({ read: ["owner"] });
  const Filtered = finger
    .from({ status: Schema.string(), owner: Schema.ref(Person) })
    .roles({ owner: ["owner.actor", "=", "$actor"] })
    .rules({ read: [{ roles: ["owner"], where: { status: Query.not("draft") } }] });
  check(
    "a where is part of the schema fingerprint",
    modelRules(Plain)!.toString() !== modelRules(Filtered)!.toString(),
  );

  const badActor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Bad = badActor.from({ title: Schema.string() }).rules({ read: [{ where: { missing: true } }] } as never);
  let badField = false;
  try {
    new TripleServer({ app: badActor.build({ Bad }) });
  } catch {
    badField = true;
  }
  check("a where names a real field", badField);
}

async function testNestedWhere(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Issue = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    owner: Schema.ref(User),
  });
  const app = actor.build({ User, Issue });
  const open = app.query(async (db, { actor }) => {
    const rows = await db.issues.where({ owner: { actor }, status: Query.not("done") });
    return rows.map((row) => row.title).sort();
  });
  const byId = app.query(async (db) => {
    const rows = await db.issues.where({ owner: { _id: "User_ada" } });
    return rows.map((row) => row.title).sort();
  });
  const byActor = app.query(async (db) => {
    const rows = await db.issues.where({ owner: { actor: { _id: "$actor_ada" } } });
    return rows.map((row) => row.title).sort();
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [open.hash]: open, [byId.hash]: byId, [byActor.hash]: byActor }),
  });
  server.actor.upsert("ada", { isAdmin: false });
  server.actor.upsert("bea", { isAdmin: false });
  const tx = server.transaction();
  tx.edit(User, "User_ada").name = "Ada";
  tx.edit(User, "User_ada").actor = { _id: "$actor_ada" };
  const issue = tx.edit(Issue, "Issue_1");
  issue.title = "Mine";
  issue.status = "open";
  issue.owner = { _id: "User_ada" };
  const done = tx.edit(Issue, "Issue_2");
  done.title = "Closed";
  done.status = "done";
  done.owner = { _id: "User_ada" };
  server.commit(tx);

  const request = {
    kind: "fn" as const,
    schema: app.schema.hash,
    hash: open.hash,
    args: {},
    watch: true,
  };
  const mine = await server.functions.watch(request, "$actor_ada");
  check("owner.actor finds the caller's open issues", JSON.stringify(mine.result) === JSON.stringify(["Mine"]), JSON.stringify(mine.result));
  const shipped = (mine.triples ?? []).map((triple) => triple[1]);
  check("the nested where ships the actor triple", shipped.some((predicate) => predicate.endsWith("/actor")));
  check("the nested where ships the owner triple", shipped.some((predicate) => predicate.endsWith("/owner")));
  const direct = await server.functions.run(
    { kind: "fn", schema: app.schema.hash, hash: byId.hash, args: {} },
    "$actor_ada",
  );
  check("owner: { _id } is still the ref itself", JSON.stringify(direct.result) === JSON.stringify(["Closed", "Mine"]), JSON.stringify(direct.result));
  const explicit = await server.functions.run(
    { kind: "fn", schema: app.schema.hash, hash: byActor.hash, args: {} },
    "$actor_ada",
  );
  check(
    "owner.actor: { _id } is the same lookup",
    JSON.stringify(explicit.result) === JSON.stringify(["Closed", "Mine"]),
    JSON.stringify(explicit.result),
  );
  const other = await server.functions.run(request, "$actor_bea");
  check("another actor id matches no owner", JSON.stringify(other.result) === "[]", JSON.stringify(other.result));
  const nobody = await server.functions.run(request, "$actor_cy");
  check("a missing actor row matches nothing", JSON.stringify(nobody.result) === "[]", JSON.stringify(nobody.result));

  server.functions.resetStats();
  const rename = server.transaction();
  rename.edit(User, "User_ada").name = "Ada Lovelace";
  server.commit(rename);
  await server.functions.idle();
  check("a name write does not wake owner.actor", server.functions.stats.runs === 0, String(server.functions.stats.runs));

  const heard: unknown[] = [];
  const stop = server.subscribe("$actor_ada", (message) => {
    if (message.kind === "fn" && message.result !== undefined) heard.push(message.result);
  });
  const move = server.transaction();
  move.edit(User, "User_ada").actor = { _id: "$actor_bea" };
  server.commit(move);
  await server.functions.idle();
  check(
    "an actor change removes the issue",
    heard.some((result) => JSON.stringify(result) === "[]"),
    JSON.stringify(heard),
  );
  stop();
}

async function testCoverage(): Promise<void> {
  const server = serverFor({});
  seed(server);
  let blocked = false;
  const waiters: (() => void)[] = [];
  const block = (): Promise<void> => new Promise((resolve) => waiters.push(resolve));
  let releaseReject: () => void = () => {};
  const rejectedAck = new Promise<void>((resolve) => {
    releaseReject = resolve;
  });

  const client = new TripleClient({
    app,
    actor: "user_a",
    fnGraceMs: 40,
    transport: {
      transact: async () => {
        await rejectedAck;
        return { kind: "reject", mutationId: "m", reason: "no" };
      },
      broadcast: async () => {},
      fn: async (message) => {
        if (blocked) await block();
        return message.watch
          ? server.functions.watch(message, "user_a")
          : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });

  blocked = true;
  const first = client.watch(openCount);
  for (let i = 0; i < 40 && first.status === "loading"; i++) await Promise.resolve();
  check("an uncovered run stays provisional", first.status === "provisional", first.status);
  check("provisional does not flash an empty result", first.data === undefined, String(first.data));
  blocked = false;
  for (const release of waiters.splice(0)) release();
  await first.ready;
  check(
    "the server result confirms the watch",
    first.status === "confirmed" && first.data === 2,
    `${first.status} ${String(first.data)}`,
  );

  blocked = true;
  const second = client.watch(openCount);
  await second.ready;
  check(
    "a covered watch answers locally before the server",
    second.status === "local" && second.data === 2,
    `${second.status} ${String(second.data)}`,
  );
  blocked = false;
  for (const release of waiters.splice(0)) release();
  for (let i = 0; i < 40 && second.status !== "confirmed"; i++) await Promise.resolve();
  check("the server then confirms the local result", second.status === "confirmed" && second.data === 2);

  const closing = client.transact((tx) => {
    tx.edit(Issue, "issue_a1").status = "done";
  });
  await flush();
  check("an optimistic write updates the local result", second.data === 1, String(second.data));
  check("the optimistic result is local", second.status === "local", second.status);
  releaseReject();
  const rejected = await catches(closing);
  check("the server rejection comes back", rejected instanceof Error);
  await flush();
  check("reject rebases to the previous result", second.data === 2, String(second.data));
  check("rebase is confirmed", second.status === "confirmed", second.status);
  first.close();
  second.close();
  client.disconnect();

  await testGrace(server);
  await testWarm(server);
  await testReconnect(server);
  await testPersistence(server);
}

async function testLargeMembership(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type TeamFields = {
    name: FieldBuilder<"string", false, false>;
    members: ManyBuilder<MemberFields, "team">;
  };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  const Team: TeamFields = actor.from({
    name: Schema.string(),
    members: Schema.many((): MemberFields => Member, "team"),
  });
  const Member: MemberFields = actor.from({
    team: Schema.ref((): TeamFields => Team),
    user: Schema.ref(User),
  });
  const Issue = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    team: Schema.ref(Team),
  })
    .roles({ member: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["member"], update: ["member"] });
  const accessApp = actor.build({ user: User, team: Team, member: Member, issue: Issue });
  const openCount = accessApp.query(async (db, _ctx, args: { team: { _id: string } }) => {
    const open = await db.issues.where({ team: args.team, status: Query.not("done") });
    return open.length;
  });
  const server = new TripleServer({
    app: accessApp,
    queries: defineRegistry({ [openCount.hash]: openCount }),
  });
  const tx = server.transaction();
  tx.edit(Team, "team_0").name = "Zero";
  for (let index = 0; index < 25; index++) {
    const issue = tx.edit(Issue, `issue_${index}`);
    issue.title = `Issue ${index}`;
    issue.status = "open";
    issue.team = { _id: "team_0" };
  }
  for (let index = 0; index < 500; index++) {
    tx.edit(accessApp.$actor, `$actor_${index}`).isAdmin = false;
    tx.edit(User, `user_${index}`).name = `User ${index}`;
    tx.edit(User, `user_${index}`).actor = { _id: `$actor_${index}` };
    const member = tx.edit(Member, `member_${index}`);
    member.team = { _id: "team_0" };
    member.user = { _id: `user_${index}` };
  }
  tx.edit(accessApp.$actor, "$actor_out").isAdmin = false;
  tx.edit(User, "user_out").name = "Out";
  tx.edit(User, "user_out").actor = { _id: "$actor_out" };
  server.commit(tx);
  const request = {
    kind: "fn" as const,
    schema: accessApp.schema.hash,
    hash: openCount.hash,
    args: { team: { _id: "team_0" } },
    watch: true,
  };
  const watched = await server.functions.watch(request, "$actor_0");
  check("a 500-member team still returns the open count", watched.result === 25, JSON.stringify(watched.result));
  check(
    "the read set stays on the caller, not every teammate",
    (watched.covered?.length ?? 999) < 80,
    String(watched.covered?.length),
  );
  const outsider = await server.functions.watch(request, "$actor_out");
  check("a non-member of the large team sees nothing", outsider.result === 0, JSON.stringify(outsider.result));
}

async function testRolePaths(): Promise<void> {
  const actor = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = actor.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type OrgFields = {
    name: FieldBuilder<"string", false, false>;
    teams: ManyBuilder<TeamFields, "org">;
  };
  type TeamFields = {
    name: FieldBuilder<"string", false, false>;
    org: FieldBuilder<"ref", false, false, OrgFields>;
    members: ManyBuilder<MemberFields, "team">;
  };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  type ProjectFields = {
    name: FieldBuilder<"string", false, false>;
    team: FieldBuilder<"ref", false, false, TeamFields>;
  };
  const Org: OrgFields = actor.from({
    name: Schema.string(),
    teams: Schema.many((): TeamFields => Team, "org"),
  });
  const Team: TeamFields = actor.from({
    name: Schema.string(),
    org: Schema.ref((): OrgFields => Org),
    members: Schema.many((): MemberFields => Member, "team"),
  });
  const Member: MemberFields = actor.from({
    team: Schema.ref((): TeamFields => Team),
    user: Schema.ref(User),
  });
  const Project: ProjectFields = actor.from({
    name: Schema.string(),
    team: Schema.ref((): TeamFields => Team),
  });
  const Issue = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    team: Schema.ref(Team),
  })
    .roles({ member: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["member"] });
  const Note = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    project: Schema.ref(Project),
  })
    .roles({ member: ["project.team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["member"] });
  const Doc = actor.from({
    title: Schema.string(),
    status: Schema.string(),
    org: Schema.ref(Org),
  })
    .roles({ member: ["org.teams.members.user.actor", "=", "$actor"] })
    .rules({ read: ["member"] });
  const rolesApp = actor.build({
    user: User,
    org: Org,
    team: Team,
    member: Member,
    project: Project,
    issue: Issue,
    note: Note,
    doc: Doc,
  });
  const issues = rolesApp.query(async (db) => {
    const rows = await db.issues.where({ status: "open" });
    return rows.map((row) => row._id).sort();
  });
  const notes = rolesApp.query(async (db) => {
    const rows = await db.notes.where({ status: "open" });
    return rows.map((row) => row._id).sort();
  });
  const docs = rolesApp.query(async (db) => {
    const rows = await db.docs.where({ status: "open" });
    return rows.map((row) => row._id).sort();
  });
  const server = new TripleServer({
    app: rolesApp,
    queries: defineRegistry({
      [issues.hash]: issues,
      [notes.hash]: notes,
      [docs.hash]: docs,
    }),
  });
  const tx = server.transaction();
  tx.edit(rolesApp.$actor, "$actor_a").isAdmin = false;
  tx.edit(rolesApp.$actor, "$actor_out").isAdmin = false;
  tx.edit(User, "user_a").name = "Ada";
  tx.edit(User, "user_a").actor = { _id: "$actor_a" };
  tx.edit(User, "user_out").name = "Out";
  tx.edit(User, "user_out").actor = { _id: "$actor_out" };
  for (const index of [0, 1, 2]) {
    tx.edit(Org, `org_${index}`).name = `Org ${index}`;
    tx.edit(Team, `team_${index}`).name = `Team ${index}`;
    tx.edit(Team, `team_${index}`).org = { _id: `org_${index}` };
    tx.edit(Project, `project_${index}`).name = `Project ${index}`;
    tx.edit(Project, `project_${index}`).team = { _id: `team_${index}` };
    const issue = tx.edit(Issue, `issue_${index}`);
    issue.title = `Issue ${index}`;
    issue.status = "open";
    issue.team = { _id: `team_${index}` };
    const note = tx.edit(Note, `note_${index}`);
    note.title = `Note ${index}`;
    note.status = "open";
    note.project = { _id: `project_${index}` };
    const doc = tx.edit(Doc, `doc_${index}`);
    doc.title = `Doc ${index}`;
    doc.status = "open";
    doc.org = { _id: `org_${index}` };
  }
  tx.edit(Member, "member_a0").team = { _id: "team_0" };
  tx.edit(Member, "member_a0").user = { _id: "user_a" };
  tx.edit(Member, "member_a1").team = { _id: "team_1" };
  tx.edit(Member, "member_a1").user = { _id: "user_a" };
  server.commit(tx);

  const request = (query: { hash: string }) => ({
    kind: "fn" as const,
    schema: rolesApp.schema.hash,
    hash: query.hash,
    args: {},
    watch: true,
  });
  const watched = await server.functions.watch(request(issues), "$actor_a");
  check(
    "a caller in two teams sees both teams' issues",
    JSON.stringify(watched.result) === JSON.stringify(["issue_0", "issue_1"]),
    JSON.stringify(watched.result),
  );
  const notesResult = await server.functions.run(
    { kind: "fn", schema: rolesApp.schema.hash, hash: notes.hash, args: {} },
    "$actor_a",
  );
  check(
    "a deeper path sees both teams' notes",
    JSON.stringify(notesResult.result) === JSON.stringify(["note_0", "note_1"]),
    JSON.stringify(notesResult.result),
  );
  const docsResult = await server.functions.run(
    { kind: "fn", schema: rolesApp.schema.hash, hash: docs.hash, args: {} },
    "$actor_a",
  );
  check(
    "a second many-hop sees both orgs' docs",
    JSON.stringify(docsResult.result) === JSON.stringify(["doc_0", "doc_1"]),
    JSON.stringify(docsResult.result),
  );
  const hidden = await server.functions.run(
    { kind: "fn", schema: rolesApp.schema.hash, hash: issues.hash, args: {} },
    "$actor_out",
  );
  check("a third team stays hidden", JSON.stringify(hidden.result) === "[]", JSON.stringify(hidden.result));

  const heard: unknown[] = [];
  server.functions.attach("$actor_a", (message) => {
    if (message.result !== undefined) heard.push(message.result);
  });
  const drop = server.transaction();
  drop.delete("member_a1");
  server.commit(drop);
  await server.functions.idle();
  check(
    "removing a membership drops that team's issues",
    heard.some((result) => JSON.stringify(result) === JSON.stringify(["issue_0"])),
    JSON.stringify(heard),
  );
  const notesAfter = await server.functions.run(
    { kind: "fn", schema: rolesApp.schema.hash, hash: notes.hash, args: {} },
    "$actor_a",
  );
  check(
    "removing a membership drops the deeper path too",
    JSON.stringify(notesAfter.result) === JSON.stringify(["note_0"]),
    JSON.stringify(notesAfter.result),
  );
  const docsAfter = await server.functions.run(
    { kind: "fn", schema: rolesApp.schema.hash, hash: docs.hash, args: {} },
    "$actor_a",
  );
  check(
    "removing a membership drops the second many-hop too",
    JSON.stringify(docsAfter.result) === JSON.stringify(["doc_0"]),
    JSON.stringify(docsAfter.result),
  );
}

async function testFirstPaint(): Promise<void> {
  const parsed = readSetFromCovered(
    ["ea\u0000issue_a1\u0000issue/status", "rg\u0000issue/updatedAt\u0000\u000010\u000020\u0000"],
    true,
  );
  check(
    "a range key is restored as a range",
    parsed.ranges.length === 1 &&
      parsed.ranges[0]?.predicate === "issue/updatedAt" &&
      parsed.ranges[0]?.gte === "10" &&
      parsed.ranges[0]?.lt === "20" &&
      parsed.ranges[0]?.gt === undefined &&
      parsed.ranges[0]?.lte === undefined &&
      parsed.widened === true,
  );
  check(
    "a point key stays a point",
    parsed.keys.has("ea\u0000issue_a1\u0000issue/status") && parsed.keys.size === 1,
  );
  check(
    "covered keys round-trip",
    JSON.stringify(coveredKeys(parsed)) ===
      JSON.stringify(["ea\u0000issue_a1\u0000issue/status", "rg\u0000issue/updatedAt\u0000\u000010\u000020\u0000"].sort()),
  );

  let runs = 0;
  const counted = app.query(async (db, { actor }) => {
    runs++;
    const open = await db.issues.where({ owner: actor?._id, status: Query.not("done") });
    return open.length;
  });
  const server = serverFor({
    registry: defineRegistry({
      [counted.hash]: counted,
      [inWindow.hash]: inWindow,
    }),
  });
  seed(server);

  const held = { fn: false, write: false };
  const fnWaiters: (() => void)[] = [];
  const writeWaiters: (() => void)[] = [];
  const client = new TripleClient({
    app,
    actor: "user_a",
    transport: {
      transact: async (message) => {
        if (held.write) await new Promise<void>((resolve) => writeWaiters.push(resolve));
        return server.transact(message, "user_a");
      },
      broadcast: async () => {},
      fn: async (message) => {
        if (held.fn) await new Promise<void>((resolve) => fnWaiters.push(resolve));
        return message.watch
          ? server.functions.watch(message, "user_a")
          : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });

  const cold = client.watch(counted);
  await cold.ready;
  check(
    "a cold watch paints the server result",
    cold.status === "confirmed" && cold.data === 2,
    `${cold.status} ${String(cold.data)} ${cold.error?.message ?? ""}`,
  );
  check("a cold watch does not re-run on the client", runs === 1, String(runs));
  check(
    "the server triples are stored",
    cold.facts.length > 0 && client.snapshot().some((triple) => triple[0] === "issue_a1"),
    String(cold.facts.length),
  );
  check(
    "the stored cover rebuilds the same keys",
    JSON.stringify(coveredKeys(readSetFromCovered(cold.syncedKeys))) === JSON.stringify([...cold.syncedKeys].sort()),
  );

  const beforeSecond = runs;
  held.fn = true;
  const second = client.watch(counted);
  await second.ready;
  check(
    "a covered watch still answers locally",
    second.status === "local" && second.data === 2,
    `${second.status} ${String(second.data)}`,
  );
  check("that local answer is one execution", runs === beforeSecond + 1, String(runs));
  held.fn = false;
  for (const release of fnWaiters.splice(0)) release();
  for (let i = 0; i < 40 && second.status !== "confirmed"; i++) await Promise.resolve();
  check("the second watch then paints the server result", second.status === "confirmed" && second.data === 2);
  check("painting the second watch does not re-run", runs === beforeSecond + 1, String(runs));

  held.write = true;
  const closing = client.transact((tx) => {
    tx.edit(Issue, "issue_a1").status = "done";
  });
  await flush();
  check("a painted watch applies a later optimistic write", cold.data === 1 && second.data === 1, `${cold.data} ${second.data}`);
  check("the optimistic result stays local", cold.status === "local" && second.status === "local", `${cold.status} ${second.status}`);
  for (const release of writeWaiters.splice(0)) release();
  held.write = false;
  await closing;
  await flush();
  check("the ack keeps the optimistic count", cold.data === 1 && second.data === 1, `${cold.status} ${cold.data} ${second.data}`);

  const titled = new TripleClient({
    app,
    actor: "user_a",
    transport: {
      transact: async (message) => {
        if (held.write) await new Promise<void>((resolve) => writeWaiters.push(resolve));
        return { kind: "reject" as const, mutationId: message.mutationId, reason: "no" };
      },
      broadcast: async () => {},
      fn: async (message) => {
        if (held.fn) await new Promise<void>((resolve) => fnWaiters.push(resolve));
        return message.watch
          ? server.functions.watch(message, "user_a")
          : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });
  held.fn = true;
  held.write = true;
  const beforeTitle = runs;
  const titleWatch = titled.watch(counted);
  const titleWrite = titled.transact((tx) => {
    tx.edit(Issue, "issue_a1").title = "Renamed";
  });
  await flush();
  held.fn = false;
  for (const release of fnWaiters.splice(0)) release();
  await titleWatch.ready;
  check(
    "a title write does not force the first re-run",
    titleWatch.status === "confirmed" && titleWatch.data === 1 && runs === beforeTitle,
    `${titleWatch.status} ${String(titleWatch.data)} runs ${runs} before ${beforeTitle}`,
  );
  held.write = false;
  for (const release of writeWaiters.splice(0)) release();
  await catches(titleWrite);

  const overlapping = new TripleClient({
    app,
    actor: "user_a",
    transport: {
      transact: async () => new Promise(() => {}),
      broadcast: async () => {},
      fn: async (message) => {
        if (held.fn) await new Promise<void>((resolve) => fnWaiters.push(resolve));
        return message.watch
          ? server.functions.watch(message, "user_a")
          : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });
  const warmed = overlapping.watch(counted);
  await warmed.ready;
  held.fn = true;
  const during = overlapping.watch(counted);
  await during.ready;
  check("the in-flight watch is local", during.status === "local" && during.data === 1, `${during.status} ${during.data}`);
  const stuck = overlapping.transact((tx) => {
    tx.edit(Issue, "issue_a3").status = "done";
  });
  await flush();
  check("the optimistic write lands before the server", during.data === 0, String(during.data));
  const afterOptimistic = runs;
  held.fn = false;
  for (const release of fnWaiters.splice(0)) release();
  for (let i = 0; i < 40 && runs === afterOptimistic; i++) await Promise.resolve();
  await flush();
  check(
    "a pending status write keeps the local re-run",
    during.status === "local" && during.data === 0 && runs > afterOptimistic,
    `${during.status} ${String(during.data)} runs ${runs} after ${afterOptimistic}`,
  );
  void stuck;

  const ranged = client.watch(inWindow);
  await ranged.ready;
  check(
    "a range watch paints the server rows",
    ranged.status === "confirmed" && JSON.stringify(ranged.data) === JSON.stringify(["issue_a2", "issue_b1"]),
    `${ranged.status} ${JSON.stringify(ranged.data)}`,
  );
  check(
    "the range key was restored",
    (ranged.readSet()?.ranges.length ?? 0) > 0 &&
      JSON.stringify(coveredKeys(readSetFromCovered(ranged.syncedKeys))) === JSON.stringify([...ranged.syncedKeys].sort()),
  );
  held.write = true;
  const moving = client.transact((tx) => {
    tx.edit(Issue, "issue_a1").updatedAt = 15;
  });
  await flush();
  check(
    "a painted range watch sees a local write",
    ranged.status === "local" && JSON.stringify(ranged.data) === JSON.stringify(["issue_a1", "issue_a2", "issue_b1"]),
    `${ranged.status} ${JSON.stringify(ranged.data)}`,
  );
  held.write = false;
  for (const release of writeWaiters.splice(0)) release();
  await moving;
  await flush();
  check(
    "the range ack keeps the new window",
    JSON.stringify(ranged.data) === JSON.stringify(["issue_a1", "issue_a2", "issue_b1"]),
    `${ranged.status} ${JSON.stringify(ranged.data)}`,
  );

  cold.close();
  second.close();
  ranged.close();
  titleWatch.close();
  warmed.close();
  during.close();
  client.disconnect();
  titled.disconnect();
  overlapping.disconnect();
}

async function testGrace(server: TripleServer): Promise<void> {
  let blocked = false;
  const waiters: (() => void)[] = [];
  const client = new TripleClient({
    app,
    actor: "user_a",
    fnGraceMs: 40,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => {
        if (blocked) await new Promise<void>((resolve) => waiters.push(resolve));
        return server.functions.watch(message, "user_a");
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });
  const a = client.watch(openCount);
  const b = client.watch(openCount);
  await a.ready;
  await b.ready;
  a.close();
  await flush();
  check("one watch still holds the triples", b.data === 2);
  b.close();
  blocked = true;
  const during = client.watch(openCount);
  await during.ready;
  check(
    "a re-watch inside the grace period is still local",
    during.status === "local" && during.data === 2,
    `${during.status} ${String(during.data)}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const after = client.watch(openCount);
  for (let i = 0; i < 40 && after.status === "loading"; i++) await Promise.resolve();
  check("after the grace period the data is gone", after.status === "provisional" && after.data === undefined, after.status);
  blocked = false;
  for (const release of waiters) release();
  during.close();
  after.close();
  client.disconnect();
}

async function testWarm(server: TripleServer): Promise<void> {
  let calls = 0;
  let gate: (() => void) | undefined;
  let warmDone: () => void = () => {};
  const warmed = new Promise<void>((resolve) => {
    warmDone = resolve;
  });
  const persistence = memoryPersistence();
  const transport: Transport = {
    transact: async (message) => server.transact(message, "user_a"),
    broadcast: async () => {},
    fn: async (message) => {
      calls++;
      if (calls > 1) {
        await new Promise<void>((resolve) => {
          gate = resolve;
        });
      }
      const result = await server.functions.watch(message, "user_a");
      if (calls === 1) warmDone();
      return result;
    },
    fnUnwatch: async (message) => {
      server.functions.unwatch(message, "user_a");
    },
    stream: () => () => {},
  };
  const client = new TripleClient({
    app,
    actor: "user_a",
    transport,
    persistence,
  });
  const appWatch = client.watch(openCount);
  await warmed;
  await flush();
  const live = client.watch(openCount);
  await live.ready;
  check(
    "an app-level watch is local on the next watch",
    appWatch.data === 2 && live.status === "local" && live.data === 2,
    `${live.status} ${String(live.data)}`,
  );
  gate?.();
  for (let i = 0; i < 40 && !(persistence.snapshot()?.triples.length); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  check("the flush wrote the watched triples", (persistence.snapshot()?.triples.length ?? 0) > 0);
  client.disconnect();

  let since: number | undefined;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const restored = new TripleClient({
    app,
    actor: "user_a",
    persistence,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => {
        since = message.since;
        await held;
        return server.functions.watch(message, "user_a");
      },
      fnUnwatch: async () => {},
      stream: () => () => {},
    },
  });
  const again = restored.watch(openCount);
  await again.ready;
  check(
    "a restarted client answers locally and sends its cursor",
    again.status === "local" && again.data === 2 && since !== undefined,
    `${again.status} since=${String(since)}`,
  );
  release();
  again.close();
  restored.disconnect();
}

/**
 * A list result's patch is several splices: a row leaving the top of a board
 * while another comes in at the bottom is two small ones, not every row in
 * between. Random edits: the patch always rebuilds the new list.
 */
function testResultSplices(): void {
  console.log("\nA list result's patch: the rows that changed, wherever they are");
  const board = Array.from({ length: 50 }, (_, index) => `row ${index}`);
  const next = board.slice();
  next.splice(3, 1);
  next.push("new row");
  const splices = resultSplices(board, next);
  check("a row out at the top and one in at the bottom are two splices", JSON.stringify(splices) === JSON.stringify([{ at: 3, remove: 1, insert: 0 }, { at: 50, remove: 0, insert: 1 }]), JSON.stringify(splices));
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let wrong = 0;
  for (let trial = 0; trial < 5000; trial++) {
    const before = Array.from({ length: Math.floor(random() * 60) }, (_, index) => `r${index}`);
    const after = before.slice();
    for (let edit = Math.floor(random() * 10); edit > 0; edit--) {
      const roll = random();
      if (roll < 0.33 && after.length > 0) after.splice(Math.floor(random() * after.length), 1);
      else if (roll < 0.66) after.splice(Math.floor(random() * (after.length + 1)), 0, `new ${trial} ${edit}`);
      else if (after.length > 0) after[Math.floor(random() * after.length)] = `changed ${trial} ${edit}`;
    }
    const found = resultSplices(before, after);
    if (!found) continue;
    let shift = 0;
    const patch = found.map((splice) => {
      const from = splice.at + shift;
      shift += splice.insert - splice.remove;
      return { at: splice.at, remove: splice.remove, insert: after.slice(from, from + splice.insert) };
    });
    if (JSON.stringify(applyResultPatch(before, patch)) !== JSON.stringify(after)) wrong++;
  }
  check("5,000 random edits: every patch rebuilds the new list", wrong === 0, `${wrong} wrong`);
}

async function testSchemaChange(): Promise<void> {
  const Evolved = Schema.configure();
  const Who = Evolved.from({ name: Schema.string() });
  const Item = Evolved.from({
    title: Schema.string(),
    status: Schema.oneOf("open", "done"),
    owner: Schema.ref(Who),
    priority: Schema.number().optional(),
  });
  const evolved = Evolved.build({ who: Who, item: Item });
  const store = memoryPersistence({
    schema: "00000000",
    triples: [
      ["item_1", "item/title", "Keep"],
      ["item_1", "item/status", "open"],
      ["item_1", "item/status", "draft"],
      ["item_1", "item/notes", "old notes"],
      ["item_1", "item/owner", { _id: "who_1" }],
      ["item_1", "item/owner", "who_1"],
      ["item_2", "item/title", "Also"],
    ],
    outbox: [],
    cursors: [["q", 3]],
    covered: ["q"],
  });
  const client = new TripleClient({
    app: evolved,
    persistence: store,
    transport: {
      transact: async () => {
        throw new Error("no transact");
      },
      broadcast: async () => {},
      stream: () => () => {},
    },
  });
  await client.ready;
  const has = (subject: string, predicate: string, value: unknown) =>
    client.snapshot().some((triple) => triple[0] === subject && triple[1] === predicate && JSON.stringify(triple[2]) === JSON.stringify(value));
  check(
    "a field added keeps the old triples",
    has("item_1", "item/title", "Keep") && has("item_2", "item/title", "Also") && has("item_1", "item/owner", { _id: "who_1" }),
  );
  check("a field removed drops only those triples", !has("item_1", "item/notes", "old notes") && has("item_1", "item/title", "Keep"));
  check("an enum narrowed drops invalid values", has("item_1", "item/status", "open") && !has("item_1", "item/status", "draft"));
  check("a ref field drops a value that is not a ref", !has("item_1", "item/owner", "who_1"));
  await settled(() => {
    const snap = store.snapshot();
    return snap?.schema === evolved.schema.hash && snap.cursors.length === 0 && snap.covered.length === 0;
  });
  const snap = store.snapshot()!;
  check(
    "the rewritten cache is the kept triples, with empty cursors",
    snap.epoch === undefined &&
      snap.cursors.length === 0 &&
      snap.covered.length === 0 &&
      snap.triples.length === 4,
    `triples=${snap.triples.length} cursors=${snap.cursors.length}`,
  );
  client.disconnect();
}

async function testUnreadableResync(): Promise<void> {
  const server = guardedServer();
  seedGuarded(server);
  let releaseNet: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseNet = resolve;
  });
  const seen: { since?: number }[] = [];
  const cache = memoryPersistence({
    schema: "00000000",
    epoch: 4,
    triples: [
      // The owner's actor link, so the local run can match `owner: { actor }`.
      ["user_a", "user/actor", { _id: ACTOR_A }],
      ["user_b", "user/actor", { _id: ACTOR_B }],
      ["issue_a1", "issue/title", "Ship it"],
      ["issue_a1", "issue/status", "open"],
      ["issue_a1", "issue/owner", { _id: "user_a" }],
      ["issue_b1", "issue/title", "Bea's"],
      ["issue_b1", "issue/status", "open"],
      ["issue_b1", "issue/owner", { _id: "user_b" }],
    ],
    outbox: [],
    cursors: [["old", 9]],
    covered: ["old"],
  });
  const reader = new TripleClient({
    app: guardedApp,
    actor: ACTOR_A,
    persistence: cache,
    transport: {
      transact: async (message) => server.transact(message, ACTOR_A),
      broadcast: async () => {},
      fn: async (message) => {
        seen.push(message);
        await gate;
        return server.functions.watch(message, ACTOR_A);
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, ACTOR_A);
      },
      stream: () => () => {},
    },
  });
  await reader.ready;
  check(
    "kept triples are in memory before the server answers",
    reader.snapshot().some((triple) => triple[0] === "issue_a1") &&
      reader.snapshot().some((triple) => triple[0] === "issue_b1"),
  );
  const live = reader.watch(guardedOpenForMe);
  await settled(() => live.data !== undefined && seen.length === 1);
  const painted = live.data as { title: string }[] | undefined;
  check(
    "a watch paints the kept rows before the resync",
    live.status === "provisional" && Array.isArray(painted) && painted.length === 1 && painted[0]?.title === "Ship it",
    `${live.status} ${JSON.stringify(live.data)}`,
  );
  check("the resync request has no cursor", seen[0]?.since === undefined, JSON.stringify(seen[0]));
  releaseNet();
  await live.ready;
  const after = reader.snapshot();
  check(
    "after a resync a row the user can't read anymore is removed",
    !after.some((triple) => triple[0] === "issue_b1") &&
      after.some((triple) => triple[0] === "issue_a1") &&
      server.storage.match(["issue_b1", "issue/title", "Bea's"]).length === 1,
    after.filter((triple) => triple[0] === "issue_b1" || triple[0] === "issue_a1").map((triple) => triple.join(" ")).join(" | "),
  );
  live.close();
  reader.disconnect();
}

async function settled(ready: () => boolean): Promise<void> {
  for (let i = 0; i < 40 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

async function testPersistence(server: TripleServer): Promise<void> {
  const predicate = Object.keys(schema.flat)[0]!;
  const store = memoryPersistence();
  const client = new TripleClient({
    app,
    actor: "user_a",
    fnGraceMs: 30,
    persistence: store,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => server.functions.watch(message, "user_a"),
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: () => () => {},
    },
  });
  const live = client.watch(openCount);
  await live.ready;
  await settled(() => (store.snapshot()?.triples.length ?? 0) > 0);
  const synced = store.snapshot()!;
  check("a flush puts each synced triple once", store.lastBatch?.putTriples.length === synced.triples.length && store.lastBatch.replaceTriples !== true);
  const before = synced.triples.length;
  live.close();
  await settled(() => store.snapshot()?.triples.length === 0);
  check(
    "closing the last watch deletes those triples",
    store.lastBatch?.putTriples.length === 0 &&
      (store.lastBatch?.deleteTripleKeys.length ?? 0) >= before &&
      store.snapshot()?.triples.length === 0,
    `puts=${store.lastBatch?.putTriples.length} deletes=${store.lastBatch?.deleteTripleKeys.length}`,
  );
  client.disconnect();

  const carried = {
    mutationId: "m-carry",
    operations: [] as [],
    delta: { added: [] as [], removed: [] as [] },
    call: { hash: "abc@deadbeef", args: { id: "issue_a1" }, seed: { now: 42, nonce: "abc12345" } },
  };
  const dropped = {
    mutationId: "m-drop",
    operations: [{ op: "set" as const, subject: "issue_a1", predicate: "Missing/field", value: "x" }],
    delta: { added: [] as [], removed: [] as [] },
  };
  const mismatched = memoryPersistence({
    schema: "00000000",
    epoch: 4,
    triples: [["issue_a1", "issue/title", "stale"]],
    outbox: [carried, dropped],
    cursors: [["watch", 3]],
    covered: ["watch"],
  });
  const rejected: string[] = [];
  const moved = new TripleClient({
    app,
    actor: "user_a",
    persistence: mismatched,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      stream: () => () => {},
    },
  });
  moved.onRejected((id) => rejected.push(id));
  await moved.ready;
  check("a schema change carries the outbox entry that still compiles", moved.outboxCount === 1, String(moved.outboxCount));
  check("a schema change reports the entry that does not", rejected.includes("m-drop"), rejected.join(","));
  await settled(() => mismatched.snapshot()?.schema === schema.hash && mismatched.snapshot()?.triples.length === 1);
  const rewritten = mismatched.snapshot()!;
  check(
    "a schema change keeps a triple whose field still validates",
    rewritten.triples.length === 1 &&
      rewritten.triples[0]?.[0] === "issue_a1" &&
      rewritten.triples[0]?.[1] === "issue/title" &&
      rewritten.triples[0]?.[2] === "stale",
  );
  check(
    "a schema change clears cursors and covered keys and keeps the carried call",
    rewritten.epoch === undefined &&
      rewritten.cursors.length === 0 &&
      rewritten.covered.length === 0 &&
      rewritten.outbox.length === 1 &&
      rewritten.outbox[0]?.call?.seed.nonce === "abc12345",
  );
  check("the kept triple is visible before any resync", moved.snapshot().some((triple) => triple[2] === "stale"));
  moved.disconnect();

  testResultSplices();
  await testSchemaChange();
  await testUnreadableResync();

  const seeds: { now: number; nonce: string }[] = [];
  const replayed = memoryPersistence({
    schema: schema.hash,
    epoch: 1,
    triples: [],
    cursors: [],
    covered: [],
    outbox: [carried],
  });
  const restored = new TripleClient({
    app,
    actor: "user_a",
    persistence: replayed,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      mutate: async (message) => {
        seeds.push(message.seed);
        return {
          kind: "ack",
          mutationId: message.mutationId,
          version: 2,
          delta: { added: [], removed: [] },
          result: message.seed.now,
        };
      },
      stream: () => () => {},
    },
  });
  await restored.ready;
  check("hydrate restores the queued call before anything is sent", restored.outboxCount === 1 && seeds.length === 0);
  restored.connect();
  await settled(() => seeds.length === 1);
  check(
    "a reload replays the outbox with the same seed",
    seeds[0]?.now === 42 && seeds[0]?.nonce === "abc12345",
    JSON.stringify(seeds[0]),
  );
  restored.disconnect();

  const gated = memoryPersistence({
    schema: schema.hash,
    triples: [],
    outbox: [],
    cursors: [],
    covered: [],
  });
  const load = gated.load.bind(gated);
  let releaseLoad: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  gated.load = () => gate.then(() => load());
  let settledWrite = false;
  const waiting = new TripleClient({
    app,
    actor: "user_a",
    persistence: gated,
    transport: {
      transact: async () => {
        throw new Error("offline");
      },
      broadcast: async () => {},
      stream: () => () => {},
    },
  });
  const queued = waiting.transact((tx) => {
    tx.edit(Issue, "issue_a1").status = "done";
  });
  void queued.then(() => {
    settledWrite = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  check("a mutation waits until the cache has loaded", settledWrite === false);
  releaseLoad();
  const outcome = await queued;
  check("the mutation is queued once ready", outcome === "queued" && waiting.outboxCount === 1, `${outcome} ${waiting.outboxCount}`);
  waiting.disconnect();

  let deliver: (message: { kind: "hello"; epoch: number; version: number; schema: string }) => void = () => {};
  const epochStore = memoryPersistence({
    schema: schema.hash,
    epoch: 1,
    triples: [["issue_a1", predicate, "kept"]],
    outbox: [{ mutationId: "m-keep", operations: [{ op: "delete", subject: "issue_a1" }], delta: { added: [], removed: [] } }],
    cursors: [["watch", 5]],
    covered: ["watch"],
  });
  const epochClient = new TripleClient({
    app,
    actor: "user_a",
    persistence: epochStore,
    transport: {
      transact: () => new Promise(() => {}),
      broadcast: async () => {},
      stream: (onMessage) => {
        deliver = onMessage as typeof deliver;
        return () => {};
      },
    },
  });
  await epochClient.ready;
  epochClient.connect();
  deliver({ kind: "hello", epoch: 2, version: 6, schema: schema.hash });
  await settled(() => epochStore.snapshot()?.triples.length === 0 && epochStore.snapshot()?.epoch === 2);
  const afterEpoch = epochStore.snapshot()!;
  check(
    "a new epoch drops the stored triples and keeps the outbox",
    afterEpoch.triples.length === 0 && afterEpoch.outbox.length === 1 && afterEpoch.outbox[0]?.mutationId === "m-keep",
    `triples=${afterEpoch.triples.length} outbox=${afterEpoch.outbox.length}`,
  );
  epochClient.disconnect();

  // The package export map hides auto.d.ts, so the import has no types.
  // @ts-expect-error fake-indexeddb/auto has no exported types
  await import("fake-indexeddb/auto");
  const idb = indexedDbPersistence({ name: `triple-test-${Math.random().toString(16).slice(2)}` });
  await idb.write({
    meta: { schema: schema.hash, epoch: 1 },
    putTriples: [
      ["issue_a1", predicate, "one"],
      ["issue_a2", predicate, "two"],
    ],
    deleteTripleKeys: [],
    outbox: [carried],
    cursors: [["watch", 3]],
    covered: ["watch"],
  });
  await idb.write({
    meta: { schema: schema.hash, epoch: 2 },
    putTriples: [["issue_a3", predicate, "three"]],
    deleteTripleKeys: [tripleKey(["issue_a2", predicate, "two"])],
  });
  const loaded = await idb.load();
  const ids = (loaded?.triples ?? []).map((triple) => triple[0]).sort();
  check(
    "IndexedDB applies puts and deletes in one flush",
    ids.join(",") === "issue_a1,issue_a3" &&
      loaded?.epoch === 2 &&
      loaded.outbox[0]?.call?.seed.nonce === "abc12345" &&
      loaded.cursors[0]?.[1] === 3,
    ids.join(","),
  );
}

async function testReconnect(server: TripleServer): Promise<void> {
  const seen: FnResultMessage[] = [];
  const requests: { since?: number; resume?: boolean }[] = [];
  const client = new TripleClient({
    app,
    actor: "user_a",
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => {
        requests.push({ since: message.since, resume: message.resume });
        const result = message.watch
          ? await server.functions.watch(message, "user_a")
          : await server.functions.run(message, "user_a");
        seen.push(result);
        return result;
      },
      fnUnwatch: async (message) => {
        server.functions.unwatch(message, "user_a");
      },
      stream: (onMessage) => {
        onMessage({
          kind: "hello",
          epoch: server.epoch,
          version: server.storage.version,
          schema: schema.hash,
          compatible: [schema.hash],
        });
        return () => {};
      },
    },
  });
  const live = client.watch(openCount);
  await live.ready;
  check("the first sync sends the whole read set", seen[0]?.reset === true && (seen[0]?.triples?.length ?? 0) > 0);

  const flip = (status: string) => {
    const tx = server.transaction();
    tx.edit(Issue, "issue_a1").status = status;
    server.commit(tx);
  };
  flip("done");
  await settle(server);
  const before = requests.length;
  client.disconnect();
  client.connect();
  await flush();
  check(
    "reconnect sends the cursor",
    requests.length > before && requests.at(-1)?.since !== undefined && requests.at(-1)?.resume === true,
    JSON.stringify(requests.at(-1)),
  );
  for (let i = 0; i < 40 && live.data !== 1; i++) await Promise.resolve();
  check("a cursor inside the window is a diff", seen.at(-1)?.reset === false, JSON.stringify(seen.at(-1)?.reset));
  check("the diff updates the local result", live.data === 1, String(live.data));

  let status = "done";
  for (let i = 0; i < 8; i++) {
    status = status === "done" ? "open" : "done";
    flip(status);
    await settle(server);
  }
  await live.refresh();
  await flush();
  check("a cursor past the retained window resets", seen.at(-1)?.reset === true, String(seen.at(-1)?.reset));
  check("the reset lands on the current result", live.data === (status === "done" ? 1 : 2), String(live.data));
  live.close();
  client.disconnect();
}

await main();
