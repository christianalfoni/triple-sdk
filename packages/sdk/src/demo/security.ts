/**
 * Access-control regressions. Each test names the hole it closes, and fails
 * on the code before the fix.
 *
 *   tsx src/demo/security.ts
 */

import { pathToFileURL } from "node:url";
import * as Y from "yjs";
import { TripleClient, memoryPersistence, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { CallerFacts, accessAllows, rowWriteAllowed } from "../sdk/shared/access.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { FunctionQuery, Query as Fn, defineRegistry, executeFunctionQuery, readsCaller } from "../sdk/shared/fnquery.ts";
import { SchemaMismatchError, type StreamMessage } from "../sdk/shared/protocol.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import { withDelta } from "../sdk/shared/store.ts";
import type { Delta, Id, Ref, Triple } from "../sdk/shared/types.ts";

function check(label: string, ok: boolean, detail?: string): void {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok  ${label}`);
}

/** Issues readable and writable by members of the issue's team. */
function teamApp() {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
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
    .roles({ teammate: ["team.members.user.actor", "=", "$actor"] })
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
  seed.edit(app.$actor, "$actor_bea").isAdmin = false;
  seed.edit(User, "user_bea").name = "Bea";
  seed.edit(User, "user_bea").actor = { _id: "$actor_bea" };
  seed.edit(Team, "team_1").name = "T";
  seed.edit(Member, "member_1").team = { _id: "team_1" };
  seed.edit(Member, "member_1").user = { _id: "user_bea" };
  seed.edit(Issue, "issue_1").title = "Fix login";
  seed.edit(Issue, "issue_1").team = { _id: "team_1" };
  server.commit(seed);

  const write = (text: string) =>
    server.collab(
      { kind: "collab", schema: app.schema.hash, subject: "issue_1", field: "body", update: yUpdate(text) },
      "$actor_bea",
    );
  check("a teammate can write collaborative text", write("a").kind === "collabResult");

  const leave = server.transaction();
  leave.delete("member_1");
  server.commit(leave);
  const fresh = withDelta(server.storage, { added: [], removed: [] });
  const allowed = (store: typeof fresh) =>
    rowWriteAllowed(store, store, Issue, "$actor_bea", "issue_1", "update", ["body"]);
  check("a removed teammate loses the role on the server's own storage", !allowed(server.storage));
  check("…and on a fresh view of it", !allowed(fresh));
  const after = write("b");
  check("a removed teammate cannot write collaborative text", after.kind === "reject", after.kind);

  const rejoin = server.transaction();
  rejoin.edit(Member, "member_2").team = { _id: "team_1" };
  rejoin.edit(Member, "member_2").user = { _id: "user_bea" };
  server.commit(rejoin);
  check("rejoining restores the role", write("c").kind === "collabResult");
}


/**
 * The README's rules: the owner and admins edit an issue, teammates may set
 * its status, teammates see it unless it is a draft, and `notes` is for the
 * owner and admins only. Ada owns issue_1, Bea is on Ada's team, Cy is not.
 */
function issueApp() {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() }, rawWrites: true });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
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
  const Issue = AppSchema.from({
    title: Schema.string(),
    status: Schema.oneOf("draft", "open", "done"),
    notes: Schema.string(),
    owner: Schema.ref(User),
    team: Schema.ref(Team),
  })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
    .rules({
      read: ["owner", "admin", { roles: ["teammate"], where: { status: Fn.not("draft") } }],
      create: ["admin"],
      update: ["owner", "admin"],
      fields: {
        notes: { read: ["owner", "admin"] },
        status: { write: ["owner", "teammate", "admin"] },
      },
    });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });

  const takeOver = app.mutation(async (db, _ctx, args: { id: string; owner: string }) => {
    await db.issues.update(args.id, { owner: { _id: args.owner } });
  });
  const setStatus = app.mutation(async (db, _ctx, args: { id: string; status: "open" | "done" }) => {
    await db.issues.update(args.id, { status: args.status });
  });
  const file = app.mutation(async (db, _ctx, args: { owner: string; team: string }) => {
    const id = await db.issues.create({
      title: "Filed",
      status: "open",
      notes: "",
      owner: { _id: args.owner },
      team: { _id: args.team },
    });
    return id._id;
  });
  const mutations = defineMutations({ [takeOver.hash]: takeOver, [setStatus.hash]: setStatus, [file.hash]: file });
  const teamIssues = app.query(async (db, _ctx, args: { team: string }) =>
    db.issues.where({ team: { _id: args.team } }).select({ title: true, status: true }),
  );
  // Every issue the caller may read, with the owner-only `notes`.
  const allIssues = app.query(async (db) => db.issues.where({ status: ["draft", "open", "done"] }).select({ title: true, notes: true }));
  const server = new TripleServer({
    app,
    mutations,
    queries: defineRegistry({ [teamIssues.hash]: teamIssues, [allIssues.hash]: allIssues }),
  });

  const seed = server.transaction();
  for (const [name, admin] of [["ada", false], ["bea", false], ["cy", false], ["root", true]] as const) {
    seed.edit(app.$actor, `$actor_${name}`).isAdmin = admin;
    seed.edit(User, `user_${name}`).name = name;
    seed.edit(User, `user_${name}`).actor = { _id: `$actor_${name}` };
  }
  seed.edit(Team, "team_1").name = "Platform";
  seed.edit(Member, "member_ada").team = { _id: "team_1" };
  seed.edit(Member, "member_ada").user = { _id: "user_ada" };
  seed.edit(Member, "member_bea").team = { _id: "team_1" };
  seed.edit(Member, "member_bea").user = { _id: "user_bea" };
  const issue = seed.edit(Issue, "issue_1");
  issue.title = "Fix login";
  issue.status = "open";
  issue.notes = "the token expires early";
  issue.owner = { _id: "user_ada" };
  issue.team = { _id: "team_1" };
  server.commit(seed);

  const mutate = (hash: string, args: Record<string, unknown>, actorId: string, n: number) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash, args, seed: { now: n, nonce: `0000000${n}` }, mutationId: `m${n}` },
      actorId,
    );
  return { app, server, Issue, User, Member, takeOver, setStatus, file, teamIssues, allIssues, mutate };
}

const has = (triples: readonly Triple[], predicate: string) => triples.some((triple) => triple[1] === predicate);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Open `actorId`'s stream and collect every result a query-function update
 * carries to it. Updates arrive only when that caller's answer changed.
 */
function updatesFor(server: { subscribe: TripleServer["subscribe"] }, actorId: string): unknown[] {
  const seen: unknown[] = [];
  server.subscribe(actorId, (message: StreamMessage) => {
    if (message.kind === "fn" && message.result !== undefined) seen.push(message.result);
  });
  return seen;
}

/** A raw transact — set/add/remove operations, no registered mutation — meets the same rules. */
async function testRawTransact(): Promise<void> {
  const { app, server } = issueApp();
  const set = (field: string, value: string, actorId: string, id: string) =>
    server.transact(
      {
        kind: "transact",
        schema: app.schema.hash,
        mutationId: id,
        operations: [{ op: "set", subject: "issue_1", predicate: `issue/${field}`, value }],
      },
      actorId,
    );
  check("a stranger's raw transact is refused", set("title", "pwned", "$actor_cy", "r1").kind === "reject");
  check("a teammate cannot retitle the issue", set("title", "mine", "$actor_bea", "r2").kind === "reject");
  check("a teammate can set its status, the field's own write list", set("status", "done", "$actor_bea", "r3").kind === "ack");
  check("the owner can retitle it", set("title", "Fix login timeout", "$actor_ada", "r4").kind === "ack");
}

type IssueRow = { _id: string; title: string; notes?: string };

/** A query function reads through the read rules, field rules included. */
async function testQueryReadRules(): Promise<void> {
  const { app, server, allIssues } = issueApp();
  const read = async (actorId: string) =>
    (await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: allIssues.hash, args: {} }, actorId)).result as IssueRow[];
  const stranger = await read("$actor_cy");
  check("a stranger's query returns no issue", stranger.length === 0, JSON.stringify(stranger));
  const teammate = await read("$actor_bea");
  check("a teammate gets the title", teammate[0]?.title === "Fix login");
  check("…and not the owner-only notes", teammate[0]?.notes === undefined, JSON.stringify(teammate));
  check("the owner gets the notes", (await read("$actor_ada"))[0]?.notes === "the token expires early");
}

/**
 * A watched query function's updates follow the read rules per caller: a
 * stranger hears nothing, a teammate hears the title and not the notes, and a
 * caller who leaves the team loses the row and hears no later write to it.
 */
async function testLiveReadRules(): Promise<void> {
  const { app, server, allIssues } = issueApp();
  const heard = new Map<string, unknown[]>();
  for (const actorId of ["$actor_cy", "$actor_bea", "$actor_ada", "$actor_root"]) {
    heard.set(actorId, updatesFor(server, actorId));
    await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: allIssues.hash, args: {}, watch: true }, actorId);
  }
  const latest = (actorId: string) => (heard.get(actorId)!.at(-1) ?? []) as IssueRow[];
  const settle = async () => {
    await server.functions.idle();
    await tick();
  };
  const edit = server.transact(
    {
      kind: "transact",
      schema: app.schema.hash,
      mutationId: "s1",
      operations: [
        { op: "set", subject: "issue_1", predicate: "issue/title", value: "Fix login timeout" },
        { op: "set", subject: "issue_1", predicate: "issue/notes", value: "rotate the key" },
      ],
    },
    "$actor_ada",
  );
  check("the owner's edit commits", edit.kind === "ack");
  await settle();
  check("a stranger hears none of it", heard.get("$actor_cy")!.length === 0, JSON.stringify(heard.get("$actor_cy")));
  check("a teammate hears the title", latest("$actor_bea")[0]?.title === "Fix login timeout");
  check("…and not the notes", latest("$actor_bea")[0]?.notes === undefined, JSON.stringify(latest("$actor_bea")));
  check("on the same write, the owner hears the notes", latest("$actor_ada")[0]?.notes === "rotate the key");
  check("…and so does an admin, by flag", latest("$actor_root")[0]?.notes === "rotate the key");

  for (const title of ["Warm one", "Warm two"]) {
    const warm = server.transaction();
    warm.edit(app.schema.entities.issue!, "issue_1").title = title;
    server.commit(warm);
    await settle();
  }
  const leave = server.transaction();
  leave.delete("member_bea");
  server.commit(leave);
  await settle();
  check("leaving the team takes the issue out of the teammate's result", latest("$actor_bea").length === 0, JSON.stringify(latest("$actor_bea")));
  // Role holders found before Bea left must not answer for writes after it.
  heard.get("$actor_bea")!.length = 0;
  const later = server.transaction();
  later.edit(app.schema.entities.issue!, "issue_1").title = "After Bea left";
  server.commit(later);
  await settle();
  check("a write after leaving does not reach the former teammate", heard.get("$actor_bea")!.length === 0, JSON.stringify(heard.get("$actor_bea")));
  check("…while the owner hears it", latest("$actor_ada")[0]?.title === "After Bea left");
}

/** A write is judged on the row before it and after it; a create has its own rule. */
async function testWriteStates(): Promise<void> {
  const { server, takeOver, setStatus, file, mutate } = issueApp();
  const stolen = await mutate(takeOver.hash, { id: "issue_1", owner: "user_bea" }, "$actor_bea", 1);
  check("a teammate cannot make themselves the owner", stolen.kind === "reject", JSON.stringify(stolen));
  const owner = server.storage.match(["issue_1", "issue/owner", undefined])[0]?.[2] as Ref | undefined;
  check("…and the owner is unchanged", owner?._id === "user_ada");
  const given = await mutate(takeOver.hash, { id: "issue_1", owner: "user_bea" }, "$actor_ada", 2);
  check("the owner can give the issue away", given.kind === "ack", JSON.stringify(given));

  const filed = await mutate(file.hash, { owner: "user_cy", team: "team_1" }, "$actor_cy", 3);
  check("create uses its own rule: a non-admin cannot file as owner", filed.kind === "reject", JSON.stringify(filed));
  const byAdmin = await mutate(file.hash, { owner: "user_cy", team: "team_1" }, "$actor_root", 4);
  check("an admin can file", byAdmin.kind === "ack", JSON.stringify(byAdmin));

  const { setStatus: _unused } = { setStatus };
  void _unused;
}

/** The mutation ack carries the rows it touched, filtered by the caller's field rules. */
async function testAckFields(): Promise<void> {
  const { setStatus, mutate } = issueApp();
  const ack = await mutate(setStatus.hash, { id: "issue_1", status: "done" }, "$actor_bea", 1);
  check("a teammate's status change is acked", ack.kind === "ack", JSON.stringify(ack));
  const subjects = (ack as { subjects?: Triple[] }).subjects ?? [];
  check("the ack carries the row", has(subjects, "issue/status"));
  check("…without the owner-only notes", !has(subjects, "issue/notes"), JSON.stringify(subjects));
}

/**
 * Two admins: the `admin` flag grants the row, but `notes` is the owner's
 * alone. Their runs must not be shared, or the second admin gets the first
 * admin's notes from the shared result. The same goes for a query that reads
 * the caller through a context it named differently, or reached some other way.
 */
async function testSharedRuns(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string(), notes: Schema.string(), owner: Schema.ref(User) })
    .roles({ owner: ["owner.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
    .rules({ read: ["owner", "admin"], update: ["owner"], fields: { notes: { read: ["owner"] } } });
  const app = AppSchema.build({ user: User, issue: Issue });
  const open = app.query(async (db) => db.issues.where({ status: "open" }).select({ title: true, notes: true }));
  const whoAmI = app.query(async (_db, c) => c.actor?._id ?? null);
  const viaArgs = app.query(async (_db, ...rest) => (rest[0] as { actor: { _id: string } | null }).actor?._id ?? null);
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [open.hash]: open, [whoAmI.hash]: whoAmI, [viaArgs.hash]: viaArgs }),
  });
  const seed = server.transaction();
  for (const name of ["x", "y"]) {
    seed.edit(app.$actor, `$actor_${name}`).isAdmin = true;
    seed.edit(User, `user_${name}`).name = name;
    seed.edit(User, `user_${name}`).actor = { _id: `$actor_${name}` };
  }
  const issue = seed.edit(Issue, "issue_1");
  issue.title = "Fix login";
  issue.status = "open";
  issue.notes = "x's private note";
  issue.owner = { _id: "user_x" };
  server.commit(seed);

  const watch = (hash: string, actorId: string) =>
    server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args: {}, watch: true }, actorId);
  const asX = await watch(open.hash, "$actor_x");
  check("the owner admin sees their notes", JSON.stringify(asX.result).includes("private note"));
  const asY = await watch(open.hash, "$actor_y");
  check("another admin does not get them from a shared run", !JSON.stringify(asY.result).includes("private note"), JSON.stringify(asY.result));

  // Flag-only rules: both admins are one access class, so only the function
  // itself can say it reads the caller.
  const Flags = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Doc = Flags.from({ title: Schema.string() }).roles({ admin: ["$actor.isAdmin", "=", true] }).rules({ read: ["admin"], update: ["admin"] });
  const flagApp = Flags.build({ doc: Doc });
  const flagWho = flagApp.query(async (_db, c) => c.actor?._id ?? null);
  const flagArgs = flagApp.query(async (_db, ...rest) => (rest[0] as { actor: { _id: string } | null }).actor?._id ?? null);
  const flagServer = new TripleServer({
    app: flagApp,
    queries: defineRegistry({ [flagWho.hash]: flagWho, [flagArgs.hash]: flagArgs }),
  });
  const flagSeed = flagServer.transaction();
  flagSeed.edit(flagApp.$actor, "$actor_x").isAdmin = true;
  flagSeed.edit(flagApp.$actor, "$actor_y").isAdmin = true;
  flagServer.commit(flagSeed);
  const flagWatch = (hash: string, actorId: string) =>
    flagServer.functions.watch({ kind: "fn", schema: flagApp.schema.hash, hash, args: {}, watch: true }, actorId);
  void whoAmI;
  void viaArgs;

  const meX = await flagWatch(flagWho.hash, "$actor_x");
  const meY = await flagWatch(flagWho.hash, "$actor_y");
  check("a query that reads c.actor is not shared across callers", meX.result === "$actor_x" && meY.result === "$actor_y", `${meX.result} / ${meY.result}`);
  const argX = await flagWatch(flagArgs.hash, "$actor_x");
  const argY = await flagWatch(flagArgs.hash, "$actor_y");
  check("…nor one that reaches it without naming it", argX.result === "$actor_x" && argY.result === "$actor_y", `${argX.result} / ${argY.result}`);
}

/** Which shapes count as reading the caller. Unsure means yes. */
async function testReadsCaller(): Promise<void> {
  const cases: [string, Function, boolean][] = [
    ["no context", async (db: unknown) => db, false],
    ["unused _ctx", async (db: unknown, _ctx: unknown, args: unknown) => [db, args], false],
    ["destructured without actor", async (db: unknown, { now }: { now?: number }) => [db, now], false],
    ["destructured actor", async (db: unknown, { actor }: { actor: unknown }) => [db, actor], true],
    ["renamed actor", async (db: unknown, { actor: me }: { actor: unknown }) => [db, me], true],
    ["destructured rest", async (db: unknown, { ...all }: object) => [db, all], true],
    ["c.actor", async (db: unknown, c: { actor: unknown }) => [db, c.actor], true],
    ["context passed along", async (db: unknown, c: unknown) => [db, String(c)], true],
    ["rest parameters", async (...all: unknown[]) => all, true],
    ["arguments", async function (this: unknown) { return arguments; }, true],
  ];
  for (const [label, fn, expected] of cases) {
    check(`readsCaller: ${label} → ${expected}`, readsCaller(fn) === expected, fn.toString());
  }

  // The net, whatever the source reading says: a run that reads actor records
  // "who I am" among what it asked about its caller, an answer nobody else
  // gives, so the run is never shared.
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const app = AppSchema.build({ doc: AppSchema.from({ title: Schema.string() }) });
  const sneaky = new FunctionQuery(async (_db, c) => c.actor?._id ?? null);
  const facts = new CallerFacts();
  await executeFunctionQuery({
    query: sneaky,
    args: {},
    store: new TripleServer({ app }).storage,
    schema: app.schema,
    actorId: "$actor_x",
    access: () => ({ actorId: "$actor_x", facts }),
  });
  check("a run that reads actor records who its caller is", facts.asked.get("me")?.answer === "$actor_x", JSON.stringify([...facts.asked.keys()]));
}

/**
 * Mutations run one at a time per workspace. They were queued per caller, so
 * two callers' read-modify-write mutations interleaved and lost an update.
 */
async function testMutationOrder(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Counter = AppSchema.from({ n: Schema.number() });
  const app = AppSchema.build({ counter: Counter });
  const bump = app.mutation(async (db) => {
    const row = await db.counters.get("counter_1");
    await db.counters.update("counter_1", { n: (row?.n ?? 0) + 1 });
  });
  const server = new TripleServer({ app, mutations: defineMutations({ [bump.hash]: bump }) });
  const seed = server.transaction();
  seed.edit(Counter, "counter_1").n = 0;
  seed.edit(app.$actor, "$actor_a").isAdmin = false;
  seed.edit(app.$actor, "$actor_b").isAdmin = false;
  server.commit(seed);
  let n = 0;
  const run = (actorId: string) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash: bump.hash, args: {}, seed: { now: ++n, nonce: `00000a${n}` }, mutationId: `c${n}` },
      actorId,
    );
  const acks = await Promise.all([run("$actor_a"), run("$actor_b"), run("$actor_a"), run("$actor_b")]);
  check("four concurrent increments are acked", acks.every((ack) => ack.kind === "ack"), JSON.stringify(acks.map((a) => a.kind)));
  const value = server.storage.match(["counter_1", "counter/n", undefined])[0]?.[2];
  check("…and none is lost across callers", value === 4, String(value));
}

/**
 * A create mints its id from the client's seed. A seed chosen to land on an
 * existing row must not overwrite it, and a model only writes its own rows.
 */
async function testCreateIds(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Note = AppSchema.from({ text: Schema.string() });
  const User = AppSchema.from({ name: Schema.string() });
  const app = AppSchema.build({ note: Note, user: User });
  const add = app.mutation(async (db, _ctx, args: { text: string }) => (await db.notes.create({ text: args.text }))._id);
  const rename = app.mutation(async (db, _ctx, args: { id: string }) => {
    await db.notes.update(args.id, { text: "renamed" });
  });
  const server = new TripleServer({ app, mutations: defineMutations({ [add.hash]: add, [rename.hash]: rename }) });
  const seed = server.transaction();
  seed.edit(app.$actor, "$actor_a").isAdmin = false;
  seed.edit(Note, "note_feedface0000_0").text = "someone else's";
  seed.edit(User, "user_1").name = "Ada";
  server.commit(seed);
  const run = (hash: string, args: Record<string, unknown>, nonce: string, id: string) =>
    server.mutations.run({ kind: "mutate", schema: app.schema.hash, hash, args, seed: { now: 1, nonce }, mutationId: id }, "$actor_a");

  const collide = await run(add.hash, { text: "overwrite" }, "feedface0000", "k1");
  check("a create whose seed names an existing row is refused", collide.kind === "reject", JSON.stringify(collide));
  const kept = server.storage.match(["note_feedface0000_0", "note/text", undefined])[0]?.[2];
  check("…and the row is untouched", kept === "someone else's", String(kept));
  const fresh = await run(add.hash, { text: "mine" }, "0123456789ab", "k2");
  check("a fresh create still works", fresh.kind === "ack", JSON.stringify(fresh));
  const cross = await run(rename.hash, { id: "user_1" }, "0123456789ac", "k3");
  check("db.notes.update refuses a user id", cross.kind === "reject", JSON.stringify(cross));
}

/**
 * The device cache and the offline outbox belong to the caller who filled
 * them. Bea opening the app after Ada must not see Ada's rows, and Ada's unsent
 * write must not go out on Bea's connection.
 */
async function testCacheOwner(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const app = AppSchema.build({ note: AppSchema.from({ text: Schema.string() }) });
  const saved = {
    schema: app.schema.hash,
    actor: "$actor_ada",
    version: 3,
    triples: [["note_1", "note/text", "Ada's private note"]] as Triple[],
    outbox: [
      {
        mutationId: "ada_1",
        operations: [{ op: "set" as const, subject: "note_1", predicate: "note/text", value: "edited offline" }],
        delta: { added: [["note_1", "note/text", "edited offline"]] as Triple[], removed: [] },
      },
    ],
    cursors: [],
    covered: [],
  };
  const offline = {} as Transport;
  const same = new TripleClient({ app, transport: offline, actor: "$actor_ada", persistence: memoryPersistence(saved) });
  await same.ready;
  check("the same caller gets their cache back", same.size > 0 && same.outboxCount === 1);

  const other = new TripleClient({ app, transport: offline, actor: "$actor_bea", persistence: memoryPersistence(saved) });
  await other.ready;
  const rejected: string[] = [];
  other.onRejected((id) => rejected.push(id));
  check("another caller starts with an empty cache", other.size === 0, String(other.size));
  check("…and an empty outbox", other.outboxCount === 0, String(other.outboxCount));
  check("…and the previous caller's unsent write is reported, not sent", rejected.includes("ada_1"), rejected.join(","));
}

/**
 * A re-run may reuse the rows its last run found. A row turned into a draft
 * since then must be checked again: Bea sees her team's open issues, never
 * its drafts.
 */
async function testCachedRows(): Promise<void> {
  const { app, server, Issue, teamIssues } = issueApp();
  const add = server.transaction();
  const second = add.edit(Issue, "issue_2");
  second.title = "Slow query";
  second.status = "open";
  second.notes = "";
  second.owner = { _id: "user_ada" };
  second.team = { _id: "team_1" };
  server.commit(add);

  const frames: unknown[] = [];
  server.functions.attach("$actor_bea", (message: StreamMessage) => {
    if (message.kind === "fn") frames.push(message);
  });
  const first = await server.functions.watch(
    { kind: "fn", schema: app.schema.hash, hash: teamIssues.hash, args: { team: "team_1" }, watch: true },
    "$actor_bea",
  );
  check("a teammate sees both open issues", JSON.stringify(first.result).includes("Slow query"));
  const draft = server.transaction();
  draft.edit(Issue, "issue_2").status = "draft";
  server.commit(draft);
  await server.functions.idle();
  await tick();
  const last = JSON.stringify((frames.at(-1) as { result?: unknown } | undefined)?.result ?? null);
  check("a row turned into a draft leaves the teammate's re-run", frames.length > 0 && !last.includes("Slow query"), last.slice(0, 200));
}

/**
 * The client's cache is partial. A write its local check cannot allow — the
 * membership row that grants it was never synced — must still reach the
 * server, which decides. It is just not painted first.
 */
async function testPartialCacheWrite(): Promise<void> {
  const { app, server, setStatus } = issueApp();
  const transport: Transport = {
    transact: async (message) => server.transact(message, "$actor_bea"),
    broadcast: async () => {},
    mutate: async (message) => server.mutations.run(message, "$actor_bea"),
    stream: () => () => {},
  };
  const client = new TripleClient({ app, transport, actor: "$actor_bea" });
  await client.ready;
  check("the client holds none of the rows", client.size === 0);
  let outcome: unknown;
  try {
    await client.mutate(setStatus, { id: "issue_1", status: "done" });
    outcome = "sent";
  } catch (cause) {
    outcome = cause instanceof Error ? cause.message : String(cause);
  }
  check("a write the partial cache cannot allow still reaches the server", outcome === "sent", String(outcome));
  const status = server.storage.match(["issue_1", "issue/status", undefined])[0]?.[2];
  check("…and the server's answer stands", status === "done", String(status));
}

/**
 * A write queued offline under the last schema, replayed after a deploy.
 * Its wire hash still named the old schema, the server refused that as a
 * mismatch, and the client froze as outdated with the write stuck at the
 * head of its outbox — never reported. It is re-stamped with the current
 * schema when carried: the server runs it, or says why not.
 */
async function testCarriedOutbox(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Note = AppSchema.from({ text: Schema.string() });
  const app = AppSchema.build({ note: Note });
  const edit = app.mutation(async (db, _ctx, args: { text: string }) => {
    await db.notes.update("note_1", { text: args.text });
  });
  const server = new TripleServer({ app, mutations: defineMutations({ [edit.hash]: edit }) });
  const seed = server.transaction();
  seed.edit(app.$actor, "$actor_a").isAdmin = false;
  seed.edit(Note, "note_1").text = "before";
  server.commit(seed);
  const transport: Transport = {
    transact: async (message) => server.transact(message, "$actor_a"),
    broadcast: async () => {},
    // Like the HTTP transport: a schema mismatch is a 409, thrown.
    mutate: async (message) => {
      const result = await server.mutations.run(message, "$actor_a");
      if (result.kind === "reject" && result.code === "schema_mismatch") throw new SchemaMismatchError();
      return result;
    },
    stream: () => () => {},
  };
  const saved = {
    schema: "00000000",
    actor: "$actor_a",
    version: 1,
    triples: [] as Triple[],
    outbox: [
      {
        mutationId: "offline_1",
        operations: [],
        delta: { added: [] as Triple[], removed: [] as Triple[] },
        call: { hash: `${edit.hash}@00000000`, args: { text: "written offline" }, seed: { now: 1, nonce: "0123456789aa" } },
      },
    ],
    cursors: [],
    covered: [],
  };
  const client = new TripleClient({ app, transport, actor: "$actor_a", persistence: memoryPersistence(saved) });
  await client.ready;
  client.connect();
  for (let i = 0; i < 50 && client.outboxCount > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  check("a write carried across a deploy is not left stuck", client.outboxCount === 0, `outbox ${client.outboxCount}`);
  check("…and the client is not frozen as outdated", !client.outdated);
  const text = server.storage.match(["note_1", "note/text", undefined])[0]?.[2];
  check("…and the server ran it", text === "written offline", String(text));
  client.disconnect();
}

/**
 * A rule's where can follow a ref: Bea reads issues whose owner is named
 * "Ada". Renaming the owner changes which issues she may see, so her watch
 * must lose them, though no issue triple changed.
 */
async function testNestedWhereStream(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string() });
  const Issue = AppSchema.from({ title: Schema.string(), owner: Schema.ref(User) })
    .rules({ read: [{ where: { owner: { name: "Ada" } } }], update: [{ where: { owner: { name: "Ada" } } }] });
  const app = AppSchema.build({ user: User, issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: ["Fix login"] }).select({ title: true })).map((row) => row.title));
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(app.$actor, "$actor_bea").isAdmin = false;
  seed.edit(User, "user_ada").name = "Ada";
  seed.edit(Issue, "issue_1").title = "Fix login";
  seed.edit(Issue, "issue_1").owner = { _id: "user_ada" };
  server.commit(seed);
  const heard = updatesFor(server, "$actor_bea");
  const first = await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true }, "$actor_bea");
  check("Bea sees Ada's issue", JSON.stringify(first.result) === JSON.stringify(["Fix login"]), JSON.stringify(first.result));
  const rename = server.transaction();
  rename.edit(User, "user_ada").name = "Ada Lovelace";
  server.commit(rename);
  await server.functions.idle();
  await tick();
  check("renaming the owner a rule's where follows takes the issue out", JSON.stringify(heard.at(-1)) === JSON.stringify([]), JSON.stringify(heard));
}

/**
 * Bea is made an admin: every admin-only row is now hers to see. Her watch
 * moves to the admins' answer; Cy's, whose flag did not change, does not.
 */
async function testFlagChange(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Doc = AppSchema.from({ title: Schema.string() }).roles({ admin: ["$actor.isAdmin", "=", true] }).rules({ read: ["admin"], update: ["admin"] });
  const app = AppSchema.build({ doc: Doc });
  const titles = app.query(async (db) => (await db.docs.where({ title: "Board minutes" }).select({ title: true })).map((row) => row.title));
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  server.actor.upsert("bea", { isAdmin: false });
  server.actor.upsert("cy", { isAdmin: false });
  const seed = server.transaction();
  seed.edit(Doc, "doc_1").title = "Board minutes";
  server.commit(seed);
  const bea = updatesFor(server, "$actor_bea");
  const cy = updatesFor(server, "$actor_cy");
  for (const actorId of ["$actor_bea", "$actor_cy"]) {
    const first = await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true }, actorId);
    check(`${actorId} starts with no admin doc`, JSON.stringify(first.result) === JSON.stringify([]), JSON.stringify(first.result));
  }
  server.actor.upsert("bea", { isAdmin: true });
  await server.functions.idle();
  await tick();
  check("a caller whose flag changed sees the admin-only row", JSON.stringify(bea.at(-1)) === JSON.stringify(["Board minutes"]), JSON.stringify(bea));
  check("…and nobody else does", cy.length === 0, JSON.stringify(cy));
}

/**
 * A mutation can refuse a write in code: here, reopening an issue that is
 * done. With raw writes on, a client could skip the mutation and send the
 * operation itself, and the rules (which let the owner write status) would
 * allow it. Raw writes are off unless the app opts in.
 */
async function testRawWritesOff(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Issue = AppSchema.from({ status: Schema.oneOf("open", "done"), owner: Schema.ref(User) })
    .roles({ owner: ["owner.actor", "=", "$actor"] })
    .rules({ read: ["owner"], update: ["owner"] });
  const app = AppSchema.build({ user: User, issue: Issue });
  const reopen = app.mutation(async (db, _ctx, args: { id: string }) => {
    const issue = await db.issues.get(args.id);
    if (issue?.status === "done") throw new Error("A done issue stays done.");
    await db.issues.update(args.id, { status: "open" });
  });
  const server = new TripleServer({ app, mutations: defineMutations({ [reopen.hash]: reopen }) });
  const seed = server.transaction();
  seed.edit(app.$actor, "$actor_ada").isAdmin = false;
  seed.edit(User, "user_ada").name = "Ada";
  seed.edit(User, "user_ada").actor = { _id: "$actor_ada" };
  seed.edit(Issue, "issue_1").status = "done";
  seed.edit(Issue, "issue_1").owner = { _id: "user_ada" };
  server.commit(seed);

  const viaMutation = await server.mutations.run(
    { kind: "mutate", schema: app.schema.hash, hash: reopen.hash, args: { id: "issue_1" }, seed: { now: 1, nonce: "0123456789ab" }, mutationId: "r1" },
    "$actor_ada",
  );
  check("the mutation refuses to reopen a done issue", viaMutation.kind === "reject");
  const raw = server.transact(
    {
      kind: "transact",
      schema: app.schema.hash,
      mutationId: "r2",
      operations: [{ op: "set", subject: "issue_1", predicate: "issue/status", value: "open" }],
    },
    "$actor_ada",
  );
  check("a raw write cannot skip it: raw writes are off by default", raw.kind === "reject", JSON.stringify(raw));
  const status = server.storage.match(["issue_1", "issue/status", undefined])[0]?.[2];
  check("…and the issue stays done", status === "done", String(status));

  const client = new TripleClient({ app, transport: {} as Transport, actor: "$actor_ada" });
  let refused = false;
  try {
    await client.transact((tx) => (tx.edit(Issue, "issue_1").status = "open"));
  } catch {
    refused = true;
  }
  check("the client refuses a raw write before painting it", refused);
}

/**
 * Comparison roles: a field of the caller's actor row against a field of the
 * row. Same org, through a ref, and an email in a list.
 */
async function testCompareRoles(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { orgId: Schema.string(), email: Schema.string() } });
  const Project = AppSchema.from({ name: Schema.string(), orgId: Schema.string() });
  const Issue = AppSchema.from({ title: Schema.string(), orgId: Schema.string() })
    .roles({ sameOrg: ["$actor.orgId", "=", "orgId"] })
    .rules({ read: ["sameOrg"], update: ["sameOrg"] });
  const Doc = AppSchema.from({ title: Schema.string(), project: Schema.ref(Project) })
    .roles({ projectOrg: ["$actor.orgId", "=", "project.orgId"] })
    .rules({ read: ["projectOrg"], update: ["projectOrg"] });
  const Invite = AppSchema.from({ title: Schema.string(), invited: Schema.string().multiple() })
    .roles({ invitee: ["$actor.email", "=", "invited"] })
    .rules({ read: ["invitee"], update: ["invitee"] });
  const app = AppSchema.build({ project: Project, issue: Issue, doc: Doc, invite: Invite });
  const issues = app.query(async (db) => (await db.issues.where({ orgId: ["acme", "globex"] }).select({ title: true })).map((row) => row.title).sort());
  const docs = app.query(async (db) => (await db.docs.where({ title: ["Plan", "Budget"] }).select({ title: true })).map((row) => row.title).sort());
  const invites = app.query(async (db) => (await db.invites.where({ title: "Launch party" }).select({ title: true })).length);
  const rename = app.mutation(async (db, _ctx, args: { id: string; title: string }) => {
    await db.issues.update(args.id, { title: args.title });
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [issues.hash]: issues, [docs.hash]: docs, [invites.hash]: invites }),
    mutations: defineMutations({ [rename.hash]: rename }),
  });
  server.actor.upsert("ann", { orgId: "acme", email: "ann@acme.test" });
  server.actor.upsert("amy", { orgId: "acme", email: "amy@acme.test" });
  server.actor.upsert("gus", { orgId: "globex", email: "gus@globex.test" });
  const seed = server.transaction();
  seed.edit(Issue, "issue_a").title = "Acme bug";
  seed.edit(Issue, "issue_a").orgId = "acme";
  seed.edit(Issue, "issue_g").title = "Globex bug";
  seed.edit(Issue, "issue_g").orgId = "globex";
  seed.edit(Project, "project_a").name = "Acme project";
  seed.edit(Project, "project_a").orgId = "acme";
  seed.edit(Doc, "doc_1").title = "Plan";
  seed.edit(Doc, "doc_1").project = { _id: "project_a" };
  const invite = seed.edit(Invite, "invite_1");
  invite.title = "Launch party";
  invite.invited.push("amy@acme.test");
  server.commit(seed);

  const watch = (hash: string, actorId: string) =>
    server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args: {}, watch: true }, actorId);
  check("same org: Ann sees Acme's issue only", JSON.stringify((await watch(issues.hash, "$actor_ann")).result) === JSON.stringify(["Acme bug"]));
  check("…and Gus sees Globex's only", JSON.stringify((await watch(issues.hash, "$actor_gus")).result) === JSON.stringify(["Globex bug"]));
  check("through a ref: Ann sees the doc of an Acme project", JSON.stringify((await watch(docs.hash, "$actor_ann")).result) === JSON.stringify(["Plan"]));
  check("…and Gus does not", JSON.stringify((await watch(docs.hash, "$actor_gus")).result) === JSON.stringify([]));
  check("in a list: Amy is invited", (await watch(invites.hash, "$actor_amy")).result === 1);
  check("…and Ann is not", (await watch(invites.hash, "$actor_ann")).result === 0);

  // Sharing: the access class is per app, so a second comparison role on
  // another model (Invite, on email) would split callers whose emails differ.
  // On an app whose only comparison is orgId, Ann and Amy share one run.
  {
    const OrgSchema = Schema.configure({ actor: { orgId: Schema.string(), email: Schema.string() } });
    const Ticket = OrgSchema.from({ title: Schema.string(), orgId: Schema.string() })
      .roles({ sameOrg: ["$actor.orgId", "=", "orgId"] })
      .rules({ read: ["sameOrg"], update: ["sameOrg"] });
    const orgApp = OrgSchema.build({ ticket: Ticket });
    const tickets = orgApp.query(async (db) => (await db.tickets.where({ orgId: "acme" }).select({ title: true })).length);
    const ticketTitles = orgApp.query(async (db) => (await db.tickets.where({ orgId: ["acme", "globex"] }).select({ title: true })).map((row) => row.title));
    const orgServer = new TripleServer({
      app: orgApp,
      queries: defineRegistry({ [tickets.hash]: tickets, [ticketTitles.hash]: ticketTitles }),
    });
    orgServer.actor.upsert("ann", { orgId: "acme", email: "ann@acme.test" });
    orgServer.actor.upsert("amy", { orgId: "acme", email: "amy@acme.test" });
    const orgSeed = orgServer.transaction();
    orgSeed.edit(Ticket, "ticket_1").title = "Acme ticket";
    orgSeed.edit(Ticket, "ticket_1").orgId = "acme";
    orgServer.commit(orgSeed);
    for (const actorId of ["$actor_ann", "$actor_amy"]) {
      await orgServer.functions.watch({ kind: "fn", schema: orgApp.schema.hash, hash: tickets.hash, args: {}, watch: true }, actorId);
    }
    orgServer.functions.resetStats();
    const retitle = orgServer.transaction();
    retitle.edit(Ticket, "ticket_1").title = "Acme ticket, again";
    orgServer.commit(retitle);
    await orgServer.functions.idle();
    check("callers with the same orgId share one run", orgServer.functions.stats.runs === 1, `${orgServer.functions.stats.runs} re-runs`);

    // Live updates: one write, an acme and a globex watcher.
    orgServer.actor.upsert("gil", { orgId: "globex", email: "gil@globex.test" });
    const got = new Map<string, unknown[]>();
    for (const actorId of ["$actor_ann", "$actor_gil"]) {
      got.set(actorId, updatesFor(orgServer, actorId));
      await orgServer.functions.watch({ kind: "fn", schema: orgApp.schema.hash, hash: ticketTitles.hash, args: {}, watch: true }, actorId);
    }
    const write = orgServer.transaction();
    write.edit(Ticket, "ticket_1").title = "Acme ticket, third";
    orgServer.commit(write);
    await orgServer.functions.idle();
    await tick();
    check("an acme row's update reaches acme", JSON.stringify(got.get("$actor_ann")!.at(-1)) === JSON.stringify(["Acme ticket, third"]), JSON.stringify(got.get("$actor_ann")));
    check("…and not globex", got.get("$actor_gil")!.length === 0, JSON.stringify(got.get("$actor_gil")));
  }

  const run = (actorId: string, id: string, n: number) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash: rename.hash, args: { id, title: "renamed" }, seed: { now: n, nonce: `00000c${n}` }, mutationId: `c${n}` },
      actorId,
    );
  check("Gus cannot rename Acme's issue", (await run("$actor_gus", "issue_a", 1)).kind === "reject");
  check("Ann can", (await run("$actor_ann", "issue_a", 2)).kind === "ack");

  // Gus moves to Acme: his actor row changes, and so does what he sees.
  const frames: unknown[] = [];
  server.functions.attach("$actor_gus", (message: StreamMessage) => {
    if (message.kind === "fn") frames.push((message as { result?: unknown }).result);
  });
  server.actor.upsert("gus", { orgId: "acme", email: "gus@globex.test" });
  await server.functions.idle();
  await tick();
  const seen = frames.map((frame) => JSON.stringify(frame));
  check("changing a caller's orgId changes the issues they see", seen.includes(JSON.stringify(["renamed"])), seen.join(" "));
  check("…and the docs, through the ref", seen.includes(JSON.stringify(["Plan"])), seen.join(" "));
}

/** A role path through a `.multiple()` ref holds for every item, not only the first. */
async function testMultipleRefRole(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Team = AppSchema.from({ name: Schema.string(), member: Schema.ref(User).multiple() })
    .roles({ member: ["member.actor", "=", "$actor"] })
    .rules({ read: ["member"], update: ["member"] });
  const app = AppSchema.build({ user: User, team: Team });
  const names = app.query(async (db) => (await db.teams.where({ name: "Platform" })).length);
  const server = new TripleServer({ app, queries: defineRegistry({ [names.hash]: names }) });
  server.actor.upsert("a", { isAdmin: false });
  server.actor.upsert("b", { isAdmin: false });
  server.actor.upsert("c", { isAdmin: false });
  const seed = server.transaction();
  for (const who of ["a", "b", "c"]) {
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
  }
  const team = seed.edit(Team, "team_1");
  team.name = "Platform";
  team.member.push({ _id: "user_a" });
  team.member.push({ _id: "user_b" });
  server.commit(seed);
  const watch = async (actorId: string) =>
    (await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: names.hash, args: {}, watch: true }, actorId)).result;
  check("multiple ref: the first member sees the team", (await watch("$actor_a")) === 1);
  check("…the second member does too", (await watch("$actor_b")) === 1);
  check("…and a non-member does not", (await watch("$actor_c")) === 0);
}

/**
 * A watch with two equalities, warm on the client, still answers locally while
 * the server is slow. The server chooses which equality to start from by its
 * counts; the client's partial cache would count differently, so a local run
 * follows the server's choice, or it would record other keys and not count as
 * covered. Only 3 of 30 issues are open: the server starts from status.
 */
async function testLocalPlan(): Promise<void> {
  const AppSchema = Schema.configure({ rawWrites: true });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const openWeb = app.query(async (db) => (await db.issues.where({ team: "web", status: "open" }).select({ title: true })).length);
  for (const [label, openWhen] of [["status is rarer", (i: number) => i % 10 === 1], ["team is rarer", (i: number) => i % 2 === 1]] as const) {
    const server = new TripleServer({ app, queries: defineRegistry({ [openWeb.hash]: openWeb }) });
    const seed = server.transaction();
    for (let i = 0; i < 30; i++) {
      const issue = seed.edit(Issue, `issue_${i}`);
      issue.title = `Issue ${i}`;
      issue.team = i < 10 ? "web" : "api";
      issue.status = openWhen(i) ? "open" : "done";
    }
    server.commit(seed);
    let blocked = false;
    const waiting: (() => void)[] = [];
    const client = new TripleClient({
      app,
      actor: "user_a",
      fnGraceMs: 40,
      transport: {
        transact: async (message) => server.transact(message, "user_a"),
        broadcast: async () => {},
        fn: async (message) => {
          if (blocked) await new Promise<void>((resolve) => waiting.push(resolve));
          return message.watch ? server.functions.watch(message, "user_a") : server.functions.run(message, "user_a");
        },
        fnUnwatch: async (message) => server.functions.unwatch(message, "user_a"),
        stream: () => () => {},
      },
    });
    const first = client.watch(openWeb);
    await first.ready;
    blocked = true;
    const second = client.watch(openWeb);
    const answered = await Promise.race([second.ready.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))]);
    check(`two equalities, ${label}: a warm watch answers locally`, answered && second.status === "local" && second.data === first.data, `${second.status} ${String(second.data)}`);
    blocked = false;
    for (const release of waiting.splice(0)) release();
  }
}

/** Memory and SQLite order strings the same way: code point order, SQLite's byte order. */
async function testStringOrder(): Promise<void> {
  const { MemoryStorage } = await import("../sdk/shared/storage.ts");
  const { SqliteStorage } = await import("../sdk/server/sqlite.ts");
  const { encodeValue, compareEncoded } = await import("../sdk/shared/value.ts");
  const words = ["a", "z", "Ａ", "😀", "～", "é", "中", "\uFFFF", "🙂b", "b"];
  const memory = new MemoryStorage();
  const sqlite = new SqliteStorage(":memory:");
  const delta = { added: words.map((word, i): Triple => [`row_${i}`, "x/name", word]), removed: [] };
  memory.apply(delta, "seed");
  sqlite.apply(delta, "seed");
  const range = { gte: encodeValue("Ａ"), lt: encodeValue("😀🙂") };
  const fromMemory = memory.matchRange("x/name", range).map((triple) => String(triple[2])).sort();
  const fromSqlite = sqlite.matchRange("x/name", range).map((triple) => String(triple[2])).sort();
  check("a string range returns the same rows in memory and SQLite", JSON.stringify(fromMemory) === JSON.stringify(fromSqlite), `${fromMemory} | ${fromSqlite}`);
  const ordered = [...words].sort(compareEncoded).join(" ");
  const bytes = [...words].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).join(" ");
  check("…because strings compare in code point order, SQLite's byte order", ordered === bytes, `${ordered} | ${bytes}`);
  sqlite.close();
}

/** A nested ref beside an equality resolves first; the equality is checked on its rows and scoped to it. */
async function testNestFirst(): Promise<void> {
  const AppSchema = Schema.configure({ rawWrites: true });
  const Team = AppSchema.from({ name: Schema.string() });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.ref(Team), status: Schema.string() });
  const app = AppSchema.build({ team: Team, issue: Issue });
  const webOpen = app.query(async (db) =>
    (await db.issues.where({ team: { name: "Web" }, status: "open" }).select({ title: true })).map((row) => row.title).sort(),
  );
  const server = new TripleServer({ app, queries: defineRegistry({ [webOpen.hash]: webOpen }) });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_api").name = "API";
  for (let i = 0; i < 40; i++) {
    const issue = seed.edit(Issue, `issue_${i}`);
    issue.title = `Issue ${i}`;
    issue.team = { _id: i < 4 ? "team_web" : "team_api" };
    issue.status = i % 2 ? "open" : "done";
  }
  server.commit(seed);
  const first = await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: webOpen.hash, args: {}, watch: true }, "user_a");
  check("nested ref first: Web's open issues", JSON.stringify(first.result) === JSON.stringify(["Issue 1", "Issue 3"]), JSON.stringify(first.result));
  const reruns = async (write: (tx: ReturnType<typeof server.transaction>) => void) => {
    server.functions.resetStats();
    const tx = server.transaction();
    write(tx);
    server.commit(tx);
    await server.functions.idle();
    return server.functions.stats.runs;
  };
  check("a status write on another team's issue does not wake it", (await reruns((tx) => { tx.edit(Issue, "issue_10").status = "done"; })) === 0);
  check("one on Web's issue does", (await reruns((tx) => { tx.edit(Issue, "issue_0").status = "open"; })) === 1);
  check("renaming the team does", (await reruns((tx) => { tx.edit(Team, "team_web").name = "Web platform"; })) === 1);

  let held = false;
  const waiting: (() => void)[] = [];
  const client = new TripleClient({
    app,
    actor: "user_a",
    fnGraceMs: 40,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => {
        if (held) await new Promise<void>((resolve) => waiting.push(resolve));
        return message.watch ? server.functions.watch(message, "user_a") : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => server.functions.unwatch(message, "user_a"),
      stream: () => () => {},
    },
  });
  const restore = server.transaction();
  restore.edit(Team, "team_web").name = "Web";
  server.commit(restore);
  // This transport does not deliver pushed updates, so the client must not
  // join the execution before its re-run after the rename has landed.
  await server.functions.idle();
  const warmFirst = client.watch(webOpen);
  await warmFirst.ready;
  held = true;
  const again = client.watch(webOpen);
  const answered = await Promise.race([again.ready.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500))]);
  check("…and a warm client answers it locally while the server is held", answered && again.status === "local" && JSON.stringify(again.data) === JSON.stringify(warmFirst.data), `${again.status} ${JSON.stringify(again.data)}`);
  held = false;
  for (const release of waiting.splice(0)) release();
}

/**
 * A re-run reuses a find's cached list only while no field the where tests was
 * written. A range and an IN list count too, and a row cached from the lookup
 * alone still loads its other fields.
 */
async function testReuseStaleness(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string(), status: Schema.string(), updatedAt: Schema.number() });
  const app = AppSchema.build({ issue: Issue });
  const ranged = app.query(async (db) => (await db.issues.where({ team: "web", updatedAt: { gte: 50 } }).select({ title: true })).map((row) => row.title).sort());
  const listed = app.query(async (db) => (await db.issues.where({ team: "web", status: ["open", "blocked"] }).select({ title: true })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [ranged.hash]: ranged, [listed.hash]: listed }) });
  const seed = server.transaction();
  for (let i = 0; i < 6; i++) {
    const issue = seed.edit(Issue, `issue_${i}`);
    issue.title = `Issue ${i}`;
    issue.team = "web";
    issue.status = "done";
    issue.updatedAt = i * 10;
  }
  server.commit(seed);
  const latest = new Map<string, unknown>();
  server.functions.attach("user_a", (message: StreamMessage) => {
    const update = message as { kind: string; hash?: string; result?: unknown };
    if (update.kind === "fn" && update.result !== undefined && update.hash) latest.set(update.hash.split("@")[0]!, update.result);
  });
  for (const query of [ranged, listed]) {
    const out = await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: query.hash, args: {}, watch: true }, "user_a");
    latest.set(query.hash, out.result);
  }
  const write = server.transaction();
  write.edit(Issue, "issue_1").updatedAt = 99;
  write.edit(Issue, "issue_2").status = "blocked";
  server.commit(write);
  await server.functions.idle();
  await tick();
  check("a write into a range shows the row, with its fields", JSON.stringify(latest.get(ranged.hash)) === JSON.stringify(["Issue 1", "Issue 5"]), JSON.stringify(latest.get(ranged.hash)));
  check("a write into an IN list shows the row", JSON.stringify(latest.get(listed.hash)) === JSON.stringify(["Issue 2"]), JSON.stringify(latest.get(listed.hash)));
}

/** Two connections of one actor (two tabs) each get only the updates of the queries they watch. */
async function testPerConnectionUpdates(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  const count = app.query(async (db) => (await db.issues.where({ status: "open" })).length);
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles, [count.hash]: count }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "One";
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);
  const heard = { a: [] as string[], b: [] as string[] };
  const sendA = (message: StreamMessage) => {
    if (message.kind === "fn") heard.a.push((message as { hash: string }).hash);
  };
  const sendB = (message: StreamMessage) => {
    if (message.kind === "fn") heard.b.push((message as { hash: string }).hash);
  };
  server.subscribe("user_a", sendA);
  server.subscribe("user_a", sendB);
  await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true }, "user_a", sendA);
  await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: count.hash, args: {}, watch: true }, "user_a", sendB);
  const write = server.transaction();
  write.edit(Issue, "issue_2").title = "Two";
  write.edit(Issue, "issue_2").status = "open";
  server.commit(write);
  await server.functions.idle();
  await tick();
  check("one tab gets its list update only", heard.a.length > 0 && heard.a.every((hash) => hash.startsWith(titles.hash)), heard.a.join(","));
  check("…and the other its count update only", heard.b.length > 0 && heard.b.every((hash) => hash.startsWith(count.hash)), heard.b.join(","));
}

/**
 * A commit flushed off the main thread is released only once it is on disk:
 * no ack, no update, no query run and no greeting for a new subscriber before
 * `storage.sync()` resolves. The fake disk here holds the flush until told.
 */
async function testDeferredFlush(): Promise<void> {
  const { MemoryStorage } = await import("../sdk/shared/storage.ts");
  class SlowDisk extends MemoryStorage {
    release: (() => void) | undefined;
    override applyMany(items: readonly { delta: Delta; actorId: Id }[], _options?: { defer?: boolean }) {
      return super.applyMany(items);
    }
    sync(): Promise<void> {
      return new Promise((resolve) => (this.release = resolve));
    }
  }
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  // Not watched, so a run of it has to execute rather than answer from a watch.
  const named = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => `#${row.title}`));
  const disk = new SlowDisk();
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles, [named.hash]: named }), storage: disk });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "One";
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: titles.hash, args: {}, watch: true };
  const updates: unknown[] = [];
  const send = (message: StreamMessage) => {
    if (message.kind === "fn") updates.push(message);
  };
  server.subscribe("user_a", send);
  await server.functions.watch(request, "user_a", send);

  const write = server.transaction();
  write.edit(Issue, "issue_2").title = "Two";
  write.edit(Issue, "issue_2").status = "open";
  let acked = false;
  const ack = server
    .transactJoined({ kind: "transact", schema: server.schemaHash, mutationId: "m1", operations: write.build().operations }, "user_a")
    .then((reply) => {
      acked = true;
      return reply;
    });
  for (let i = 0; i < 100 && !disk.release; i++) await tick();
  check("a joined write asks the disk to flush", disk.release !== undefined);
  const late: string[] = [];
  server.subscribe("user_b", (message: StreamMessage) => late.push(message.kind));
  let ran = false;
  const run = server.functions.run({ ...request, hash: named.hash, watch: false }, "user_a").then((reply) => {
    ran = true;
    return reply;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  check("while the flush is out, the writer is not acked", !acked);
  check("…no watcher gets an update", updates.length === 0, String(updates.length));
  check("…no query run starts", !ran);
  check("…and a subscriber that joined is not greeted yet", late.length === 0, late.join(","));

  disk.release!();
  const reply = await ack;
  const result = (await run).result as string[];
  await server.functions.idle();
  await tick();
  check("once it lands, the writer is acked", reply.kind === "ack");
  check("…the watcher gets the update", updates.length > 0);
  check("…the run sees the write", Array.isArray(result) && result.includes("#Two"), JSON.stringify(result));
  check("…and the late subscriber is greeted, hello first", late[0] === "hello", late.join(","));
}

/**
 * Whether callers share a run is decided by the run. The rules can answer per
 * caller (`owner.actor`), but a run that never needed such a role to decide a
 * row or a field gives everyone with the same access key the same answer.
 * When a re-run does need one, the run splits, and no caller is ever sent
 * what only another may see.
 */
async function testSharingDecidedByRun(): Promise<void> {
  const { TripleServer: Server } = await import("../sdk/server/server.ts");
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({
    title: Schema.string(),
    status: Schema.string(),
    notes: Schema.string().optional(),
    owner: Schema.ref(User),
    team: Schema.ref(Team),
  })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["owner", "teammate"], fields: { notes: { read: ["owner"] } } });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const teamTitles = app.query(async (db, _ctx, { team }: { team: string }) =>
    (await db.issues.where({ team: { _id: team } as never }).select({ title: true })).map((row) => row.title).sort());
  const teamNotes = app.query(async (db, _ctx, { team }: { team: string }) =>
    (await db.issues.where({ team: { _id: team } as never }).select({ title: true, notes: true })).map((row) => `${row.title}:${row.notes ?? "-"}`).sort());
  const openTitles = app.query(async (db) =>
    (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title).sort());
  const server = new Server({
    app,
    queries: defineRegistry({ [teamTitles.hash]: teamTitles, [teamNotes.hash]: teamNotes, [openTitles.hash]: openTitles }),
    // Runs are counted as callers leave: retired at once, not kept.
    fnLingerMs: 0,
  });
  const people = [["ada", "web"], ["bea", "web"], ["cal", "ios"]] as const;
  for (const [who] of people) server.actor.upsert(who, { isAdmin: false });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_ios").name = "iOS";
  for (const [who, team] of people) {
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
    seed.edit(Member, `member_${who}`).team = { _id: `team_${team}` };
    seed.edit(Member, `member_${who}`).user = { _id: `user_${who}` };
  }
  const issue = (id: string, title: string, owner: string, team: string, notes?: string) => {
    const tx = server.transaction();
    const row = tx.edit(Issue, id);
    row.title = title;
    row.status = "open";
    row.owner = { _id: `user_${owner}` };
    row.team = { _id: `team_${team}` };
    if (notes) row.notes = notes;
    return tx;
  };
  server.commit(seed);
  server.commit(issue("issue_17", "Fix login", "ada", "web", "Safari"));
  server.commit(issue("issue_18", "Dark mode", "bea", "web"));

  const sent = new Map<string, string[]>();
  const sends = new Map<string, (message: StreamMessage) => void>();
  for (const [who] of people) {
    const actorId = `$actor_${who}`;
    sent.set(actorId, []);
    const send = (message: StreamMessage) => sent.get(actorId)!.push(JSON.stringify(message));
    sends.set(actorId, send);
    server.subscribe(actorId, send);
  }
  const watch = (hash: string, actorId: string, args: Record<string, unknown> = {}) =>
    server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args, watch: true }, actorId, sends.get(actorId));
  const runsOf = (hash: string, args: Record<string, unknown> = {}) =>
    server.inspectState().executions.filter((run) => run.hash === hash && JSON.stringify(run.args) === JSON.stringify(args));
  const resultFor = (hash: string, actorId: string, args: Record<string, unknown> = {}) =>
    JSON.stringify(runsOf(hash, args).find((run) => run.actors[actorId])?.result);

  // Ada and Bea, both on Web, watching Web's titles at the same moment.
  const web = { team: "team_web" };
  await Promise.all([watch(teamTitles.hash, "$actor_ada", web), watch(teamTitles.hash, "$actor_bea", web)]);
  check("teammates share a run the owner rule never decided", runsOf(teamTitles.hash, web).length === 1, String(runsOf(teamTitles.hash, web).length));

  // The same rows with the owner-only notes: each sees their own.
  await watch(teamNotes.hash, "$actor_ada", web);
  await watch(teamNotes.hash, "$actor_bea", web);
  check("…but a query that reads an owner-only field runs per caller", runsOf(teamNotes.hash, web).length === 2);
  check("…and the owner sees the notes", resultFor(teamNotes.hash, "$actor_ada", web) === JSON.stringify(["Dark mode:-", "Fix login:Safari"]), resultFor(teamNotes.hash, "$actor_ada", web));
  check("…where a teammate does not", resultFor(teamNotes.hash, "$actor_bea", web) === JSON.stringify(["Dark mode:-", "Fix login:-"]), resultFor(teamNotes.hash, "$actor_bea", web));

  // Every open issue: all on Web so far, so teammate decides every row.
  await watch(openTitles.hash, "$actor_ada");
  await watch(openTitles.hash, "$actor_bea");
  check("a query over every team shares while teammate decides every row", runsOf(openTitles.hash).length === 1);

  // Ada files an issue on iOS. Only her owner role lets her see it.
  for (const list of sent.values()) list.length = 0;
  server.commit(issue("issue_50", "Secret launch", "ada", "ios"));
  await server.functions.idle();
  check("a row only its owner may see splits the shared run", runsOf(openTitles.hash).length === 2, String(runsOf(openTitles.hash).length));
  check("…the owner sees it", resultFor(openTitles.hash, "$actor_ada") === JSON.stringify(["Dark mode", "Fix login", "Secret launch"]), resultFor(openTitles.hash, "$actor_ada"));
  check("…the teammate does not", resultFor(openTitles.hash, "$actor_bea") === JSON.stringify(["Dark mode", "Fix login"]), resultFor(openTitles.hash, "$actor_bea"));
  // Nothing of the row: its title, or any triple of it. (Its id does reach
  // her, in the read-set keys of her own run, which read the row to deny it.
  // That predates sharing by verdict and is a separate question.)
  const leaked = sent.get("$actor_bea")!.filter((message) => {
    const parsed = JSON.parse(message) as { result?: unknown; triples?: Triple[]; added?: Triple[] };
    const rows = [...(parsed.triples ?? []), ...(parsed.added ?? [])];
    return JSON.stringify(parsed.result ?? null).includes("Secret") || rows.some((triple) => triple[0] === "issue_50");
  });
  check("…and was never sent it", leaked.length === 0, leaked.join("\n"));
  check("…while the run the new row does not touch stays shared", runsOf(teamTitles.hash, web).length === 1);

  // After the split, each run still follows writes.
  const rename = server.transaction();
  rename.edit(Issue, "issue_17").title = "Fix sign-in";
  server.commit(rename);
  await server.functions.idle();
  check("after a split, both runs follow writes",
    resultFor(openTitles.hash, "$actor_ada") === JSON.stringify(["Dark mode", "Fix sign-in", "Secret launch"]) &&
      resultFor(openTitles.hash, "$actor_bea") === JSON.stringify(["Dark mode", "Fix sign-in"]),
    `${resultFor(openTitles.hash, "$actor_ada")} / ${resultFor(openTitles.hash, "$actor_bea")}`);

  // Joining another team asks nothing new of a run about Web: Bea stays on it.
  const join = server.transaction();
  join.edit(Member, "member_bea_ios").team = { _id: "team_ios" };
  join.edit(Member, "member_bea_ios").user = { _id: "user_bea" };
  server.commit(join);
  await server.functions.idle();
  check("a teammate on a second team still shares the team's run", runsOf(teamTitles.hash, web).length === 1, String(runsOf(teamTitles.hash, web).length));
  const asked = runsOf(teamTitles.hash, web)[0]?.asked.map((fact) => `${fact.question} → ${fact.answer}`) ?? [];
  check("…which asked one thing about its callers", JSON.stringify(asked) === JSON.stringify(["issue.teammate: team_web is mine → yes"]), JSON.stringify(asked));

  // Bea leaves Web. Her answer changes, so she alone moves; she now sees
  // only what she owns there.
  for (const list of sent.values()) list.length = 0;
  const leave = server.transaction();
  leave.delete("member_bea");
  server.commit(leave);
  await server.functions.idle();
  check("leaving a team moves only the caller who left", runsOf(teamTitles.hash, web).length === 2, String(runsOf(teamTitles.hash, web).length));
  check("…who now sees only the issue she owns", resultFor(teamTitles.hash, "$actor_bea", web) === JSON.stringify(["Dark mode"]), resultFor(teamTitles.hash, "$actor_bea", web));
  check("…while the team's run is unchanged", resultFor(teamTitles.hash, "$actor_ada", web) === JSON.stringify(["Dark mode", "Fix sign-in"]), resultFor(teamTitles.hash, "$actor_ada", web));
  check("…and nothing was sent to Ada", sent.get("$actor_ada")!.filter((message) => message.includes(teamTitles.hash)).length === 0, sent.get("$actor_ada")!.join("\n").slice(0, 400));

  // Cal, on iOS, watches Web's titles: he sees none. A Web issue is renamed
  // while he cannot see it, then he joins Web. His run must show the new
  // title, not one remembered from before he could see the row.
  await watch(teamTitles.hash, "$actor_cal", web);
  check("an outsider sees none of a team's issues", resultFor(teamTitles.hash, "$actor_cal", web) === JSON.stringify([]), resultFor(teamTitles.hash, "$actor_cal", web));
  const hidden = server.transaction();
  hidden.edit(Issue, "issue_18").title = "Dark theme";
  server.commit(hidden);
  await server.functions.idle();
  const joinWeb = server.transaction();
  joinWeb.edit(Member, "member_cal_web").team = { _id: "team_web" };
  joinWeb.edit(Member, "member_cal_web").user = { _id: "user_cal" };
  server.commit(joinWeb);
  await server.functions.idle();
  check("joining a team shows its rows as they are now", resultFor(teamTitles.hash, "$actor_cal", web) === JSON.stringify(["Dark theme", "Fix sign-in"]), resultFor(teamTitles.hash, "$actor_cal", web));
  check("…on the team's run, now that his answers match it", runsOf(teamTitles.hash, web).find((run) => run.actors["$actor_cal"])?.actors["$actor_ada"] === 1);

  // Leaving releases every run, shared or split.
  for (const [who] of people) server.functions.detach(`$actor_${who}`, sends.get(`$actor_${who}`)! as never);
  check("leaving releases every run", server.inspectState().executions.length === 0, String(server.inspectState().executions.length));
}

