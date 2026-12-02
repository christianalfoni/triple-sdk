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
import { TripleClient, type Transport } from "../sdk/client/index.ts";
import { definePolicy } from "../sdk/server/policy.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import {
  FnQueryError,
  defineRegistry,
  overlapsReadSet,
  query,
  type SealedReadSet,
} from "../sdk/shared/fnquery.ts";
import { MemoryStorage, type StorageAdapter } from "../sdk/shared/storage.ts";
import type { Ref } from "../sdk/shared/types.ts";
import { renderRegistry, transformQueryModule } from "../sdk/fn/extract.ts";
import { policy as demoPolicy } from "./server/policy.ts";
import { seed as demoSeed } from "./server/seed.ts";
import { Todo, schema as demoSchema } from "./shared/schema.ts";
import { Issue, User, schema } from "./fn/schema.ts";
import { openForMe } from "./fn/queries.ts";

const me: Ref = { id: "user_a" };

const openCount = query(async (db, args: { me: Ref }) => {
  const issues = await db.find(Issue, { owner: args.me });
  return issues.filter((issue) => issue.status !== "done").length;
});

const inWindow = query(async (db) => {
  const issues = await db.find(Issue, { updatedAt: { gte: 10, lt: 20 } });
  return issues.map((issue) => issue.id).sort();
});

const statusOf = query(async (db, args: { id: string }) => {
  const issue = await db.get(Issue, args.id);
  return issue ? issue.status : null;
});

const ownerNames = query(async (db, args: { me: Ref }) => {
  const issues = await db.find(Issue, { owner: args.me });
  const names: string[] = [];
  for (const issue of issues) {
    if (issue.status === "done") continue;
    const owner = await db.follow(Issue, issue, "owner");
    if (owner) names.push(owner.name);
  }
  return names;
});

const Policy = definePolicy({ actor: User });
const policy = Policy.build(schema, {
  user: Policy.from(User, {
    read: () => true,
    create: () => true,
    update: () => true,
    delete: () => true,
  }),
  issue: Policy.from(Issue, {
    fields: { owner: true },
    read: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
    create: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
    update: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
    delete: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
  }),
});

function serverFor(options: {
  storage?: StorageAdapter;
  withPolicy?: boolean;
  limits?: { maxReads?: number; maxMs?: number; maxKeys?: number };
  registry?: ReturnType<typeof defineRegistry>;
}): TripleServer {
  return new TripleServer({
    schema,
    storage: options.storage,
    ...(options.withPolicy ? { policy } : {}),
    queries: options.registry ?? defineRegistry({
      [openForMe.hash]: openForMe,
      [openCount.hash]: openCount,
      [inWindow.hash]: inWindow,
      [statusOf.hash]: statusOf,
      [ownerNames.hash]: ownerNames,
    }),
    ...(options.limits ? { fnLimits: options.limits } : {}),
  });
}

