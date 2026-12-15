/**
 * A headless walk through the SDK. Run with the demo server up:
 *
 *   npm run dev:server      # terminal 1
 *   npm run smoke           # terminal 2
 *
 * `SMOKE_API=http://localhost:<port>/api` points it at another server.
 */

import { HttpTransport, TripleClient } from "../sdk/client/index.ts";
import { newId } from "../sdk/shared/transaction.ts";
// The registry stamps each query with the hash the server knows it by.
import "./server/queries.registry.ts";
import {
  everyTodo,
  firstTodos,
  myTodos,
  oneTodo,
  openTodos,
  teamTodos,
  todosOf,
  userName,
  userWithTodos,
} from "./shared/queries.ts";
import { DEMO_TEAM, DEMO_USER, OTHER_USER, app, Member, memberId, Team, Todo } from "./shared/schema.ts";

const api = process.env.SMOKE_API ?? "http://localhost:3000/api";
const connect = () =>
  new TripleClient({ app, transport: new HttpTransport(api), actor: "$actor_christian" });

const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

const client = connect();
client.connect();
const todos = client.watch(myTodos);

let notifications = 0;
todos.subscribe(() => notifications++);

await todos.ready;
const rows = () => todos.data ?? [];
log("watch", `${rows().length} todos (${todos.status}), ${client.size} triples cached`);

// No equality the rules could hide behind: every todo this caller may see.
// Ada's private one is not filtered out by a where; it is absent from the
// caller's world (§10.5).
const every = client.watch(everyTodo);
await every.ready;
if (every.data?.length !== 3) {
  throw new Error(`every instance: expected 3 visible of 4, got ${every.data?.length}`);
}
log("every instance", `${every.data.length} todos visible (4 in the store; Ada's private one is not)`);
every.close();

// create — optimistic: the local re-run paints it before the server answers
const id = newId("todo");
const creating = client.transact((tx) => {
  tx.edit(Todo, id).text = "written by the client sdk";
  tx.edit(Todo, id).completed = false;
  tx.edit(Todo, id).owner = { _id: DEMO_USER };
});
await new Promise((resolve) => setImmediate(resolve));
log("optimistic", `visible before ack: ${rows().some((t) => t._id === id)}, pending: ${client.pendingCount}`);
await creating;
await settle();
log("create", `${rows().length} todos, pending: ${client.pendingCount} (ack absorbed, no refetch)`);

const row = () => rows().find((todo) => todo._id === id);

// single-valued → set replaces
await client.transact((tx) => (tx.edit(Todo, id).text = "renamed once"));
await client.transact((tx) => (tx.edit(Todo, id).text = "renamed twice"));
await settle();
log("set x2", `text ${JSON.stringify(row()?.text)}, ${textTriples()} triple in the store`);

await client.transact((tx) => {
  tx.edit(Todo, id).text = "intermediate";
  tx.edit(Todo, id).text = "final";
});
await settle();
log("set x2 in 1 tx", `text ${JSON.stringify(row()?.text)}, ${textTriples()} triple`);

// multiple → add appends
await client.transact((tx) => {
  tx.edit(Todo, id).tags.push("a");
  tx.edit(Todo, id).tags.push("b");
});
await client.transact((tx) => tx.edit(Todo, id).tags.push("c"));
await settle();
log("add x3", JSON.stringify(row()?.tags));

// the store is a set — re-adding is a no-op
await client.transact((tx) => tx.edit(Todo, id).tags.push("c"));
await settle();
log("re-add 'c'", `${JSON.stringify(row()?.tags)} (a set: still one 'c')`);

// a write to something this query does not read must not wake it
await settle();
const quiet = notifications;
await client.transact((tx) => (tx.edit(Team, DEMO_TEAM).name = "Platform team"));
await settle();
log("unrelated write", `notifications ${quiet} → ${notifications} (team/name is not in this query)`);

// delete removes the subject and inbound refs
await client.transact((tx) => tx.delete(id));
await settle();
log("delete", `${rows().length} todos, row gone: ${row() === undefined}`);