/**
 * A re-run that fails after a write (over its time budget, or the query
 * throws) must not take the server down. The re-runs after a write were
 * started without a handler, so the first one that threw ended the process.
 * Now the run keeps its last result, is retried, and the next write updates
 * it as usual.
 */
async function testFailedRerunKeepsServing(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => {
    const rows = await db.issues.where({ title: Fn.not("") });
    if (rows.some((row) => row.title === "boom")) throw new Error("boom");
    return rows.map((row) => row.title).sort();
  });
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  let last: unknown;
  const send = (message: StreamMessage) => {
    if (message.kind === "fn" && (message as { result?: unknown }).result !== undefined) last = (message as { result?: unknown }).result;
  };
  server.subscribe("user_a", send);
  await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true }, "user_a", send);
  const crashed: unknown[] = [];
  const onUnhandled = (reason: unknown) => crashed.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const boom = server.transaction();
  boom.edit(Issue, "issue_1").title = "boom";
  server.commit(boom);
  await server.functions.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  check("a re-run that throws does not end the server", crashed.length === 0, String(crashed[0]));
  check("…it is counted as failed", server.functions.stats.failed >= 1, String(server.functions.stats.failed));
  const fine = server.transaction();
  fine.edit(Issue, "issue_1").title = "B";
  server.commit(fine);
  await server.functions.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  check("…and the next write updates the watch", JSON.stringify(last) === JSON.stringify(["B"]), JSON.stringify(last));
  process.off("unhandledRejection", onUnhandled);
}