function seed(server: TripleServer): void {
  const tx = server.transaction();
  tx.edit(User, "user_a").name = "Ada";
  tx.edit(User, "user_b").name = "Bea";
  const rows: [string, string, string, string, number][] = [
    ["issue_a1", "user_a", "Ship it", "open", 5],
    ["issue_a2", "user_a", "Wait", "done", 15],
    ["issue_a3", "user_a", "Later", "open", 50],
    ["issue_b1", "user_b", "Bea's", "open", 12],
  ];
  for (const [id, owner, title, status, updatedAt] of rows) {
    const issue = tx.edit(Issue, id);
    issue.title = title;
    issue.status = status;
    issue.owner = { id: owner };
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
  await testLimits();
  await testAccess();
  await testDemoPolicy();
  await testShare();
  await testClient();
  await testSqliteAgrees();
  await testExtract();
  console.log("\nfunction queries: all checks passed");
}

async function testReads(): Promise<void> {
  const server = serverFor({});
  seed(server);
  const count = await server.functions.run(req(openCount.hash, { me }), "user_a");
  check("open count", count.result === 2, JSON.stringify(count.result));

  const projected = await server.functions.run(req(openForMe.hash, { me }), "user_a");
  check(
    "projection drops done issues",
    JSON.stringify(projected.result) === JSON.stringify([
      { id: "issue_a1", title: "Ship it" },
      { id: "issue_a3", title: "Later" },
    ]),
    JSON.stringify(projected.result),
  );

  const watched = await server.functions.watch(req(openCount.hash, { me }, true), "user_a");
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

  const names = await server.functions.run(req(ownerNames.hash, { me }), "user_a");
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
  const watched = await server.functions.watch(req(openCount.hash, { me }, true), "user_a");
  check("read set widened past the key budget", watched.widened === true, JSON.stringify(watched.widened));

  server.functions.resetStats();
  const tx = server.transaction();
  tx.edit(Issue, "issue_b1").status = "done";
  server.commit(tx);
  await settle(server);
  check("widened attribute key wakes on another entity", server.functions.stats.runs === 1);
  check("result did not change, so nothing is sent", server.functions.stats.delivered === 0);

  server.functions.resetStats();
  const note = server.transaction();
  note.edit(Issue, "issue_a1").note = "nope";
  server.commit(note);
  await settle(server);
  check("widening stays on the attributes that were read", server.functions.stats.runs === 0);
}

async function testLimits(): Promise<void> {
  const tight = serverFor({ limits: { maxReads: 1 } });
  seed(tight);
  const reads = await catches(tight.functions.run(req(openCount.hash, { me }), "user_a"));
  check("read cap names the limit", reads instanceof FnQueryError && reads.code === "read_limit", reads?.message);

  const clock = serverFor({ limits: { maxMs: 0 } });
  seed(clock);
  const time = await catches(clock.functions.run(req(openCount.hash, { me }), "user_a"));
  check("time cap names the limit", time instanceof FnQueryError && time.code === "time_limit", time?.message);

  const server = serverFor({});
  seed(server);
  const unknown = await catches(
    server.functions.run(req("not-a-registered-hash", { me }), "user_a"),
  );
  check(
    "unknown hash is refused",
    unknown instanceof FnQueryError && unknown.code === "unknown_query" && unknown.message.includes("registered"),
    unknown?.message,
  );

  const injected = await server.functions.run(
    { ...req(openCount.hash, { me }), source: "process.exit(1)" } as never,
    "user_a",
  );
  check("a client-sent source string is ignored", injected.result === 2);
}

async function testAccess(): Promise<void> {
  const server = serverFor({ withPolicy: true });
  seed(server);
  const own = await server.functions.run(req(openCount.hash, { me }), "user_a");
  check("owner sees open issues", own.result === 2);
  const other = await server.functions.run(req(openCount.hash, { me }), "user_b");
  check("someone else sees none of them", other.result === 0, JSON.stringify(other.result));

  const hidden = await server.functions.run(req(statusOf.hash, { id: "issue_a1" }), "user_b");
  check("get past the read rule is null", hidden.result === null);

  server.functions.resetStats();
  const watched = await server.functions.watch(req(openCount.hash, { me }, true), "user_a");
  check("policy does not record unread attributes", watched.result === 2);
  server.functions.resetStats();
  rename("issue_a1", "Still shipping", server);
  await settle(server);
  check("title write stays quiet under policy", server.functions.stats.runs === 0, String(server.functions.stats.runs));
}

async function testDemoPolicy(): Promise<void> {
  const texts = query(async (db) => {
    const todos = await db.find(Todo);
    return todos.map((todo) => todo.text).sort();
  });
  const server = new TripleServer({
    schema: demoSchema,
    policy: demoPolicy,
    queries: defineRegistry({ [texts.hash]: texts }),
  });
  demoSeed(server);
  const result = await server.functions.run(
    { kind: "fn", schema: server.schemaHash, hash: texts.hash, args: {} },
    "user_christian",
  );
  const titles = result.result as string[];
  check("demo policy hides the private todo", !titles.includes("Ada's private todo"), titles.join(" | "));
  check("demo policy keeps the team todo", titles.includes("Decide on the traversal design"));

  const [subject] = server.storage.match([undefined, "todo/text", "Ada's private todo"])[0] ?? [];
  check("private id is in the store", typeof subject === "string");
  const one = query(async (db, args: { id: string }) => db.get(Todo, args.id));
  const server2 = new TripleServer({
    schema: demoSchema,
    policy: demoPolicy,
    queries: defineRegistry({ [one.hash]: one }),
  });
  // The second server has its own storage; re-seed.
  demoSeed(server2);
  const [id] = server2.storage.match([undefined, "todo/text", "Ada's private todo"])[0] ?? [];
  const hidden = await server2.functions.run(
    { kind: "fn", schema: server2.schemaHash, hash: one.hash, args: { id: id! } },
    "user_christian",
  );
  check("demo get of a private todo is null", hidden.result === null);
}

async function testShare(): Promise<void> {
  const open = serverFor({});
  seed(open);
  await open.functions.watch(req(openCount.hash, { me }, true), "user_a");
  await open.functions.watch(req(openCount.hash, { me }, true), "user_b");
  open.functions.resetStats();
  const flip = open.transaction();
  flip.edit(Issue, "issue_a1").status = "done";
  open.commit(flip);
  await settle(open);
  check("no policy: two callers share one re-run", open.functions.stats.runs === 1, String(open.functions.stats.runs));

  const closed = serverFor({ withPolicy: true });
  seed(closed);
  await closed.functions.watch(req(openCount.hash, { me }, true), "user_a");
  await closed.functions.watch(req(openCount.hash, { me }, true), "user_a");
  closed.functions.resetStats();
  const again = closed.transaction();
  again.edit(Issue, "issue_a3").status = "done";
  closed.commit(again);
  await settle(closed);
  check("same actor shares one re-run", closed.functions.stats.runs === 1, String(closed.functions.stats.runs));

  const split = serverFor({ withPolicy: true });
  seed(split);
  await split.functions.watch(req(openCount.hash, { me }, true), "user_a");
  await split.functions.watch(req(openCount.hash, { me }, true), "user_b");
  split.functions.resetStats();
  const third = split.transaction();
  // Owner is the attribute both reads scanned. A status write would not overlap
  // the caller who was filtered out before touching status.
  third.edit(Issue, "issue_a1").owner = { id: "user_b" };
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
    query: async (message) => server.query(message, "user_a"),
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
    deltas: (getSince, onMessage) => {
      const since = getSince();
      return server.subscribe("user_a", onMessage, since > 0 ? since : undefined);
    },
  };
  const client = new TripleClient({ schema, transport });
  const live = client.watch(openCount, { me });
  await live.ready;
  check("client watch is live", live.data === 2, String(live.data));

  const once = await client.run(openForMe, { me });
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

    const server = new TripleServer({ schema, queries: loaded.queryRegistry });
    seed(server);
    const result = await server.functions.run(req(hash, { me }), "user_a");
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

function emptyRead(keys: string[]): SealedReadSet {
  return { keys: new Set(keys), ranges: [], widened: false };
}

async function catches(promise: Promise<unknown>): Promise<FnQueryError | undefined> {
  try {
    await promise;
    return undefined;
  } catch (cause) {
    return cause instanceof FnQueryError ? cause : undefined;
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

await main();