// §4.5: a create missing a required field is refused — passes the rules (owner is
// me), fails the schema guarantee (no `completed`)
const partial = await client
  .transact((tx) => {
    const nid = newId("todo");
    tx.edit(Todo, nid).text = "half a todo";
    tx.edit(Todo, nid).owner = { _id: DEMO_USER };
  })
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
log("required field", partial);

// rules: another user's data never arrives
const everything = JSON.stringify(client.snapshot());
log("rules", `Ada's todo in the cache: ${everything.includes("Ada's private todo")}, ${client.size} triples cached`);

const refused = await client
  .transact((tx) => (tx.edit(Todo, "todo_not_mine").text = "hacked"))
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
log("write to Ada's", refused);

// traversal: read via team membership, write still owner-only
const team = client.watch(teamTodos, { team: DEMO_TEAM });
await team.ready;
const teamRows = () => team.data ?? [];
const shared = teamRows()[0];
log("team traversal", `${teamRows().length} team todo visible, owned by ${shared?.owner?.name} (not me)`);

const teamText = () => teamRows().find((t) => t._id === shared!._id)?.text;
const editing = client
  .transact((tx) => (tx.edit(Todo, shared!._id).text = "hijacked"))
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
await new Promise((resolve) => setImmediate(resolve));
log("optimistic edit", `text is ${JSON.stringify(teamText())} while pending`);
const editShared = await editing;
await settle();
log("edit team todo", editShared);
log("reject revert", `text is back to ${JSON.stringify(teamText())}`);

// §4.6: a subject's id prefix declares its entity — wrong pairings never leave
// the client
const wrongEntity = await client
  .transact((tx) => (tx.edit(Todo, DEMO_TEAM).text = "confused"))
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
log("wrong entity", wrongEntity);

// §10.6: leaving the team is a permission change. The team watch re-runs on
// the server and its rows leave the result.
await client.transact((tx) => tx.delete(memberId(DEMO_TEAM, DEMO_USER)));
await until(() => teamRows().length === 0);
log("leave team", `${teamRows().length} team todos left — revocation reached the watch live`);
team.close();

const rejoin = await client
  .transact((tx) => {
    tx.edit(Member, memberId(DEMO_TEAM, DEMO_USER)).team = { _id: DEMO_TEAM };
    tx.edit(Member, memberId(DEMO_TEAM, DEMO_USER)).user = { _id: DEMO_USER };
  })
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
log("rejoin", `${rejoin} — you cannot grant yourself back in`);

// §4.5 + §9.1: deleting a user other subjects still require is refused —
// referential integrity from required refs plus authoritative delete.
const refInt = await client
  .transact((tx) => tx.delete(DEMO_USER))
  .then(() => "ALLOWED")
  .catch((error: Error) => error.message);
log("ref integrity", refInt);

// §13: the ephemeral fast path
let frame: unknown;
const offEphemeral = client.onEphemeral((_actor, payload) => (frame = payload));
client.broadcast({ cursor: [12, 34] });
await settle();
log("ephemeral", `broadcast echoed back: ${JSON.stringify(frame)} (never logged, never versioned)`);
offEphemeral();

// §13: transact reports its outcome
const outcome = await client.transact((tx) => {
  const oid = newId("todo");
  tx.edit(Todo, oid).text = "outcome check";
  tx.edit(Todo, oid).completed = false;
  tx.edit(Todo, oid).owner = { _id: DEMO_USER };
});
log("outcome", `online write → "${outcome}"`);