/**
 * The schema hash must not depend on what compiled the SDK. A rule is hashed
 * as text; one hashed by its own source read differently under tsx (spaces
 * stripped) and Vite (spaces kept), so a tsx server froze every browser
 * client as "outdated" on connect.
 */
async function testSchemaHashIgnoresCompiler(): Promise<void> {
  const { modelRules } = await import("../sdk/shared/schema.ts");
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Doc = AppSchema.from({ title: Schema.string() }).rules({ read: ["anyone"] });
  const app = AppSchema.build({ doc: Doc });
  const bySource = Object.entries(app.schema.entities).filter(([, entity]) => {
    const rule = modelRules(entity);
    return rule !== undefined && String(rule) === Function.prototype.toString.call(rule);
  });
  check("no rule is hashed by its compiled source", bySource.length === 0, bySource.map(([name]) => name).join(", "));
}

/**
 * `"anyone"` is the built-in role every caller holds: a signed-out caller and
 * a stranger both read the row. `[]` stays nobody, even with `update` listed,
 * and an app cannot name its own role "anyone".
 */
async function testAnyone(): Promise<void> {
  const { TripleServer: Server } = await import("../sdk/server/server.ts");
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() }, rawWrites: true });
  const Note = AppSchema.from({ title: Schema.string() }).rules({ read: ["anyone"], update: ["anyone"], create: [] });
  const app = AppSchema.build({ note: Note });
  const titles = app.query(async (db) => (await db.notes.where({}).select({ title: true })).map((row) => row.title));
  const server = new Server({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Note, "note_1").title = "Hello";
  server.commit(seed);
  const read = async (actorId: string) =>
    (await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {} }, actorId)).result as string[];
  check("anyone: a signed-out caller reads the row", (await read("")).join() === "Hello");
  check("anyone: a caller with no role reads the row", (await read("$actor_cy")).join() === "Hello");
  const set = (subject: string, id: string) =>
    server.transact({ kind: "transact", schema: app.schema.hash, mutationId: id, operations: [{ op: "set", subject, predicate: "note/title", value: "Hi" }] }, "$actor_cy");
  const edit = set("note_1", "a1");
  check("anyone: update listed with anyone allows the edit", edit.kind === "ack", JSON.stringify(edit));
  check("[] is nobody: create stays denied even though update is anyone", set("note_2", "a2").kind === "reject");
  let threw = "";
  try {
    (AppSchema.from({ title: Schema.string(), owner: Schema.ref("$actor") }) as any).roles({ anyone: ["owner", "=", "$actor"] });
  } catch (error) {
    threw = (error as Error).message;
  }
  check("an app cannot name a role anyone", threw.includes("built in"), threw);
}

