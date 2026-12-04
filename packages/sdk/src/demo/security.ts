/**
 * Access-control regressions. Each test names the hole it closes, and fails
 * on the code before the fix.
 *
 *   tsx src/demo/security.ts
 */

import { pathToFileURL } from "node:url";
import * as Y from "yjs";
import { TripleServer } from "../sdk/server/server.ts";
import { rowWriteAllowed } from "../sdk/shared/access.ts";
import { defineMutations } from "../sdk/shared/fnmutate.ts";
import { Query as Fn } from "../sdk/shared/fnquery.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { Query, toPayload } from "../sdk/shared/query.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import { withDelta } from "../sdk/shared/store.ts";
import type { Delta, Ref, Triple } from "../sdk/shared/types.ts";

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
  const allowed = (store: typeof fresh) =>
    rowWriteAllowed(store, store, Issue, "$Auth_bea", "issue_1", "update", ["body"]);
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
  const Issue = AppSchema.from({
    title: Schema.string(),
    status: Schema.oneOf("draft", "open", "done"),
    notes: Schema.string(),
    owner: Schema.ref(User),
    team: Schema.ref(Team),
  })
    .roles({ owner: "owner.auth", teammate: "team.members.user.auth", admin: "$auth.isAdmin" })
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
  const server = new TripleServer({ app, mutations });

  const seed = server.transaction();
  for (const [name, admin] of [["ada", false], ["bea", false], ["cy", false], ["root", true]] as const) {
    seed.edit(app.$Auth, `$Auth_${name}`).isAdmin = admin;
    seed.edit(User, `user_${name}`).name = name;
    seed.edit(User, `user_${name}`).auth = { _id: `$Auth_${name}` };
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

  const mutate = (hash: string, args: Record<string, unknown>, actor: string, n: number) =>
    server.mutations.run(
      { kind: "mutate", schema: app.schema.hash, hash, args, seed: { now: n, nonce: `0000000${n}` }, mutationId: `m${n}` },
      actor,
    );
  return { app, server, Issue, User, Member, takeOver, setStatus, file, mutate };
}

const has = (triples: readonly Triple[], predicate: string) => triples.some((triple) => triple[1] === predicate);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A raw transact — set/add/remove operations, no registered mutation — meets the same rules. */
async function testRawTransact(): Promise<void> {
  const { app, server } = issueApp();
  const set = (field: string, value: string, actor: string, id: string) =>
    server.transact(
      {
        kind: "transact",
        schema: app.schema.hash,
        mutationId: id,
        operations: [{ op: "set", subject: "issue_1", predicate: `issue/${field}`, value }],
      },
      actor,
    );
  check("a stranger's raw transact is refused", set("title", "pwned", "$Auth_cy", "r1").kind === "reject");
  check("a teammate cannot retitle the issue", set("title", "mine", "$Auth_bea", "r2").kind === "reject");
  check("a teammate can set its status, the field's own write list", set("status", "done", "$Auth_bea", "r3").kind === "ack");
  check("the owner can retitle it", set("title", "Fix login timeout", "$Auth_ada", "r4").kind === "ack");
}

/** A declarative `Query.from` reads through the same read rules, field rules included. */
async function testDeclarativeQuery(): Promise<void> {
  const { app, server, Issue } = issueApp();
  const payload = toPayload(Query.from(Issue).select({ title: true, notes: true }));
  const read = (actor: string) => server.query({ kind: "query", schema: app.schema.hash, payload }, actor).triples;
  const stranger = read("$Auth_cy");
  check("a stranger's declarative query returns no issue", !has(stranger, "issue/title"), JSON.stringify(stranger));
  const teammate = read("$Auth_bea");
  check("a teammate gets the title", has(teammate, "issue/title"));
  check("…and not the owner-only notes", !has(teammate, "issue/notes"));
  check("the owner gets the notes", has(read("$Auth_ada"), "issue/notes"));
}