// a live window — orderBy + limit; the server re-runs it and keeps it full
const win = client.watch(firstTodos, { owner: DEMO_USER, limit: 2 });
await win.ready;
const winRows = () => win.data ?? [];
log("window", `${winRows().length} rows, first: ${JSON.stringify(winRows()[0]?.text)}`);
await client.transact((tx) => {
  const aid = newId("todo");
  tx.edit(Todo, aid).text = "AAA sorts first";
  tx.edit(Todo, aid).completed = false;
  tx.edit(Todo, aid).owner = { _id: DEMO_USER };
});
await until(() => winRows()[0]?.text === "AAA sorts first");
log("window shift", `first is now: ${JSON.stringify(winRows()[0]?.text)}`);
const head = winRows()[0]!._id;
await client.transact((tx) => tx.delete(head));
await until(() => winRows().length === 2 && winRows()[0]?._id !== head);
log("window refill", `${winRows().length} rows after deleting the head — refilled`);
win.close();

// one row by id; an absent (or invisible — same thing, §10.5) id is null
const one = client.watch(oneTodo, { id: rows()[0]!._id });
const ghost = client.watch(oneTodo, { id: "todo_nope" });
await Promise.all([one.ready, ghost.ready]);
log("get", `pinned: ${JSON.stringify(one.data?.text)} · absent: ${JSON.stringify(ghost.data)}`);
ghost.close();

// a join is two reads in one function
const joined = client.watch(userWithTodos, { user: DEMO_USER });
await joined.ready;
log("join", `${JSON.stringify(joined.data?.name)} ← ${joined.data?.todos.length} todos`);
joined.close();

// Query.not refines a where
const open = client.watch(openTodos, { owner: DEMO_USER });
await open.ready;
log("not", `${open.data?.length} open todos · none completed: ${(open.data ?? []).every((r) => !r.completed)}`);
open.close();

// an IN list: todos of either user, each only where the rules allow
const either = client.watch(todosOf, { owners: [DEMO_USER, OTHER_USER] });
await either.ready;
log("in list", `${either.data?.length} todos across two owners (Ada's private one stays hidden)`);
either.close();

// §4.7 — object values: one triple, replaced whole, validated against the shape
// on BOTH write paths (draft: early throw; server: authoritative reject).
const target = rows()[0]!._id;
await client.transact((tx) => {
  tx.edit(Todo, target).position = { x: 10, y: 20 };
});
await client.transact((tx) => {
  tx.edit(Todo, target).position = { x: 11, y: 21 }; // replaced WHOLE
});
let shapeError = "";
try {
  await client.transact((tx) => {
    tx.edit(Todo, target).position = { x: 1 } as never; // y missing
  });
} catch (error) {
  shapeError = (error as Error).message;
}
await until(() => one.data?.position?.x === 11);
log("object value", `position ${JSON.stringify(one.data?.position)} · bad shape throws: ${shapeError !== ""}`);
one.close();

// closing a watch releases what it held: after a short grace, triples no
// other watch reads leave the cache. Ada's name is read by this watch only.
const peek = client.watch(userName, { user: OTHER_USER });
await peek.ready;
const beforeEvict = client.size;
peek.close();
await new Promise((resolve) => setTimeout(resolve, 400));
log("release on close", `cache ${beforeEvict} → ${client.size} triples — Ada's name dropped with its last watch`);

// a second client converges on the same result
const other = connect();
other.connect();
const otherTodos = other.watch(myTodos);
await otherTodos.ready;
const otherRows = () => otherTodos.data ?? [];
log("second client", `${otherRows().length} todos (converged: ${otherRows().length === rows().length})`);

// realtime: a write on one client reaches the other's watch with no refresh
const liveId = newId("todo");
const started = performance.now();
await client.transact((tx) => {
  tx.edit(Todo, liveId).text = "pushed live";
  tx.edit(Todo, liveId).completed = false;
  tx.edit(Todo, liveId).owner = { _id: DEMO_USER };
});
await until(() => otherRows().some((todo) => todo._id === liveId));
log("live push", `second client saw the write in ${Math.round(performance.now() - started)}ms`);

client.disconnect();
other.disconnect();
process.exit(0);

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a live update");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function textTriples(): number {
  return client.snapshot().filter((t) => t[0] === id && t[1] === "todo/text").length;
}

function log(label: string, detail: string): void {
  console.log(`  ${label.padEnd(16)} ${detail}`);
}