/**
 * The inspect hook sees a write go through: its commit, the run it woke, the
 * re-run, and what the watching connection was sent. The snapshot shows the
 * live run with its read set and who shares it, and the connection's watch.
 */
async function testInspect(): Promise<void> {
  const { TripleServer: Server } = await import("../sdk/server/server.ts");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  const events: { type: string; [key: string]: unknown }[] = [];
  const server = new Server({ app, queries: defineRegistry({ [titles.hash]: titles }), inspect: (event) => events.push(event) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "One";
  seed.edit(Issue, "issue_1").status = "open";
  server.commit(seed);
  const send = (_message: StreamMessage) => {};
  server.subscribe("user_a", send);
  await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true }, "user_a", send);
  const state = server.inspectState();
  const execution = state.executions[0];
  check("the snapshot holds the store", state.triples.length === 2, String(state.triples.length));
  check("…the live run, shared by its caller, with a read set", state.executions.length === 1 && execution?.actors["user_a"] === 1 && (execution?.keys.length ?? 0) > 0, JSON.stringify(execution?.keys));
  check("…and the connection with its watch", state.connections.length === 1 && Object.keys(state.connections[0]!.watching).length === 1);

  events.length = 0;
  const write = server.transaction();
  write.edit(Issue, "issue_1").title = "One, renamed";
  server.commit(write);
  await server.functions.idle();
  await tick();
  const types = events.map((event) => event.type);
  check("a write is seen committed, matched, re-run and delivered, in that order",
    JSON.stringify(types.filter((type) => ["commit", "match", "rerun", "deliver"].includes(type))) === JSON.stringify(["commit", "match", "rerun", "deliver"]),
    types.join(","));
  const match = events.find((event) => event.type === "match") as { woke: string[] } | undefined;
  check("…the match names the run it woke", match?.woke[0] === execution?.id);
  const deliver = events.find((event) => event.type === "deliver") as { kind: string; bytes: number } | undefined;
  check("…and the delivery says what was sent", deliver?.kind === "whole" && (deliver?.bytes ?? 0) > 0, JSON.stringify(deliver));
}

/**
 * A connection that closes without unwatching releases its watches. Before,
 * only an unwatch message did, so every closed tab left its executions cached
 * and re-running on writes for as long as the server lived.
 */
async function testDisconnectReleases(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  // Closed tabs release their watches: retired at once here, not kept for a return.
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }), fnLingerMs: 0 });
  const write = (id: string) => {
    const tx = server.transaction();
    tx.edit(Issue, id).title = id;
    tx.edit(Issue, id).status = "open";
    server.commit(tx);
  };
  write("issue_1");
  const sendA = (_message: StreamMessage) => {};
  const sendB = (_message: StreamMessage) => {};
  const stopA = server.subscribe("user_a", sendA);
  const stopB = server.subscribe("user_a", sendB);
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: titles.hash, args: {}, watch: true };
  await server.functions.watch(request, "user_a", sendA);
  await server.functions.watch(request, "user_a", sendB);

  stopA();
  server.functions.resetStats();
  write("issue_2");
  await server.functions.idle();
  check("one closed tab does not stop the other tab's watch", server.functions.stats.runs > 0, String(server.functions.stats.runs));

  stopB();
  server.functions.resetStats();
  write("issue_3");
  await server.functions.idle();
  check("with every tab closed, a write re-runs nothing", server.functions.stats.runs === 0, String(server.functions.stats.runs));
}

/**
 * A client process that exits closes its side of the TCP connection without a
 * WebSocket close frame. The server used to keep such a half-open connection,
 * and every query it watched, until its next write to it failed.
 */
