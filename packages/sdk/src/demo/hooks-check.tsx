/**
 * `useQuery` lifecycle proof, on REAL React + real DOM (happy-dom):
 *   1. the hook renders a query function's result once its watch runs,
 *   2. a transact re-renders through the hook,
 *   3. new arguments re-key the watch (the old one closes, the new one loads),
 *   4. unmount closes the watch — and the cache drops what nothing watches.
 * StrictMode is ON, so mount/effect double-invocation is exercised too.
 */
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, { window, document: window.document });
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { StrictMode } = await import("react");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

const { MemoryStorage } = await import("../sdk/shared/storage.ts");
const { TripleServer } = await import("../sdk/server/server.ts");
const { TripleClient } = await import("../sdk/client/client.ts");
const { createHooks } = await import("../sdk/client/react.ts");
const { defineRegistry } = await import("../sdk/shared/fnquery.ts");
const { Transaction } = await import("../sdk/shared/transaction.ts");
const { app, Todo, User, DEMO_ACTOR, DEMO_USER } = await import("./shared/schema.ts");
type Transport = import("../sdk/client/transport.ts").Transport;

// Ordered by text so the rendered list is stable.
const mine = app.query(async (db, _ctx, args: { completed?: boolean }) => {
  const rows = await db.todos
    .where({ owner: DEMO_USER, ...(args.completed === undefined ? {} : { completed: args.completed }) })
    .select({ text: true });
  return rows.map((row) => ({ _id: row._id, text: row.text })).sort((a, b) => a.text.localeCompare(b.text));
});

const server = new TripleServer({
  app,
  storage: new MemoryStorage(),
  queries: defineRegistry({ [mine.hash]: mine }),
});
const seed = new Transaction(server.schema, server.storage);
seed.edit(app.$actor, DEMO_ACTOR).email = "christian@demo.test";
seed.edit(User, DEMO_USER).name = "Christian";
seed.edit(User, DEMO_USER).actor = { _id: DEMO_ACTOR };
seed.edit(Todo, "todo_h1").text = "hook it up";
seed.edit(Todo, "todo_h1").completed = false;
seed.edit(Todo, "todo_h1").owner = { _id: DEMO_USER };
seed.edit(Todo, "todo_h2").text = "already done";
seed.edit(Todo, "todo_h2").completed = true;
seed.edit(Todo, "todo_h2").owner = { _id: DEMO_USER };
server.commit(seed);

const transport: Transport = {
  transact: async (message) => server.transact(message, DEMO_ACTOR),
  broadcast: async () => {},
  fn: async (message) =>
    message.watch ? server.functions.watch(message, DEMO_ACTOR) : server.functions.run(message, DEMO_ACTOR),
  fnUnwatch: async (message) => server.functions.unwatch(message, DEMO_ACTOR),
  stream: (onMessage) => server.subscribe(DEMO_ACTOR, onMessage),
};
// A short grace, so step 4 sees the drop without waiting long.
const client = new TripleClient({ app, transport, actor: DEMO_ACTOR, fnGraceMs: 20 });
client.connect();
const { useQuery } = createHooks(client);

function List({ completed }: { completed?: boolean }) {
  const todos = useQuery(mine, completed === undefined ? {} : { completed });
  return (
    <ul>
      {(todos.data ?? []).map((todo) => (
        <li key={todo._id}>{todo.text}</li>
      ))}
    </ul>
  );
}

const fail = (message: string): never => {
  console.error(`  hooks: ${message}`);
  process.exit(1);
};
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 60)));

const container = window.document.createElement("div");
window.document.body.appendChild(container);
const root = createRoot(container as never);

// 1 — the watch runs and the hook renders its result
await act(async () => root.render(<StrictMode><List /></StrictMode>));
await settle();
if (!container.textContent?.includes("hook it up")) fail("the watch's result never rendered");

// 2 — a write re-renders through the hook
await act(async () => { await client.transact((tx) => (tx.edit(Todo, "todo_h1").text = "hooked!")); });
await settle();
if (!container.textContent?.includes("hooked!")) fail("update did not re-render");

// 3 — new arguments are a new watch: the old one closes, the new one loads.
await act(async () => root.render(<StrictMode><List completed={false} /></StrictMode>));
await settle();
if (!container.textContent?.includes("hooked!")) fail("the filtered watch missed the incomplete row");
if (container.textContent?.includes("already done")) fail("the filtered watch kept a completed row");
await act(async () => root.render(<StrictMode><List completed={true} /></StrictMode>));
await settle();
if (!container.textContent?.includes("already done")) fail("an argument change did not re-key the watch");
if (container.textContent?.includes("hooked!")) fail("the old watch's rows survived the re-key");

// 4 — unmount closes the watch; after the grace, nothing holds its triples
const before = client.size;
await act(async () => root.unmount());
await settle();
if (client.size >= before) fail(`unmount did not release (size ${before} → ${client.size})`);

console.log(
  `  hooks   watch renders ✓ · live re-render ✓ · arguments re-key the watch ✓ · unmount releases ${before} → ${client.size} triples ✓`,
);
process.exit(0);