/** The raw delta stream and the catch-up backlog are filtered per subscriber. */
async function testStream(): Promise<void> {
  const { app, server } = issueApp();
  const received = new Map<string, Delta[]>();
  const listen = (actor: string, since?: number) => {
    received.set(actor, []);
    server.subscribe(
      actor,
      (message: StreamMessage) => {
        if (message.kind === "delta") received.get(actor)!.push(message.delta);
      },
      since,
    );
  };
  const all = (actor: string) => received.get(actor)!.flatMap((delta) => [...delta.added, ...delta.removed]);
  listen("$Auth_cy");
  listen("$Auth_bea");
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
    "$Auth_ada",
  );
  check("the owner's edit commits", edit.kind === "ack");
  await tick();
  check("a stranger's stream carries none of it", all("$Auth_cy").length === 0, JSON.stringify(all("$Auth_cy")));
  check("a teammate's stream carries the title", has(all("$Auth_bea"), "issue/title"));
  check("…and not the notes", !has(all("$Auth_bea"), "issue/notes"));

  listen("$Auth_cy", 0);
  await tick();
  // User, Team and Member have no rules, so they are public; the issue is not.
  const backlog = all("$Auth_cy");
  check("a stranger's catch-up backlog has no issue triples", !backlog.some((t) => t[0] === "issue_1"), JSON.stringify(backlog));
  check("…and no one else's auth row", !backlog.some((t) => t[0].startsWith("$Auth_") && t[0] !== "$Auth_cy"));

  const leave = server.transaction();
  leave.delete("member_bea");
  server.commit(leave);
  const removal = server.transact(
    { kind: "transact", schema: app.schema.hash, mutationId: "s2", operations: [{ op: "delete", subject: "member_bea" }] },
    "$Auth_root",
  );
  await tick();
  void removal;
  check("leaving the team pushes the issue out of the teammate's stream", received.get("$Auth_bea")!.some(
    (delta) => delta.removed.some((triple) => triple[0] === "issue_1"),
  ));
}

/** A write is judged on the row before it and after it; a create has its own rule. */
async function testWriteStates(): Promise<void> {
  const { server, takeOver, setStatus, file, mutate } = issueApp();
  const stolen = await mutate(takeOver.hash, { id: "issue_1", owner: "user_bea" }, "$Auth_bea", 1);
  check("a teammate cannot make themselves the owner", stolen.kind === "reject", JSON.stringify(stolen));
  const owner = server.storage.match(["issue_1", "issue/owner", undefined])[0]?.[2] as Ref | undefined;
  check("…and the owner is unchanged", owner?._id === "user_ada");
  const given = await mutate(takeOver.hash, { id: "issue_1", owner: "user_bea" }, "$Auth_ada", 2);
  check("the owner can give the issue away", given.kind === "ack", JSON.stringify(given));

  const filed = await mutate(file.hash, { owner: "user_cy", team: "team_1" }, "$Auth_cy", 3);
  check("create uses its own rule: a non-admin cannot file as owner", filed.kind === "reject", JSON.stringify(filed));
  const byAdmin = await mutate(file.hash, { owner: "user_cy", team: "team_1" }, "$Auth_root", 4);
  check("an admin can file", byAdmin.kind === "ack", JSON.stringify(byAdmin));

  const { setStatus: _unused } = { setStatus };
  void _unused;
}

/** The mutation ack carries the rows it touched, filtered by the caller's field rules. */
async function testAckFields(): Promise<void> {
  const { setStatus, mutate } = issueApp();
  const ack = await mutate(setStatus.hash, { id: "issue_1", status: "done" }, "$Auth_bea", 1);
  check("a teammate's status change is acked", ack.kind === "ack", JSON.stringify(ack));
  const subjects = (ack as { subjects?: Triple[] }).subjects ?? [];
  check("the ack carries the row", has(subjects, "issue/status"));
  check("…without the owner-only notes", !has(subjects, "issue/notes"), JSON.stringify(subjects));
}

export async function testSecurity(): Promise<void> {
  console.log("security");
  await testRemovedTeammate();
  await testRawTransact();
  await testDeclarativeQuery();
  await testStream();
  await testWriteStates();
  await testAckFields();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await testSecurity();
  console.log("\nsecurity: all checks passed");
}