async function testHalfOpenSocketReleases(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { connect } = await import("node:net");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  // A closed connection releases its watches: retired at once here, not kept for a return.
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }), fnLingerMs: 0 });
  const write = (id: string) => {
    const tx = server.transaction();
    tx.edit(Issue, id).title = id;
    tx.edit(Issue, id).status = "open";
    server.commit(tx);
  };
  write("issue_1");
  const port = 40_000 + Math.floor(Math.random() * 10_000);
  const listener = await listenTripleSockets(server, port);
  // A client-to-server text frame, masked with a zero key so the payload is unchanged.
  const frame = (text: string) => {
    const payload = Buffer.from(text);
    const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([head, Buffer.alloc(4), payload]);
  };
  const socket = connect(port, "127.0.0.1");
  let received = "";
  socket.on("data", (chunk) => (received += chunk.toString("latin1")));
  await new Promise((done) => socket.once("connect", done));
  socket.write(`GET /api/ws?actorId=user_a HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  socket.write(frame(JSON.stringify({ op: "subscribe" })));
  socket.write(frame(JSON.stringify({ op: "fn", id: 1, body: { kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true } })));
  for (let i = 0; i < 100 && !received.includes('"op":"reply"'); i++) await new Promise((done) => setTimeout(done, 10));
  check("a raw socket watches a query", received.includes('"op":"reply"'));

  server.functions.resetStats();
  write("issue_2");
  await server.functions.idle();
  check("…which re-runs on a write while connected", server.functions.stats.runs > 0, String(server.functions.stats.runs));

  socket.end();
  await new Promise((done) => setTimeout(done, 100));
  server.functions.resetStats();
  write("issue_3");
  await server.functions.idle();
  check("after the client ends its side of TCP, a write re-runs nothing", server.functions.stats.runs === 0, String(server.functions.stats.runs));
  socket.destroy();
  await listener.close();
}

/** Text frames from a server, after the handshake. Returns the texts and what is left over. */
function serverFrames(buffer: Buffer): { texts: string[]; rest: Buffer } {
  const texts: string[] = [];
  let rest = buffer;
  for (;;) {
    if (rest.length < 2) break;
    let length = rest[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) break;
      length = rest.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (rest.length < 10) break;
      length = Number(rest.readBigUInt64BE(2));
      offset = 10;
    }
    if (rest.length < offset + length) break;
    texts.push(rest.subarray(offset, offset + length).toString("utf8"));
    rest = rest.subarray(offset + length);
  }
  return { texts, rest };
}

/**
 * A client that stops reading (a frozen tab, a dead network) must not make the
 * server buffer every update for it. Past the hold mark, live-query updates are
 * held and replaced by newer ones; when the client reads again it gets the
 * latest result. Past the close mark, the server closes the connection.
 */
async function testSlowConsumer(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { connect } = await import("node:net");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ status: "open" }).select({ title: true })).map((row) => row.title));
  const frame = (text: string) => {
    const payload = Buffer.from(text);
    const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    return Buffer.concat([head, Buffer.alloc(4), payload]);
  };
  const run = async (limits: { holdBytes: number; closeBytes: number }) => {
    const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
    const seed = server.transaction();
    for (let i = 0; i < 1500; i++) {
      seed.edit(Issue, `issue_${i}`).title = `An issue title long enough to weigh something ${i}`;
      seed.edit(Issue, `issue_${i}`).status = "open";
    }
    server.commit(seed);
    const port = 40_000 + Math.floor(Math.random() * 10_000);
    const listener = await listenTripleSockets(server, port, { limits });
    const socket = connect(port, "127.0.0.1");
    let received: Buffer = Buffer.alloc(0);
    let handshaken = false;
    const texts: string[] = [];
    let closed = false;
    socket.on("close", () => (closed = true));
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!handshaken) {
        const end = received.indexOf("\r\n\r\n");
        if (end < 0) return;
        received = received.subarray(end + 4);
        handshaken = true;
      }
      const { texts: more, rest } = serverFrames(received);
      texts.push(...more);
      received = rest;
    });
    await new Promise((done) => socket.once("connect", done));
    socket.write(`GET /api/ws?actorId=user_a HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    socket.write(frame(JSON.stringify({ op: "subscribe" })));
    socket.write(frame(JSON.stringify({ op: "fn", id: 1, body: { kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true } })));
    for (let i = 0; i < 200 && !texts.some((text) => text.includes('"op":"reply"')); i++) await new Promise((done) => setTimeout(done, 10));
    // Stop reading: the kernel buffers fill, then the server's own buffer.
    socket.pause();
    for (let i = 0; i < 80; i++) {
      const tx = server.transaction();
      tx.edit(Issue, `issue_${i}`).title = `Renamed ${i}`;
      server.commit(tx);
      await server.functions.idle();
      await new Promise((done) => setTimeout(done, 2));
    }
    const final = (await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {} }, "user_a")).result;
    socket.resume();
    const latest = () => {
      const updates = texts.map((text) => JSON.parse(text) as { kind?: string; result?: unknown }).filter((m) => m.kind === "fn" && m.result !== undefined);
      return updates[updates.length - 1]?.result;
    };
    for (let i = 0; i < 300 && !closed && JSON.stringify(latest()) !== JSON.stringify(final); i++) await new Promise((done) => setTimeout(done, 10));
    const outcome = { stats: { ...listener.stats }, closed, caughtUp: JSON.stringify(latest()) === JSON.stringify(final) };
    socket.destroy();
    await listener.close();
    return outcome;
  };

  const held = await run({ holdBytes: 64 * 1024, closeBytes: 512 * 1024 * 1024 });
  check("a client that stops reading has its updates held", held.stats.held > 0, JSON.stringify(held.stats));
  check("…newer updates replace held ones instead of queueing", held.stats.replaced > 0, JSON.stringify(held.stats));
  check("…and when it reads again it gets the latest result", held.caughtUp && !held.closed);

  const cut = await run({ holdBytes: 512 * 1024 * 1024, closeBytes: 256 * 1024 });
  check("past the close mark the server closes the connection", cut.stats.closed > 0 && cut.closed, JSON.stringify(cut.stats));
}

/**
 * Over a real WebSocket, a list watch receives row patches, not the whole list,
 * and its result stays equal to an uncached run through edits, inserts and
 * removals. A raw in-process subscriber that never asked for patches still
 * gets whole results.
 */
async function testResultPatches(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { WebSocketTransport } = await import("../sdk/client/transport.ts");
  const AppSchema = Schema.configure({ rawWrites: true });
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const open = app.query(async (db) => (await db.issues.where({ status: "open" })).map((row) => ({ id: row._id, title: row.title })));
  const server = new TripleServer({ app, queries: defineRegistry({ [open.hash]: open }) });
  const seed = server.transaction();
  for (let i = 0; i < 200; i++) {
    seed.edit(Issue, `issue_${String(i).padStart(3, "0")}`).title = `Issue ${i} with a reasonably long title`;
    seed.edit(Issue, `issue_${String(i).padStart(3, "0")}`).status = "open";
  }
  server.commit(seed);
  const port = 40_000 + Math.floor(Math.random() * 10_000);
  const listener = await listenTripleSockets(server, port);
  const raw: unknown[] = [];
  server.subscribe("user_raw", (message: StreamMessage) => {
    if (message.kind === "fn") raw.push(message);
  });
  await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: open.hash, args: {}, watch: true }, "user_raw");
  const transport = new WebSocketTransport(`ws://127.0.0.1:${port}/api/ws?actorId=user_a`);
  const client = new TripleClient({ app, transport });
  client.connect();
  const live = client.watch(open);
  await live.ready;
  const fresh = async () => (await executeFunctionQuery({ query: open, args: {}, store: server.storage, schema: app.schema })).result;
  let mismatches = 0;
  const writes: ((tx: ReturnType<typeof server.transaction>) => void)[] = [
    (tx) => { tx.edit(Issue, "issue_010").title = "Changed in the middle"; },
    (tx) => { tx.edit(Issue, "issue_500").title = "A new row"; tx.edit(Issue, "issue_500").status = "open"; },
    (tx) => { tx.edit(Issue, "issue_000").status = "done"; },
    (tx) => { tx.edit(Issue, "issue_100").status = "done"; tx.edit(Issue, "issue_150").title = "Two at once"; },
  ];
  const before = server.functions.stats.bytes;
  for (const write of writes) {
    const tx = server.transaction();
    write(tx);
    server.commit(tx);
    await server.functions.idle();
    for (let i = 0; i < 50 && JSON.stringify(live.data) !== JSON.stringify(await fresh()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    if (JSON.stringify(live.data) !== JSON.stringify(await fresh())) mismatches++;
  }
  // The raw subscriber's whole results are counted too; take them out.
  const rawBytes = (raw as object[]).reduce((sum, message) => sum + JSON.stringify(message).length, 0);
  const sent = server.functions.stats.bytes - before - rawBytes;
  check("a patched list stays equal to an uncached run", mismatches === 0, `${mismatches} of ${writes.length}`);
  const fullSize = JSON.stringify(await fresh()).length;
  check("…and the updates are far smaller than whole lists", sent < (fullSize * writes.length) / 2, `${sent} bytes for ${writes.length} writes; one whole list is ${fullSize}`);
  const rawWhole = (raw as { result?: unknown; patch?: unknown }[]).filter((message) => message.patch === undefined && message.result !== undefined);
  check("a subscriber that never asked for patches gets whole results", rawWhole.length >= writes.length && (raw as { patch?: unknown }[]).every((message) => message.patch === undefined));
  client.disconnect();
  await listener.close();
}

/**
 * A caller moved to another run (their answers changed) gets that run's
 * result, whose version can be older than what they were last sent: a run's
 * version is when it last changed. The client compared versions across runs
 * and dropped it, and showed the old run's result for good.
 */
async function testMovedToAnOlderRun(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.ref(Team) }).roles({ teammate: ["team.members.user.actor", "=", "$actor"] }).rules({ read: ["teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const titles = app.query(async (db, _ctx, { team }: { team: string }) =>
    (await db.issues.where({ team: { _id: team } as never }).select({ title: true })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_ios").name = "iOS";
  for (const [who, team] of [["ada", "team_web"], ["bea", "team_web"], ["cal", "team_ios"]] as const) {
    server.actor.upsert(who, { isAdmin: false });
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
    seed.edit(Member, `member_${who}`).team = { _id: team };
    seed.edit(Member, `member_${who}`).user = { _id: `user_${who}` };
  }
  seed.edit(Issue, "issue_1").title = "One";
  seed.edit(Issue, "issue_1").team = { _id: "team_web" };
  server.commit(seed);
  const inProcess = (actorId: string): Transport => ({
    transact: async (message) => server.transact(message, actorId),
    broadcast: async () => {},
    fn: async (message) => (message.watch ? server.functions.watch(message, actorId) : server.functions.run(message, actorId)),
    fnUnwatch: async (message) => server.functions.unwatch(message, actorId),
    stream: (onMessage) => server.subscribe(actorId, onMessage),
  });
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 10));
    return done();
  };
  const clients = ["ada", "bea", "cal"].map((who) => new TripleClient({ app, transport: inProcess(`$actor_${who}`), actor: `$actor_${who}` }));
  const lives = clients.map((client) => {
    client.connect();
    return client.watch(titles, { team: "team_web" });
  });
  await until(() => lives.every((live) => live.status === "confirmed"));
  // Cal's run (Web is not his) stays at its first version; the team's moves on.
  for (const title of ["Two", "Three", "Four"]) {
    const tx = server.transaction();
    tx.edit(Issue, "issue_1").title = title;
    server.commit(tx);
    await server.functions.idle();
  }
  await until(() => JSON.stringify(lives[1]!.data) === JSON.stringify(["Four"]));
  const leave = server.transaction();
  leave.delete("member_bea");
  server.commit(leave);
  await server.functions.idle();
  check("a caller moved onto an older run shows that run's result", await until(() => JSON.stringify(lives[1]!.data) === JSON.stringify([])), JSON.stringify(lives[1]!.data));
  check("…while the team still sees its issue", JSON.stringify(lives[0]!.data) === JSON.stringify(["Four"]));
  for (const client of clients) client.disconnect();
}

/**
 * Everyone watching a run leaves (a dropped connection releases its
 * watches) and comes back a moment later with their cursor. The run was
 * retired at once and started over from scratch; it is kept for a while,
 * re-running on writes, and answers with what changed since. Kept past the
 * linger, it is retired.
 */
async function testRunKeptForReturn(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }), fnLingerMs: 300 });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  const request = { kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true } as never;
  const first = await server.functions.watch(request, "user_a");
  server.functions.unwatch({ kind: "fnUnwatch", schema: app.schema.hash, hash: titles.hash, args: {} }, "user_a");
  const runs = () => server.functions.inspectState().executions.length;
  check("a run everyone left is kept for a while", runs() === 1, String(runs()));
  const tx = server.transaction();
  tx.edit(Issue, "issue_1").title = "B";
  server.commit(tx);
  await server.functions.idle();
  const back = await server.functions.watch({ ...(request as object), since: first.version, run: first.run } as never, "user_a");
  check("…and its caller, back with their cursor, gets what changed since", back.run === first.run && back.reset === false && JSON.stringify(back.result) === JSON.stringify(["B"]), JSON.stringify({ run: back.run, reset: back.reset, result: back.result }));
  server.functions.unwatch({ kind: "fnUnwatch", schema: app.schema.hash, hash: titles.hash, args: {} }, "user_a");
  await new Promise((resolve) => setTimeout(resolve, 450));
  check("…and retired once nobody came back", runs() === 0, String(runs()));
}

/**
 * A caller who is not on a team looks at its issues. "teammate" is false for
 * every row, so the rule narrows to "owner": they see exactly the issues
 * they own, decided by one field per row rather than the rule per row, and
 * an issue that becomes theirs (or stops being) shows up (or goes).
 */
async function testNarrowedToOwner(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), priority: Schema.number(), team: Schema.ref(Team), owner: Schema.ref(User) })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["owner", "teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const board = app.query(async (db, _ctx, { team }: { team: string }) =>
    (await db.issues.where({ team: { _id: team } as never }).orderBy("priority", "desc").limit(3).select({ title: true })).map((row) => row.title));
  const count = app.query(async (db, _ctx, { team }: { team: string }) => (await db.issues.where({ team: { _id: team } as never })).length);
  const server = new TripleServer({ app, queries: defineRegistry({ [board.hash]: board, [count.hash]: count }) });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_ios").name = "iOS";
  for (const [who, team] of [["ada", "team_web"], ["cal", "team_ios"]] as const) {
    server.actor.upsert(who, { isAdmin: false });
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
    seed.edit(Member, `member_${who}`).team = { _id: team };
    seed.edit(Member, `member_${who}`).user = { _id: `user_${who}` };
  }
  for (let index = 1; index <= 6; index++) {
    const row = seed.edit(Issue, `issue_${index}`);
    row.title = `Issue ${index}`;
    row.priority = index;
    row.team = { _id: "team_web" };
    row.owner = { _id: index === 2 ? "user_cal" : "user_ada" };
  }
  server.commit(seed);
  const inProcess = (actorId: string): Transport => ({
    transact: async (message) => server.transact(message, actorId),
    broadcast: async () => {},
    fn: async (message) => (message.watch ? server.functions.watch(message, actorId) : server.functions.run(message, actorId)),
    fnUnwatch: async (message) => server.functions.unwatch(message, actorId),
    stream: (onMessage) => server.subscribe(actorId, onMessage),
  });
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 10));
    return done();
  };
  const [ada, cal] = ["ada", "cal"].map((who) => {
    const client = new TripleClient({ app, transport: inProcess(`$actor_${who}`), actor: `$actor_${who}` });
    client.connect();
    return client;
  }) as [TripleClient, TripleClient];
  const adaBoard = ada.watch(board, { team: "team_web" });
  const calBoard = cal.watch(board, { team: "team_web" });
  const calCount = cal.watch(count, { team: "team_web" });
  const shows = (live: { data: unknown }, expected: unknown) => JSON.stringify(live.data) === JSON.stringify(expected);
  await until(() => shows(adaBoard, ["Issue 6", "Issue 5", "Issue 4"]) && shows(calBoard, ["Issue 2"]) && shows(calCount, 1));
  check("a member sees the team's top issues", shows(adaBoard, ["Issue 6", "Issue 5", "Issue 4"]), JSON.stringify(adaBoard.data));
  check("someone not on the team sees only the issues they own", shows(calBoard, ["Issue 2"]) && shows(calCount, 1), `${JSON.stringify(calBoard.data)} ${JSON.stringify(calCount.data)}`);
  const give = server.transaction();
  give.edit(Issue, "issue_5").owner = { _id: "user_cal" };
  server.commit(give);
  check("…an issue that becomes theirs shows up", await until(() => shows(calBoard, ["Issue 5", "Issue 2"]) && shows(calCount, 2)), `${JSON.stringify(calBoard.data)} ${JSON.stringify(calCount.data)}`);
  const take = server.transaction();
  take.edit(Issue, "issue_2").owner = { _id: "user_ada" };
  server.commit(take);
  check("…and one that stops being theirs goes", await until(() => shows(calBoard, ["Issue 5"]) && shows(calCount, 1)), `${JSON.stringify(calBoard.data)} ${JSON.stringify(calCount.data)}`);
  check("…while the member's board is the whole team's", shows(adaBoard, ["Issue 6", "Issue 5", "Issue 4"]), JSON.stringify(adaBoard.data));
  ada.disconnect();
  cal.disconnect();
}

/**
 * A cursor is a version of the store, which every run shares. A client whose
 * triples came from one run asked another with its cursor (it was moved, or
 * its run ended while it was offline): the version was in the other run's
 * history, and it was sent a diff against triples it never had. A cursor
 * says which run it is from, and one from another run gets everything.
 */
async function testCursorFromAnotherRun(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.ref(Team) }).roles({ teammate: ["team.members.user.actor", "=", "$actor"] }).rules({ read: ["teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") }).select({ title: true })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_ios").name = "iOS";
  for (const [who, team] of [["ada", "team_web"], ["cal", "team_ios"]] as const) {
    server.actor.upsert(who, { isAdmin: false });
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
    seed.edit(Member, `member_${who}`).team = { _id: team };
    seed.edit(Member, `member_${who}`).user = { _id: `user_${who}` };
  }
  seed.edit(Issue, "issue_web").title = "Web 0";
  seed.edit(Issue, "issue_web").team = { _id: "team_web" };
  seed.edit(Issue, "issue_ios").title = "iOS 0";
  seed.edit(Issue, "issue_ios").team = { _id: "team_ios" };
  server.commit(seed);
  const ask = (actorId: string, extra: Record<string, unknown> = {}) =>
    server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {}, watch: true, ...extra } as never, actorId);
  const ada = await ask("$actor_ada");
  const cal = await ask("$actor_cal");
  check("two callers who see different rows are on two runs", ada.run !== cal.run, `${ada.run} ${cal.run}`);
  // Both runs change at the same two versions.
  const versions: number[] = [];
  for (const step of [1, 2]) {
    const tx = server.transaction();
    tx.edit(Issue, "issue_web").title = `Web ${step}`;
    tx.edit(Issue, "issue_ios").title = `iOS ${step}`;
    server.commit(tx);
    await server.functions.idle();
    versions.push(server.storage.version);
  }
  const sameRun = await ask("$actor_cal", { since: versions[0], run: cal.run });
  check("a cursor from the caller's own run gets what changed since", sameRun.reset === false, JSON.stringify({ reset: sameRun.reset }));
  const otherRun = await ask("$actor_cal", { since: versions[0], run: ada.run });
  check("a cursor from another run gets everything", otherRun.reset === true && JSON.stringify(otherRun.triples?.map((triple) => triple[2]).filter((value) => typeof value === "string" && value.startsWith("iOS"))) === JSON.stringify(["iOS 2"]), JSON.stringify({ reset: otherRun.reset, added: otherRun.added }));
}

/**
 * A caller unwatches while being moved to another run. The move awaited the
 * new run with the caller's watch still pointing at the run they had left:
 * the unwatch released that one (where they no longer were), and the new
 * run kept them for good, re-running for nobody.
 */
async function testUnwatchedWhileMoving(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.ref(Team) }).roles({ teammate: ["team.members.user.actor", "=", "$actor"] }).rules({ read: ["teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  // Held while `gate` is set: the run a move awaits is still starting.
  let gate: Promise<void> | undefined;
  const titles = app.query(async (db, _ctx, { team }: { team: string }) => {
    if (gate) await gate;
    return (await db.issues.where({ team: { _id: team } as never }).select({ title: true })).map((row) => row.title).sort();
  });
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  for (const who of ["ada", "bea"]) {
    server.actor.upsert(who, { isAdmin: false });
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
    seed.edit(Member, `member_${who}`).team = { _id: "team_web" };
    seed.edit(Member, `member_${who}`).user = { _id: `user_${who}` };
  }
  seed.edit(Issue, "issue_1").title = "One";
  seed.edit(Issue, "issue_1").team = { _id: "team_web" };
  server.commit(seed);
  const inProcess = (actorId: string): Transport => ({
    transact: async (message) => server.transact(message, actorId),
    broadcast: async () => {},
    fn: async (message) => (message.watch ? server.functions.watch(message, actorId) : server.functions.run(message, actorId)),
    fnUnwatch: async (message) => server.functions.unwatch(message, actorId),
    stream: (onMessage) => server.subscribe(actorId, onMessage),
  });
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 10));
    return done();
  };
  const clients = ["ada", "bea"].map((who) => new TripleClient({ app, transport: inProcess(`$actor_${who}`), actor: `$actor_${who}` }));
  const lives = clients.map((client) => {
    client.connect();
    return client.watch(titles, { team: "team_web" });
  });
  await until(() => lives.every((live) => live.status === "confirmed"));
  // Bea leaves the team: her answers change, and she is moved to a run of
  // her own, which waits at the gate. She closes the view meanwhile.
  let open!: () => void;
  gate = new Promise((resolve) => (open = resolve));
  const leave = server.transaction();
  leave.delete("member_bea");
  server.commit(leave);
  await new Promise((resolve) => setTimeout(resolve, 50));
  lives[1]!.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate = undefined;
  open();
  await server.functions.idle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const carrying = server.functions.inspectState().executions.filter((run) => Object.keys(run.actors).includes("$actor_bea"));
  check("a caller who unwatched while being moved is on no run", carrying.length === 0, JSON.stringify(carrying.map((run) => run.actors)));
  check("…and the team's run still serves the rest", JSON.stringify(lives[0]!.data) === JSON.stringify(["One"]), JSON.stringify(lives[0]!.data));
  for (const client of clients) client.disconnect();
}

/**
 * A client that reconnects resumes its watches on the new connection, and
 * the old connection's close can reach the server after that. The resume
 * did not count the new connection's watch, so the close took the count to
 * zero, the run was released, and the new connection got nothing more.
 */
async function testResumeBeforeOldClose(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") })).map((row) => row.title));
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: titles.hash, args: {}, watch: true };
  const oldSend = (_message: StreamMessage) => {};
  const stopOld = server.subscribe("user_a", oldSend);
  await server.functions.watch(request, "user_a", oldSend as never);
  let latest: unknown;
  const newSend = (message: StreamMessage) => {
    const result = (message as { result?: unknown }).result;
    if (message.kind === "fn" && result !== undefined) latest = result;
  };
  server.subscribe("user_a", newSend);
  await server.functions.watch({ ...request, resume: true, since: 1 }, "user_a", newSend as never);
  stopOld();
  const write = server.transaction();
  write.edit(Issue, "issue_1").title = "B";
  server.commit(write);
  await server.functions.idle();
  check("a watch resumed on a new connection outlives the old connection's close", JSON.stringify(latest) === JSON.stringify(["B"]), JSON.stringify(latest));
  check("…and stays one run", server.inspectState().executions.length === 1);
}

/**
 * An unwatch counts only on the connection that holds the watch. One that
 * holds none (a tab whose socket's watches went with an earlier close)
 * took away another tab's watch of the same query.
 */
async function testUnwatchFromAnotherConnection(): Promise<void> {
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") })).map((row) => row.title));
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: titles.hash, args: {}, watch: true };
  let latest: unknown;
  const tab = (message: StreamMessage) => {
    const result = (message as { result?: unknown }).result;
    if (message.kind === "fn" && result !== undefined) latest = result;
  };
  server.subscribe("user_a", tab);
  await server.functions.watch(request, "user_a", tab as never);
  const otherTab = (_message: StreamMessage) => {};
  server.subscribe("user_a", otherTab);
  server.functions.unwatch({ kind: "fnUnwatch", schema: app.schema.hash, hash: titles.hash, args: {} }, "user_a", otherTab as never);
  const write = server.transaction();
  write.edit(Issue, "issue_1").title = "B";
  server.commit(write);
  await server.functions.idle();
  check("an unwatch from a connection that holds no such watch leaves another tab's alone", JSON.stringify(latest) === JSON.stringify(["B"]), JSON.stringify(latest));
}

/**
 * A view closed while its re-watch after a reconnect was in flight sent two
 * unwatches: one for the watch on the old socket (already gone with it) and
 * one when the reply came. The second took away a newer view's watch of the
 * same query, which then showed live and never updated. In the 1000-user
 * simulator, a person's board and count after the reconnect storm.
 */
async function testCloseDuringRewatch(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { WebSocketTransport } = await import("../sdk/client/transport.ts");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") })).map((row) => row.title));
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  const until = async (done: () => boolean, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 20));
    return done();
  };
  const port = 40_000 + Math.floor(Math.random() * 10_000);
  let listener = await listenTripleSockets(server, port);
  const client = new TripleClient({ app, transport: new WebSocketTransport(`ws://127.0.0.1:${port}/api/ws?actorId=user_a`) });
  client.connect();
  const first = client.watch(titles);
  await until(() => first.status === "confirmed");
  // The next watch the server takes, the re-watch after reconnecting, is
  // counted at once and answered only when let go.
  const watch = server.functions.watch.bind(server.functions);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  server.functions.watch = async (...args) => {
    const reply = await watch(...args);
    if (!held) {
      held = true;
      await released;
    }
    return reply;
  };
  await listener.close();
  listener = await listenTripleSockets(server, port);
  await until(() => held);
  first.close();
  const second = client.watch(titles);
  await until(() => second.status === "confirmed");
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  server.functions.watch = watch;
  const write = server.transaction();
  write.edit(Issue, "issue_1").title = "B";
  server.commit(write);
  check("a view closed during its re-watch leaves a newer view's watch on the server", await until(() => JSON.stringify(second.data) === JSON.stringify(["B"])), JSON.stringify(second.data));
  const watching = () => server.functions.inspectState().executions.reduce((sum, exec) => sum + (exec.actors["user_a"] ?? 0), 0);
  check("…and its own is let go: one watch on the server", await until(() => watching() === 1), JSON.stringify(server.functions.inspectState().executions.map((exec) => exec.actors)));
  client.disconnect();
  await listener.close();
}

/**
 * A write that only touches rows a run's caller may not see does not re-run
 * it. A new urgent issue on one team woke every person's urgent list, one
 * run per set of teams, each to find the row hidden: 398 re-runs for one
 * write at 1000 simulated people. What the re-run would have learned is
 * still learned: a caller who can see the row is moved off a shared run and
 * shown it, and a row that later becomes visible wakes the run.
 */
async function testUnseenWrites(): Promise<void> {
  const { app, User, Team, Member, Issue } = teamApp();
  const urgentIds = app.query(async (db) => (await db.issues.where({ title: "Urgent" })).map((row) => row._id).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [urgentIds.hash]: urgentIds }), fnLingerMs: 0 });
  const seed = server.transaction();
  for (const team of ["team_1", "team_2", "team_7"]) seed.edit(Team, team).name = team;
  const people: [string, string[]][] = [["a", ["team_1"]], ["b", ["team_2"]], ["c", ["team_1", "team_7"]]];
  for (const [who, teams] of people) {
    seed.edit(app.$actor, `$actor_${who}`).isAdmin = false;
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` } as never;
    for (const team of teams) {
      const member = seed.edit(Member, `member_${who}_${team}`);
      member.team = { _id: team } as never;
      member.user = { _id: `user_${who}` } as never;
    }
  }
  for (const [id, team] of [["issue_1", "team_1"], ["issue_2", "team_2"]] as const) {
    seed.edit(Issue, id).title = "Urgent";
    seed.edit(Issue, id).team = { _id: team } as never;
  }
  server.commit(seed);
  const shown = new Map<string, unknown>();
  const request = { kind: "fn" as const, schema: app.schema.hash, hash: urgentIds.hash, args: {}, watch: true };
  for (const [who] of people) {
    const actorId = `$actor_${who}`;
    const send = (message: StreamMessage) => {
      const result = (message as { result?: unknown }).result;
      if (message.kind === "fn" && result !== undefined) shown.set(who, result);
    };
    server.subscribe(actorId, send);
    shown.set(who, (await server.functions.watch(request, actorId, send as never)).result);
  }
  const ids = (who: string) => JSON.stringify(shown.get(who));
  check("unseen: each person sees their teams' urgent issues", ids("a") === '["issue_1"]' && ids("b") === '["issue_2"]' && ids("c") === '["issue_1"]', `${ids("a")} ${ids("b")} ${ids("c")}`);
  const runOf = (who: string) => server.functions.inspectState().executions.find((exec) => `$actor_${who}` in exec.actors)?.id;
  check("…a and c share a run: no team_7 issue has been asked about yet", runOf("a") === runOf("c"));

  const write = async (edit: (tx: ReturnType<typeof server.transaction>) => void) => {
    const tx = server.transaction();
    edit(tx);
    server.commit(tx);
    await server.functions.idle();
  };
  const unseenBefore = server.functions.stats.unseen;
  const runsBefore = server.functions.stats.runs;
  await write((tx) => {
    tx.edit(Issue, "issue_3").title = "Urgent";
    tx.edit(Issue, "issue_3").team = { _id: "team_7" } as never;
  });
  check("a new urgent issue on team_7 does not re-run the runs that may not see it", server.functions.stats.unseen - unseenBefore === 2, `unseen ${server.functions.stats.unseen - unseenBefore}, runs ${server.functions.stats.runs - runsBefore}`);
  check("…c, on team_7, is moved off the shared run and shown it", ids("c") === '["issue_1","issue_3"]' && runOf("a") !== runOf("c"), `${ids("c")}`);
  check("…a and b are not", ids("a") === '["issue_1"]' && ids("b") === '["issue_2"]', `${ids("a")} ${ids("b")}`);

  await write((tx) => {
    tx.edit(Issue, "issue_3").team = { _id: "team_1" } as never;
  });
  check("the hidden issue moved to a's team wakes a's run and shows", ids("a") === '["issue_1","issue_3"]', ids("a"));

  await write((tx) => {
    tx.edit(Issue, "issue_4").title = "Urgent";
    tx.edit(Issue, "issue_4").team = { _id: "team_2" } as never;
  });
  check("a new urgent issue on a team already asked about: b sees it, a does not", ids("b") === '["issue_2","issue_4"]' && ids("a") === '["issue_1","issue_3"]', `${ids("a")} ${ids("b")}`);

  await write((tx) => {
    tx.edit(Issue, "issue_1").title = "Calm";
  });
  check("an issue a sees leaving the find still leaves a's list", ids("a") === '["issue_3"]', ids("a"));
}

/**
 * A write to a row a run found but may not show does not re-run it: urgent
 * issues across every team woke every caller's run when any urgent issue
 * changed status, though most of them could not see it. What decides the
 * row's visibility still wakes it, and a row that becomes visible shows.
 */
async function testHiddenRowsDoNotWake(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") }).rules({ read: ["anyone"] });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = { team: FieldBuilder<"ref", false, false, TeamFields>; user: FieldBuilder<"ref", false, false, typeof User> };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string(), priority: Schema.number(), team: Schema.ref(Team) })
    .roles({ teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({ read: ["teammate"] });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const urgent = app.query(async (db) => (await db.issues.where({ priority: 4, status: "open" }).select({ title: true })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [urgent.hash]: urgent }) });
  server.actor.upsert("ada", { isAdmin: false });
  const seed = server.transaction();
  seed.edit(Team, "team_web").name = "Web";
  seed.edit(Team, "team_ios").name = "iOS";
  seed.edit(User, "user_ada").name = "Ada";
  seed.edit(User, "user_ada").actor = { _id: "$actor_ada" };
  seed.edit(Member, "member_ada").team = { _id: "team_web" };
  seed.edit(Member, "member_ada").user = { _id: "user_ada" };
  for (const [id, team] of [["issue_1", "team_web"], ["issue_2", "team_ios"]] as const) {
    seed.edit(Issue, id).title = id;
    seed.edit(Issue, id).status = "open";
    seed.edit(Issue, id).priority = 4;
    seed.edit(Issue, id).team = { _id: team };
  }
  server.commit(seed);
  let last: unknown;
  const send = (message: StreamMessage) => {
    const result = (message as { result?: unknown }).result;
    if (message.kind === "fn" && result !== undefined) last = result;
  };
  server.subscribe("$actor_ada", send);
  last = (await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: urgent.hash, args: {}, watch: true }, "$actor_ada", send)).result;
  check("a run shows only the urgent issues its caller may see", JSON.stringify(last) === JSON.stringify(["issue_1"]), JSON.stringify(last));
  const write = async (edit: (tx: ReturnType<typeof server.transaction>) => void) => {
    server.functions.resetStats();
    const tx = server.transaction();
    edit(tx);
    server.commit(tx);
    await server.functions.idle();
    return server.functions.stats.runs;
  };
  check("a hidden urgent issue closing does not re-run it", (await write((tx) => { tx.edit(Issue, "issue_2").status = "done"; })) === 0);
  check("…nor one renamed", (await write((tx) => { tx.edit(Issue, "issue_2").title = "Renamed"; })) === 0);
  check("a visible one closing does", (await write((tx) => { tx.edit(Issue, "issue_1").status = "done"; })) === 1);
  await write((tx) => { tx.edit(Issue, "issue_2").status = "open"; });
  await write((tx) => { tx.edit(Issue, "issue_2").team = { _id: "team_web" }; });
  check("…and a hidden one moving to the caller's team shows", JSON.stringify(last) === JSON.stringify(["Renamed"]), JSON.stringify(last));
}

/**
 * A query whose triples are far more than its result (a count over hundreds
 * of rows) is sent without them: every client showing one number held every
 * row it counted, and got a diff of them on every write. The client shows the
 * server's result, and never runs that query itself; a list beside it still
 * gets its triples.
 */
async function testServerOnlyResults(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { WebSocketTransport } = await import("../sdk/client/transport.ts");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const openCount = app.query(async (db) => (await db.issues.where({ status: "open" })).length);
  const firstOpen = app.query(async (db) => (await db.issues.where({ status: "open" }).orderBy("title").limit(3)).map((row) => row.title));
  const close = app.mutation(async (db, _ctx, { id }: { id: string }) => {
    await db.issues.update(id, { status: "done" });
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [openCount.hash]: openCount, [firstOpen.hash]: firstOpen }),
    mutations: defineMutations({ [close.hash]: close }),
  });
  const seed = server.transaction();
  for (let index = 0; index < 600; index++) {
    const id = `issue_${String(index).padStart(3, "0")}`;
    seed.edit(Issue, id).title = `Issue ${String(index).padStart(3, "0")}`;
    seed.edit(Issue, id).status = "open";
  }
  server.commit(seed);
  const reply = await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: openCount.hash, args: {} }, "user_a");
  check("a count over 600 rows is sent without its triples", reply.serverOnly === true && (reply.triples ?? []).length === 0 && reply.result === 600, JSON.stringify({ serverOnly: reply.serverOnly, triples: reply.triples?.length }));
  const list = await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: firstOpen.hash, args: {} }, "user_a");
  check("…while a short list still is", list.serverOnly === undefined && (list.triples ?? []).length > 0);

  const port = 40_000 + Math.floor(Math.random() * 10_000);
  const listener = await listenTripleSockets(server, port);
  const client = new TripleClient({ app, transport: new WebSocketTransport(`ws://127.0.0.1:${port}/api/ws?actorId=user_a`) });
  client.connect();
  const count = client.watch(openCount);
  const until = async (done: () => boolean, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 20));
    return done();
  };
  check("the client shows the server's count", await until(() => count.status === "confirmed" && count.data === 600), `${count.status} ${count.data}`);
  check("…holding none of the rows it counts", client.snapshot().length === 0, String(client.snapshot().length));
  const write = server.transaction();
  write.edit(Issue, "issue_000").status = "done";
  server.commit(write);
  check("a write elsewhere updates it", await until(() => count.data === 599), String(count.data));
  await client.mutate(close, { id: "issue_001" });
  check("the client's own write updates it through the server", await until(() => count.data === 598), String(count.data));
  // Down to a few rows: the triples are worth sending again.
  const most = server.transaction();
  for (let index = 2; index < 595; index++) most.edit(Issue, `issue_${String(index).padStart(3, "0")}`).status = "done";
  server.commit(most);
  check("when the count is cheap again, its triples come back", await until(() => count.data === 5 && client.snapshot().length > 0), `${count.data} ${client.snapshot().length}`);
  client.disconnect();
  await listener.close();
}

/**
 * Over a real WebSocket, a client that disconnects and connects again keeps
 * working. The transport kept its first socket after it closed, so every
 * request after a reconnect went into a closed socket and was never
 * answered; the server ignored the client's close frame, so it kept the
 * connection and its watches until a timeout; and nothing reconnected a
 * connection the server dropped.
 */
async function testWebSocketReconnects(): Promise<void> {
  const { listenTripleSockets } = await import("../sdk/server/ws.ts");
  const { WebSocketTransport } = await import("../sdk/client/transport.ts");
  const AppSchema = Schema.configure({});
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: Fn.not("") })).map((row) => row.title).sort());
  const rename = app.mutation(async (db, _ctx, { title }: { title: string }) => {
    await db.issues.update("issue_1", { title });
  });
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }), mutations: defineMutations({ [rename.hash]: rename }) });
  const seed = server.transaction();
  seed.edit(Issue, "issue_1").title = "A";
  server.commit(seed);
  const port = 40_000 + Math.floor(Math.random() * 10_000);
  let listener = await listenTripleSockets(server, port);
  const client = new TripleClient({ app, transport: new WebSocketTransport(`ws://127.0.0.1:${port}/api/ws?actorId=user_a`) });
  client.connect();
  const live = client.watch(titles);
  const until = async (done: () => boolean, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end && !done(); ) await new Promise((resolve) => setTimeout(resolve, 20));
    return done();
  };
  const answered = <T,>(promise: Promise<T>, ms = 2000) =>
    Promise.race([promise.then(() => true, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  const serverTitle = () => server.storage.match(["issue_1", "issue/title", undefined])[0]?.[2];
  await until(() => live.status === "confirmed");

  client.disconnect();
  client.connect();
  check("after a reconnect, a query is answered", await answered(client.run(titles)));
  check("…and so is a write", (await answered(client.mutate(rename, { title: "B" }))) && serverTitle() === "B", String(serverTitle()));

  client.disconnect();
  check("a write made offline returns at once", await answered(client.mutate(rename, { title: "C" }), 200));
  check("…and is not sent while offline", serverTitle() === "B", String(serverTitle()));
  client.connect();
  check("…but arrives after reconnecting", await until(() => serverTitle() === "C"), String(serverTitle()));
  check("…and the watch shows it", await until(() => JSON.stringify(live.data) === JSON.stringify(["C"])), JSON.stringify(live.data));


  const connections = () => server.functions.inspectState().connections.length;
  check("connected once", await until(() => connections() === 1), String(connections()));
  client.disconnect();
  check("the server lets go of a closed connection at once", await until(() => connections() === 0, 300), String(connections()));

  client.connect();
  await until(() => live.status === "confirmed" && connections() === 1);
  // The server goes away and comes back.
  await listener.close();
  listener = await listenTripleSockets(server, port);
  const later = server.transaction();
  later.edit(Issue, "issue_1").title = "D";
  server.commit(later);
  check("a connection the server dropped comes back by itself", await until(() => JSON.stringify(live.data) === JSON.stringify(["D"]), 5000), JSON.stringify(live.data));

  // The server goes away again, and a write is made meanwhile: it goes to the
  // outbox, whose first try fails. That failed try scheduled no retry (the
  // drain was still running), and nothing sent the write once the connection
  // came back by itself: it waited for the person's next write.
  await listener.close();
  await client.mutate(rename, { title: "E" });
  await new Promise((resolve) => setTimeout(resolve, 600));
  listener = await listenTripleSockets(server, port);
  check("a write queued while the server was away is sent once the connection is back", await until(() => serverTitle() === "E", 5000), String(serverTitle()));
  client.disconnect();
  await listener.close();

  // Reopening a watch on the same query and args right after closing it: the
  // server answers "nothing changed since your cursor", and the new watch must
  // hold the facts the closed one left. It held none, so they expired after
  // the grace period and it showed an empty list for good.
  const port2 = 40_000 + Math.floor(Math.random() * 10_000);
  const listener2 = await listenTripleSockets(server, port2);
  const quick = new TripleClient({ app, transport: new WebSocketTransport(`ws://127.0.0.1:${port2}/api/ws?actorId=user_b`), fnGraceMs: 20 });
  quick.connect();
  const first = quick.watch(titles);
  await until(() => first.status === "confirmed");
  first.close();
  const again = quick.watch(titles);
  await new Promise((resolve) => setTimeout(resolve, 200));
  check("a watch reopened at once still shows its rows after the grace period", JSON.stringify(again.data) === JSON.stringify(["E"]) && again.status === "confirmed", `${again.status} ${JSON.stringify(again.data)}`);
  quick.disconnect();
  await listener2.close();

  // A watch whose first request the connection cut off, before any reply:
  // it has no cursor yet. On reconnect only watches with a cursor asked
  // again, so it stayed in error ("WebSocket closed before the reply") for good.
  // The server is down for a moment too: a reconnect attempt that failed
  // was handed to every later one, and the client never connected again.
  const port3 = 40_000 + Math.floor(Math.random() * 10_000);
  let listener3 = await listenTripleSockets(server, port3);
  const cut = new TripleClient({ app, transport: new WebSocketTransport(`ws://127.0.0.1:${port3}/api/ws?actorId=user_c`) });
  cut.connect();
  await cut.run(titles);
  const watch = server.functions.watch.bind(server.functions);
  let hold = true;
  server.functions.watch = async (...args) => {
    while (hold) await new Promise((resolve) => setTimeout(resolve, 10));
    return watch(...args);
  };
  const cutOff = cut.watch(titles);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await listener3.close();
  hold = false;
  server.functions.watch = watch;
  await new Promise((resolve) => setTimeout(resolve, 300));
  check("a watch cut off before its first reply is not an error", cutOff.status !== "error", `${cutOff.status} ${cutOff.error?.message}`);
  listener3 = await listenTripleSockets(server, port3);
  check("…and asks again once reconnected", await until(() => cutOff.status === "confirmed" && JSON.stringify(cutOff.data) === JSON.stringify(["E"]), 5000), `${cutOff.status} ${cutOff.error?.message} ${JSON.stringify(cutOff.data)} sync=${cut.syncStatus}`);

  cut.disconnect();
  await listener3.close();
}

/** A patch that does not fit the client's last result makes the watch fetch the whole result again. */
async function testPatchMismatch(): Promise<void> {
  const AppSchema = Schema.configure({ rawWrites: true });
  const Issue = AppSchema.from({ title: Schema.string() });
  const app = AppSchema.build({ issue: Issue });
  const titles = app.query(async (db) => (await db.issues.where({ title: ["A", "B", "C"] })).map((row) => row.title).sort());
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  const seed = server.transaction();
  for (const title of ["A", "B"]) seed.edit(Issue, `issue_${title}`).title = title;
  server.commit(seed);
  let push: ((message: StreamMessage) => void) | undefined;
  let requests = 0;
  const client = new TripleClient({
    app,
    transport: {
      transact: async (message) => server.transact(message, "user_a"),
      broadcast: async () => {},
      fn: async (message) => {
        requests++;
        return message.watch ? server.functions.watch(message, "user_a") : server.functions.run(message, "user_a");
      },
      fnUnwatch: async (message) => server.functions.unwatch(message, "user_a"),
      stream: (onMessage) => {
        push = onMessage;
        return () => {};
      },
    },
  });
  client.connect();
  const live = client.watch(titles);
  await live.ready;
  const before = requests;
  // The server meanwhile has a third row; the patch claims a base the client never had.
  const add = server.transaction();
  add.edit(Issue, "issue_C").title = "C";
  server.commit(add);
  await server.functions.idle();
  const truth = (await server.functions.run({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: {} }, "user_a")) as { argsKey: string; resultHash: string; version: number };
  push?.({
    kind: "fn",
    hash: titles.hash,
    argsKey: truth.argsKey,
    version: truth.version,
    cursor: truth.version,
    resultHash: truth.resultHash,
    patch: { base: "not-the-clients-base", at: 2, remove: 0, insert: ["C"] },
  } as unknown as StreamMessage);
  for (let i = 0; i < 50 && JSON.stringify(live.data) !== JSON.stringify(["A", "B", "C"]); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  check("a patch on the wrong base fetches the whole result again", requests > before && JSON.stringify(live.data) === JSON.stringify(["A", "B", "C"]), `${requests - before} requests, ${JSON.stringify(live.data)}`);
}

/** A range beside an equality is checked on the equality's rows and scoped to it in the read set. */
async function testScopedRange(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string(), updatedAt: Schema.number() });
  const app = AppSchema.build({ issue: Issue });
  const recent = app.query(async (db) =>
    (await db.issues.where({ team: "web", updatedAt: { gte: 50 } }).select({ title: true })).map((row) => row.title).sort(),
  );
  const server = new TripleServer({ app, queries: defineRegistry({ [recent.hash]: recent }) });
  server.actor.upsert("ada", { isAdmin: false });
  const seed = server.transaction();
  for (let i = 0; i < 20; i++) {
    const issue = seed.edit(Issue, `issue_${i}`);
    issue.title = `Issue ${i}`;
    issue.team = i < 10 ? "web" : "api";
    issue.updatedAt = (i % 10) * 10;
  }
  server.commit(seed);
  const first = await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash: recent.hash, args: {}, watch: true }, "$actor_ada");
  check("range + equality: the team's recent issues", JSON.stringify(first.result) === JSON.stringify(["Issue 5", "Issue 6", "Issue 7", "Issue 8", "Issue 9"]), JSON.stringify(first.result));
  const reruns = async (id: string, value: number) => {
    server.functions.resetStats();
    const tx = server.transaction();
    tx.edit(Issue, id).updatedAt = value;
    server.commit(tx);
    await server.functions.idle();
    return server.functions.stats.runs;
  };
  check("a recent write on another team does not wake it", (await reruns("issue_15", 99)) === 0);
  check("a recent write on its own team does", (await reruns("issue_1", 99)) === 1);
}

/** `.orderBy(field, dir).limit(n)`: the cut is made before rows load, and a row moving into it wakes the run. */
async function testOrderLimit(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.string(), status: Schema.string(), updatedAt: Schema.number().optional() });
  const app = AppSchema.build({ issue: Issue });
  const latest = app.query(async (db) =>
    (await db.issues.where({ team: "web" }).orderBy("updatedAt", "desc").limit(3).select({ title: true })).map((row) => row.title),
  );
  const openLatest = app.query(async (db) =>
    (await db.issues.where({ team: "web", status: Fn.not("done") }).orderBy("updatedAt", "desc").limit(3).select({ title: true })).map((row) => row.title),
  );
  const oldest = app.query(async (db) =>
    (await db.issues.where({ team: "web" }).orderBy("updatedAt").select({ title: true })).map((row) => row.title),
  );
  const firstTwo = app.query(async (db) => (await db.issues.where({ team: "web" }).limit(2)).map((row) => row._id));
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [latest.hash]: latest, [openLatest.hash]: openLatest, [oldest.hash]: oldest, [firstTwo.hash]: firstTwo }),
  });
  server.actor.upsert("ada", { isAdmin: false });
  const seed = server.transaction();
  for (let i = 0; i < 10; i++) {
    const issue = seed.edit(Issue, `issue_${i}`);
    issue.title = `Issue ${i}`;
    issue.team = "web";
    issue.status = i === 9 ? "done" : "open";
    if (i !== 0) issue.updatedAt = i * 10;
  }
  seed.edit(Issue, "issue_other").title = "Other team";
  seed.edit(Issue, "issue_other").team = "api";
  seed.edit(Issue, "issue_other").status = "open";
  seed.edit(Issue, "issue_other").updatedAt = 1000;
  server.commit(seed);
  const watch = (hash: string) => server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args: {}, watch: true }, "$actor_ada");
  const top = await watch(latest.hash);
  check("orderBy desc + limit: the three most recent of the team", JSON.stringify(top.result) === JSON.stringify(["Issue 9", "Issue 8", "Issue 7"]), JSON.stringify(top.result));
  const shippedRows = new Set((top.triples ?? []).filter((triple) => triple[1] === "issue/title").map((triple) => triple[0]));
  check("…and only those rows' titles are sent", shippedRows.size === 3, [...shippedRows].join(","));
  check("Query.not is applied before the cut", JSON.stringify((await watch(openLatest.hash)).result) === JSON.stringify(["Issue 8", "Issue 7", "Issue 6"]));
  const ascending = (await watch(oldest.hash)).result as string[];
  check("a row without the sort field goes last", ascending[0] === "Issue 1" && ascending[ascending.length - 1] === "Issue 0", ascending.join(","));
  check("limit without orderBy takes the first ids", JSON.stringify((await watch(firstTwo.hash)).result) === JSON.stringify(["issue_0", "issue_1"]));

  const frames: unknown[] = [];
  server.functions.attach("$actor_ada", (message: StreamMessage) => {
    if (message.kind === "fn" && (message as { hash?: string }).hash?.startsWith(latest.hash)) frames.push((message as { result?: unknown }).result);
  });
  const bump = server.transaction();
  bump.edit(Issue, "issue_2").updatedAt = 500;
  server.commit(bump);
  await server.functions.idle();
  await tick();
  const seen = frames.map((frame) => JSON.stringify(frame));
  check("a row moving into the top 3 updates the watch", seen.includes(JSON.stringify(["Issue 2", "Issue 9", "Issue 8"])), seen.join(" "));
  server.functions.resetStats();
  const elsewhere = server.transaction();
  elsewhere.edit(Issue, "issue_other").updatedAt = 2000;
  server.commit(elsewhere);
  await server.functions.idle();
  check("another team's updatedAt write does not wake it", server.functions.stats.runs === 0, `${server.functions.stats.runs} re-runs`);
}

/**
 * A per-caller read rule only splits the queries that can reach it. A query
 * that reads teams shares its run even though docs have an owner rule, and a
 * callback, which only sees the row, shares too.
 */
async function testPerQuerySharing(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { level: Schema.number() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  // Teams have no rules: anyone may read them, and a team query has nothing per caller.
  const Team = AppSchema.from({ name: Schema.string(), member: Schema.ref(User).multiple() });
  // Docs are per person: each has its own owner.
  const Doc = AppSchema.from({ title: Schema.string(), clearance: Schema.number(), owner: Schema.ref(User) })
    .roles({ owner: ["owner.actor", "=", "$actor"] })
    .rules({ read: ["owner"] });
  const Post = AppSchema.from({ title: Schema.string(), status: Schema.string() }).rules({
    read: [{ where: (row) => row.status !== "draft" }],
  });
  const app = AppSchema.build({ user: User, team: Team, doc: Doc, post: Post });
  const teamNames = app.query(async (db) => (await db.teams.where({ name: ["Platform", "Platform team"] }).select({ name: true })).map((row) => row.name));
  const docTitles = app.query(async (db) => (await db.docs.where({ title: ["Plan", "Plan 2"] }).select({ title: true })).map((row) => row.title));
  const postTitles = app.query(async (db) => (await db.posts.where({ title: ["Hello", "Draft"] }).select({ title: true })).map((row) => row.title).sort());
  const viaHelper = app.query(async (db) => {
    const pick = (sets: typeof db) => sets.teams;
    return (await pick(db).where({ name: ["Platform", "Platform team"] }).select({ name: true })).length;
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [teamNames.hash]: teamNames, [docTitles.hash]: docTitles, [postTitles.hash]: postTitles, [viaHelper.hash]: viaHelper }),
  });
  server.actor.upsert("ada", { level: 5 });
  server.actor.upsert("bea", { level: 5 });
  const seed = server.transaction();
  for (const who of ["ada", "bea"]) {
    seed.edit(User, `user_${who}`).name = who;
    seed.edit(User, `user_${who}`).actor = { _id: `$actor_${who}` };
  }
  const team = seed.edit(Team, "team_1");
  team.name = "Platform";
  team.member.push({ _id: "user_ada" });
  team.member.push({ _id: "user_bea" });
  for (const who of ["ada", "bea"]) {
    seed.edit(Doc, `doc_${who}`).title = "Plan";
    seed.edit(Doc, `doc_${who}`).clearance = 1;
    seed.edit(Doc, `doc_${who}`).owner = { _id: `user_${who}` };
  }
  seed.edit(Post, "post_1").title = "Hello";
  seed.edit(Post, "post_1").status = "published";
  seed.edit(Post, "post_2").title = "Draft";
  seed.edit(Post, "post_2").status = "draft";
  server.commit(seed);
  const watch = async (hash: string, actorId: string) =>
    (await server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args: {}, watch: true }, actorId)).result;
  for (const actorId of ["$actor_ada", "$actor_bea"]) {
    await watch(teamNames.hash, actorId);
    await watch(docTitles.hash, actorId);
    await watch(viaHelper.hash, actorId);
  }
  check("a function where hides the draft", JSON.stringify(await watch(postTitles.hash, "$actor_ada")) === JSON.stringify(["Hello"]));
  await watch(postTitles.hash, "$actor_bea");

  const reruns = async (write: (tx: ReturnType<typeof server.transaction>) => void): Promise<number> => {
    server.functions.resetStats();
    const tx = server.transaction();
    write(tx);
    server.commit(tx);
    await server.functions.idle();
    return server.functions.stats.runs;
  };
  // A team rename re-runs the team query once, shared by Ada and Bea. So is
  // the helper query: it passes `db` along, so the source reading cannot tell
  // what it reaches, but its run never needed the owner rule to decide.
  check("a query that only reads teams shares its run, though docs have an owner rule", (await reruns((tx) => { tx.edit(Team, "team_1").name = "Platform team"; })) === 2, `${server.functions.stats.runs} re-runs`);
  const docTx = server.transaction();
  docTx.edit(Doc, "doc_ada").title = "Plan 2";
  server.functions.resetStats();
  server.commit(docTx);
  await server.functions.idle();
  // Ada's re-runs; Bea's, which may not see Ada's doc before or after, is
  // not re-run but is still her own run (`testUnseenWrites`).
  check("…while the docs query, which reaches the owner rule, runs per caller", server.functions.stats.runs === 1 && server.functions.stats.unseen === 1, `${server.functions.stats.runs} re-runs, ${server.functions.stats.unseen} unseen`);
  server.functions.resetStats();
  const postTx = server.transaction();
  postTx.edit(Post, "post_1").status = "featured";
  server.commit(postTx);
  await server.functions.idle();
  check("a function where shares its run: it only sees the row", server.functions.stats.runs === 1, `${server.functions.stats.runs} re-runs`);
}

/**
 * A callback in a rules list: a rule about the row that a `where` cannot say.
 * It is not given the caller; what depends on who is asking is a role. Here
 * the clearance rule is a comparison role, `$actor.level >= clearance`.
 */
async function testRuleCallbacks(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean(), level: Schema.number() } });
  const Doc = AppSchema.from({ title: Schema.string(), clearance: Schema.number(), status: Schema.string() })
    .roles({ admin: ["$actor.isAdmin", "=", true], cleared: ["$actor.level", ">=", "clearance"] })
    .rules({
      read: ["admin", { roles: ["cleared"], where: { status: Fn.not("draft") } }],
      // Cleared before and after, and the title never blank: one clause, all must hold.
      update: [{ roles: ["cleared"], after: { roles: ["cleared"], where: (row) => (row.title ?? "").trim() !== "" } }],
    });
  // A callback: a note's title must stay non-blank, which no where can say.
  const Note = AppSchema.from({ title: Schema.string() }).rules({
    read: [{ where: () => true }],
    update: [{ after: { where: (row) => (row.title ?? "").trim().length > 0 } }],
  });
  const Broken = AppSchema.from({ title: Schema.string() }).rules({
    read: [
      {
        where: () => {
          throw new Error("a bug in a rule");
        },
      },
    ],
  });
  const app = AppSchema.build({ doc: Doc, broken: Broken, note: Note });
  const titles = app.query(async (db) => (await db.docs.where({ status: "open" }).select({ title: true })).map((row) => row.title).sort());
  const brokenCount = app.query(async (db) => (await db.brokens.where({ title: "x" })).length);
  const edit = app.mutation(async (db, _ctx, args: { id: string; title: string }) => {
    await db.docs.update(args.id, { title: args.title });
  });
  const editNote = app.mutation(async (db, _ctx, args: { id: string; title: string }) => {
    await db.notes.update(args.id, { title: args.title });
  });
  const server = new TripleServer({
    app,
    queries: defineRegistry({ [titles.hash]: titles, [brokenCount.hash]: brokenCount }),
    mutations: defineMutations({ [edit.hash]: edit, [editNote.hash]: editNote }),
  });
  server.actor.upsert("low", { isAdmin: false, level: 1 });
  server.actor.upsert("high", { isAdmin: false, level: 5 });
  server.actor.upsert("high2", { isAdmin: false, level: 5 });
  const seed = server.transaction();
  for (const [id, title, clearance] of [["doc_public", "Public", 0], ["doc_secret", "Secret", 3]] as const) {
    const doc = seed.edit(Doc, id);
    doc.title = title;
    doc.clearance = clearance;
    doc.status = "open";
  }
  seed.edit(Broken, "broken_1").title = "x";
  seed.edit(Note, "note_1").title = "A note";
  server.commit(seed);

  const watch = (hash: string, actorId: string) =>
    server.functions.watch({ kind: "fn", schema: app.schema.hash, hash, args: {}, watch: true }, actorId);
  check(">= role: level 1 sees the public doc only", JSON.stringify((await watch(titles.hash, "$actor_low")).result) === JSON.stringify(["Public"]));
  check("…level 5 sees both", JSON.stringify((await watch(titles.hash, "$actor_high")).result) === JSON.stringify(["Public", "Secret"]));
  await watch(titles.hash, "$actor_high2");
  check("a function where that throws does not hold", (await watch(brokenCount.hash, "$actor_low")).result === 0);

  // The key is the level: the two level-5 callers share, level 1 has its own run.
  server.functions.resetStats();
  const retitle = server.transaction();
  retitle.edit(Doc, "doc_public").title = "Public, again";
  server.commit(retitle);
  await server.functions.idle();
  check("callers with the same level share one run: two runs for three callers", server.functions.stats.runs === 2, `${server.functions.stats.runs} re-runs`);

  // Live updates: a write to the secret doc reaches level 5, not level 1.
  const got = new Map<string, unknown[]>([
    ["$actor_low", updatesFor(server, "$actor_low")],
    ["$actor_high", updatesFor(server, "$actor_high")],
  ]);
  // Opening the stream hands over the retitle's update, held until now.
  await tick();
  for (const list of got.values()) list.length = 0;
  const secret = server.transaction();
  secret.edit(Doc, "doc_secret").title = "Secret, revised";
  server.commit(secret);
  await server.functions.idle();
  await tick();
  check("the secret doc's update reaches level 5", JSON.stringify(got.get("$actor_high")!.at(-1)) === JSON.stringify(["Public, again", "Secret, revised"]), JSON.stringify(got.get("$actor_high")));
  check("…and not level 1", got.get("$actor_low")!.length === 0, JSON.stringify(got.get("$actor_low")));

  const run = (actorId: string, args: { id: string; title: string }, n: number) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash: edit.hash, args, seed: { now: n, nonce: `0000cb${n}` }, mutationId: `cb${n}` },
      actorId,
    );
  check("level 1 cannot edit the secret doc", (await run("$actor_low", { id: "doc_secret", title: "mine" }, 1)).kind === "reject");
  check("level 5 can", (await run("$actor_high", { id: "doc_secret", title: "ours" }, 2)).kind === "ack");
  check("…but not to a blank title: the role and the function where are one clause", (await run("$actor_high", { id: "doc_secret", title: "   " }, 6)).kind === "reject");
  const note = (title: string, n: number) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash: editNote.hash, args: { id: "note_1", title }, seed: { now: n, nonce: `0000ce${n}` }, mutationId: `ce${n}` },
      "$actor_low",
    );
  const blank = await note("  ", 4);
  check("a function where under after sees the row as it lands: a blank title is refused", blank.kind === "reject" && JSON.stringify(blank).includes("access"), JSON.stringify(blank));
  check("…and a real one is allowed", (await note("Renamed", 5)).kind === "ack");

  // Raising the level, an actor field the role compares, shows the secret doc.
  const frames: unknown[] = [];
  server.functions.attach("$actor_low", (message: StreamMessage) => {
    if (message.kind === "fn") frames.push((message as { result?: unknown }).result);
  });
  server.actor.upsert("low", { isAdmin: false, level: 5 });
  await server.functions.idle();
  await tick();
  const seen = frames.map((frame) => JSON.stringify(frame));
  check("raising the compared actor field shows the secret doc", seen.includes(JSON.stringify(["Public, again", "ours"])), seen.join(" "));

  // The other operators.
  {
    const OpSchema = Schema.configure({ actor: { level: Schema.number(), orgId: Schema.string() } });
    const fields = () => ({ clearance: Schema.number(), orgId: Schema.string().optional() });
    const Above = OpSchema.from(fields()).roles({ ok: ["$actor.level", ">", "clearance"] }).rules({ read: ["ok"] });
    const Under = OpSchema.from(fields()).roles({ ok: ["$actor.level", "<", "clearance"] }).rules({ read: ["ok"] });
    const AtMost = OpSchema.from(fields()).roles({ ok: ["$actor.level", "<=", "clearance"] }).rules({ read: ["ok"] });
    const OtherOrg = OpSchema.from(fields()).roles({ ok: ["$actor.orgId", "!=", "orgId"] }).rules({ read: ["ok"] });
    const models = { above: Above, under: Under, atMost: AtMost, otherOrg: OtherOrg };
    const opApp = OpSchema.build(models);
    const opServer = new TripleServer({ app: opApp });
    opServer.actor.upsert("ann", { level: 3, orgId: "acme" });
    const opSeed = opServer.transaction();
    for (const [name, model] of Object.entries(models)) {
      opSeed.edit(model, `${name}_3`).clearance = 3;
      opSeed.edit(model, `${name}_3`).orgId = "globex";
      opSeed.edit(model, `${name}_9`).clearance = 9;
    }
    opServer.commit(opSeed);
    const holds = (name: keyof typeof models, row: "3" | "9") =>
      accessAllows(opServer.storage, models[name], "$actor_ann", `${name}_${row}`);
    check("3 > 3 does not hold", !holds("above", "3"));
    check("3 <= 3 holds", holds("atMost", "3"));
    check("3 < 9 holds", holds("under", "9"));
    check("!= holds when the row's org differs", holds("otherOrg", "3"));
    check("…and not when the row has no org: a missing field never grants", !holds("otherOrg", "9"));
    let refused = "";
    try {
      const RefSchema = Schema.configure({ actor: { teamId: Schema.string() } });
      const Team = RefSchema.from({ name: Schema.string() });
      const Task = RefSchema.from({ team: Schema.ref(Team) }).roles({ bad: ["$actor.teamId", ">", "team"] }).rules({ read: ["bad"] });
      new TripleServer({ app: RefSchema.build({ team: Team, task: Task }) });
    } catch (cause) {
      refused = cause instanceof Error ? cause.message : String(cause);
    }
    check("an ordered comparison on a ref is refused", refused.includes('"=" or "!="'), refused);
  }

  // The callback's source text is part of the schema's fingerprint.
  const hashOf = (write: (row: { title?: string }) => boolean) => {
    const Other = Schema.configure({});
    const Page = Other.from({ title: Schema.string() }).rules({ read: [{ where: () => true }], update: [{ after: { where: write } }] });
    return Other.build({ page: Page }).schema.hash;
  };
  const short = hashOf((row) => (row.title ?? "").length < 10);
  const long = hashOf((row) => (row.title ?? "").length < 100);
  check("a different function body is a different schema", short !== long, `${short} ${long}`);

  // A callback only in a write list leaves reads shared.
  {
    const WriteSchema = Schema.configure({ actor: { orgId: Schema.string(), email: Schema.string() } });
    const Ticket = WriteSchema.from({ title: Schema.string(), orgId: Schema.string() })
      .roles({ sameOrg: ["$actor.orgId", "=", "orgId"] })
      .rules({ read: ["sameOrg"], update: [{ roles: ["sameOrg"] }, { where: (row) => row.title === "open to all" }] });
    const writeApp = WriteSchema.build({ ticket: Ticket });
    const count = writeApp.query(async (db) => (await db.tickets.where({ orgId: "acme" }).select({ title: true })).map((row) => row.title));
    const writeServer = new TripleServer({ app: writeApp, queries: defineRegistry({ [count.hash]: count }) });
    writeServer.actor.upsert("ann", { orgId: "acme", email: "ann@acme.test" });
    writeServer.actor.upsert("amy", { orgId: "acme", email: "amy@acme.test" });
    const ticketSeed = writeServer.transaction();
    ticketSeed.edit(Ticket, "ticket_1").title = "One";
    ticketSeed.edit(Ticket, "ticket_1").orgId = "acme";
    writeServer.commit(ticketSeed);
    for (const actorId of ["$actor_ann", "$actor_amy"]) {
      await writeServer.functions.watch({ kind: "fn", schema: writeApp.schema.hash, hash: count.hash, args: {}, watch: true }, actorId);
    }
    writeServer.functions.resetStats();
    const again = writeServer.transaction();
    again.edit(Ticket, "ticket_1").title = "One, again";
    writeServer.commit(again);
    await writeServer.functions.idle();
    check("a function where in a write list keeps reads shared", writeServer.functions.stats.runs === 1, `${writeServer.functions.stats.runs} re-runs`);
  }
  let refused = "";
  try {
    AppSchema.from({ title: Schema.string() }).rules({ read: [42 as never] });
  } catch (cause) {
    refused = cause instanceof Error ? cause.message : String(cause);
  }
  check("a rules entry that is not a name or a clause is refused", refused.includes("role name or { roles, where }"), refused);
  let bare = "";
  try {
    AppSchema.from({ title: Schema.string() }).rules({ read: [((row: { title?: string }) => row.title !== "") as never] });
  } catch (cause) {
    bare = cause instanceof Error ? cause.message : String(cause);
  }
  check("a bare function is refused: it belongs in a where", bare.includes("{ where: (row) =>"), bare);
}

/**
 * `after`: what must hold on the row as a write leaves it. Ada may move her
 * issue only to a team she is in, and its status only moves forward.
 */
async function testAfterConditions(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  type TeamFields = { name: FieldBuilder<"string", false, false>; members: ManyBuilder<MemberFields, "team"> };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.oneOf("open", "done"), owner: Schema.ref(User), team: Schema.ref(Team) })
    .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"] })
    .rules({
      read: ["owner", "teammate"],
      update: [{ roles: ["owner"], after: { roles: ["teammate"] } }],
      fields: {
        status: {
          write: [
            { roles: ["owner"], where: { status: "open" }, after: { where: { status: ["open", "done"] } } },
            { roles: ["owner"], where: { status: "done" }, after: { where: { status: "done" } } },
          ],
        },
      },
    });
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  const move = app.mutation(async (db, _ctx, args: { team: string }) => {
    await db.issues.update("issue_1", { team: { _id: args.team } });
  });
  const setStatus = app.mutation(async (db, _ctx, args: { status: "open" | "done" }) => {
    await db.issues.update("issue_1", { status: args.status });
  });
  const server = new TripleServer({ app, mutations: defineMutations({ [move.hash]: move, [setStatus.hash]: setStatus }) });
  server.actor.upsert("ada", { isAdmin: false });
  const seed = server.transaction();
  seed.edit(User, "user_ada").name = "Ada";
  seed.edit(User, "user_ada").actor = { _id: "$actor_ada" };
  for (const team of ["team_1", "team_2", "team_3"]) seed.edit(Team, team).name = team;
  for (const team of ["team_1", "team_3"]) {
    seed.edit(Member, `member_${team}`).team = { _id: team };
    seed.edit(Member, `member_${team}`).user = { _id: "user_ada" };
  }
  const issue = seed.edit(Issue, "issue_1");
  issue.title = "Fix login";
  issue.status = "open";
  issue.owner = { _id: "user_ada" };
  issue.team = { _id: "team_1" };
  server.commit(seed);
  let n = 0;
  const run = (hash: string, args: Record<string, unknown>) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash, args, seed: { now: ++n, nonce: `0000af${n}` }, mutationId: `a${n}` },
      "$actor_ada",
    );
  check("after: the owner cannot move her issue to a team she is not in", (await run(move.hash, { team: "team_2" })).kind === "reject");
  check("…and can move it to one she is in", (await run(move.hash, { team: "team_3" })).kind === "ack");
  check("after: status open → done is allowed", (await run(setStatus.hash, { status: "done" })).kind === "ack");
  check("…and done → open is not", (await run(setStatus.hash, { status: "open" })).kind === "reject");

  let refused = "";
  try {
    AppSchema.from({ title: Schema.string() }).rules({ read: [{ after: { where: { title: "x" } } }] } as never);
  } catch (cause) {
    refused = cause instanceof Error ? cause.message : String(cause);
  }
  check("after in a read list is refused where it is written", refused.includes("after"), refused);
}

/**
 * `where` inside a mutation: read-then-write invariants a rule cannot state.
 * At most two open issues per owner, counted inside the run, and the count
 * sees the run's own earlier writes and nobody else's hidden rows.
 */
async function testMutationWhere(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  const Issue = AppSchema.from({ title: Schema.string(), status: Schema.oneOf("open", "done"), owner: Schema.ref(User) })
    .roles({ owner: ["owner.actor", "=", "$actor"] })
    .rules({ read: ["owner"], update: ["owner"], create: ["owner"] });
  const app = AppSchema.build({ user: User, issue: Issue });
  const open = app.mutation(async (db, _ctx, args: { owner: string; title: string }) => {
    const mine = await db.issues.where({ owner: args.owner, status: "open" });
    if (mine.length >= 2) throw new Error("At most two open issues each.");
    const id = await db.issues.create({ title: args.title, status: "open", owner: { _id: args.owner } });
    return { before: mine.length, id: id._id };
  });
  const openTwo = app.mutation(async (db, _ctx, args: { owner: string }) => {
    await db.issues.create({ title: "first", status: "open", owner: { _id: args.owner } });
    return (await db.issues.where({ owner: { _id: args.owner }, status: "open" })).length;
  });
  const countAll = app.mutation(async (db) => (await db.issues.where({ status: "open" })).length);
  const server = new TripleServer({
    app,
    mutations: defineMutations({ [open.hash]: open, [openTwo.hash]: openTwo, [countAll.hash]: countAll }),
  });
  server.actor.upsert("ada", { isAdmin: false });
  server.actor.upsert("bea", { isAdmin: false });
  const seed = server.transaction();
  for (const name of ["ada", "bea"]) {
    seed.edit(User, `user_${name}`).name = name;
    seed.edit(User, `user_${name}`).actor = { _id: `$actor_${name}` };
  }
  for (const n of [1, 2, 3]) {
    seed.edit(Issue, `issue_b${n}`).title = `Bea's ${n}`;
    seed.edit(Issue, `issue_b${n}`).status = "open";
    seed.edit(Issue, `issue_b${n}`).owner = { _id: "user_bea" };
  }
  server.commit(seed);
  let n = 0;
  const run = (hash: string, args: Record<string, unknown>, actorId = "$actor_ada") =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash, args, seed: { now: ++n, nonce: `00000d${n.toString(16).padStart(2, "0")}` }, mutationId: `w${n}` },
      actorId,
    );
  const result = (ack: Awaited<ReturnType<typeof run>>) => (ack as { result?: unknown }).result;
  check("a mutation counts the caller's open issues", (result(await run(open.hash, { owner: "user_ada", title: "A" })) as { before: number }).before === 0);
  await run(open.hash, { owner: "user_ada", title: "B" });
  check("…and refuses the third", (await run(open.hash, { owner: "user_ada", title: "C" })).kind === "reject");
  check("where sees the run's own earlier writes", result(await run(openTwo.hash, { owner: "user_bea" }, "$actor_bea")) === 4);
  check("…and not rows the caller may not read", result(await run(countAll.hash, {})) === 2, String(result(await run(countAll.hash, {}))));
}

/** A comparison against a ref compares by id: the team from the sign-in, as Triplit's `team = $session.team`. */
async function testCompareRef(): Promise<void> {
  const AppSchema = Schema.configure({ actor: { teamId: Schema.string() } });
  const Team = AppSchema.from({ name: Schema.string() });
  const Issue = AppSchema.from({ title: Schema.string(), team: Schema.ref(Team) })
    .roles({ onTeam: ["$actor.teamId", "=", "team"] })
    .rules({ read: ["onTeam"], update: ["onTeam"] });
  const app = AppSchema.build({ team: Team, issue: Issue });
  const titles = app.query(async (db, _ctx, args: { team: string }) =>
    (await db.issues.where({ team: { _id: args.team } }).select({ title: true })).map((row) => row.title),
  );
  const server = new TripleServer({ app, queries: defineRegistry({ [titles.hash]: titles }) });
  server.actor.upsert("web", { teamId: "team_web" });
  server.actor.upsert("ops", { teamId: "team_ops" });
  const seed = server.transaction();
  for (const team of ["team_web", "team_ops"]) seed.edit(Team, team).name = team;
  seed.edit(Issue, "issue_1").title = "Fix login";
  seed.edit(Issue, "issue_1").team = { _id: "team_web" };
  server.commit(seed);
  const read = (actorId: string) =>
    server.functions.run({ kind: "fn", schema: app.schema.hash, hash: titles.hash, args: { team: "team_web" } }, actorId);
  check("a ref compares by id: team_web's caller sees its issue", JSON.stringify((await read("$actor_web")).result) === JSON.stringify(["Fix login"]));
  check("…and team_ops's does not", JSON.stringify((await read("$actor_ops")).result) === JSON.stringify([]));
}

export async function testSecurity(): Promise<void> {
  console.log("security");
  await testRemovedTeammate();
  await testRawTransact();
  await testQueryReadRules();
  await testLiveReadRules();
  await testWriteStates();
  await testAckFields();
  await testSharedRuns();
  await testReadsCaller();
  await testMutationOrder();
  await testCreateIds();
  await testCacheOwner();
  await testCachedRows();
  await testPartialCacheWrite();
  await testCarriedOutbox();
  await testNestedWhereStream();
  await testFlagChange();
  await testRawWritesOff();
  await testCompareRoles();
  await testAfterConditions();
  await testMutationWhere();
  await testCompareRef();
  await testRuleCallbacks();
  await testMultipleRefRole();
  await testPerQuerySharing();
  await testOrderLimit();
  await testLocalPlan();
  await testScopedRange();
  await testStringOrder();
  await testNestFirst();
  await testReuseStaleness();
  await testPerConnectionUpdates();
  await testDeferredFlush();
  await testSharingDecidedByRun();
  await testFailedRerunKeepsServing();
  await testSchemaHashIgnoresCompiler();
  await testAnyone();
  await testInspect();
  await testDisconnectReleases();
  await testHalfOpenSocketReleases();
  await testSlowConsumer();
  await testResultPatches();
  await testMovedToAnOlderRun();
  await testUnwatchedWhileMoving();
  await testCursorFromAnotherRun();
  await testNarrowedToOwner();
  await testRunKeptForReturn();
  await testResumeBeforeOldClose();
  await testUnwatchFromAnotherConnection();
  await testCloseDuringRewatch();
  await testUnseenWrites();
  await testHiddenRowsDoNotWake();
  await testServerOnlyResults();
  await testWebSocketReconnects();
  await testPatchMismatch();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await testSecurity();
  console.log("\nsecurity: all checks passed");
}
