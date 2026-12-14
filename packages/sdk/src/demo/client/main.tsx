import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HttpTransport, TripleClient, indexedDbPersistence } from "../../sdk/client/index.ts";
import { createHooks } from "../../sdk/client/react.ts";
import type { FunctionQueryResult } from "../../sdk/shared/fnquery.ts";
import { isRef } from "../../sdk/shared/value.ts";
import type { Triple } from "../../sdk/shared/types.ts";
import { DEMO_ACTOR, DEMO_TEAM, DEMO_USER, app, Todo } from "../shared/schema.ts";
import { myTodos, teamTodos } from "../shared/queries.ts";

// The client holds two layers, never merged: CONFIRMED (only what the server
// said) + PENDING (optimistic previews). Reads see both; an ack or reject just
// drops a layer — no undo code exists anywhere. IndexedDB keeps the confirmed
// triples, the outbox, and the cursors. Await `client.ready` before the first
// paint so those rows are already in memory.
const client = new TripleClient({
  app,
  transport: new HttpTransport("/api"),
  persistence: indexedDbPersistence({ name: "rdf-demo" }),
  // The demo server signs everyone in as Christian. Local runs read `actor` through this.
  actor: DEMO_ACTOR,
});

client.connect(); // one stream: query-function updates + reconnect + epoch/schema handshakes

// ONE binding, next to the client: `useQuery` owns consumption — watch on
// mount, re-render on change, close on unmount (which also releases what the
// watch held from the cache).
const { useQuery, useTransaction, usePresence } = createHooks(client);

// -----------------------------------------------------------------------------
// Queries — query functions in ../shared/queries.ts. The QUERY is the unit of
// everything: what syncs, what you read, what notifies. The server runs each
// one by hash, reading through the rules; the client re-runs it locally when
// a write it made touches what the function read, and the server sends an
// update when anyone else's does.
// -----------------------------------------------------------------------------

type MyTodo = NonNullable<FunctionQueryResult<typeof myTodos>>[number];

// -----------------------------------------------------------------------------
// Mutations — DRAFTS inside transact (§9): property writes record INTENT
// (set/add/remove/delete on the wire, never deltas), the server compiles it
// against the truth, and the optimistic preview is visible before the network
// is touched. `useTransaction` is the React consumption: [run, state], where
// state resolves "committed" | "queued" (queued = durable in the outbox).
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Components — no subscribe/close anywhere: useQuery is the whole lifecycle.
// -----------------------------------------------------------------------------

function MyTodos() {
  const todos = useQuery(myTodos);
  const rows = todos.data ?? [];
  const [toggleTodo] = useTransaction((tx, todo: MyTodo) => {
    tx.edit(Todo, todo._id).completed = !todo.completed;
  });
  const [deleteTodo] = useTransaction((tx, todo: MyTodo) => tx.delete(todo._id));
  const [addTag] = useTransaction((tx, todo: MyTodo, tag: string) => {
    tx.edit(Todo, todo._id).tags.push(tag);
  });
  const name = rows[0]?.owner?.name;
  return (
    <>
      <header>
        <h1>{name ? `${name}'s todos` : "My todos"}</h1>
        <span className="stats">live</span>
      </header>
      <NewTodoForm />
      <ul>
        {rows.map((todo) => (
          <li key={todo._id} className={todo.completed ? "done" : undefined}>
            <input
              type="checkbox"
              checked={todo.completed}
              onChange={() => void toggleTodo(todo)}
            />
            <span className="text">{todo.text}</span>
            <span className="tags">
              {todo.tags.map((tag) => (
                <span key={tag} className="tag">{tag}</span>
              ))}
            </span>
            <button type="button" onClick={() => {
              const tag = prompt("Tag:");
              if (tag) void addTag(todo, tag);
            }}>+ tag</button>
            <button type="button" onClick={() => void deleteTodo(todo)}>delete</button>
          </li>
        ))}
      </ul>
    </>
  );
}

function NewTodoForm() {
  // `create` mints the id and REQUIRES the required fields — forget `completed`
  // and this does not compile (§4.5, moved to the compiler).
  const [addTodo, adding] = useTransaction((tx, text: string) => {
    tx.create(Todo, { text, completed: false, owner: { _id: DEMO_USER } });
  });
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem("text") as HTMLInputElement;
        const text = input.value.trim();
        if (!text) return;
        input.value = "";
        void addTodo(text);
      }}
    >
      <input name="text" placeholder="What needs doing?" autoComplete="off" />
      <button type="submit" disabled={adding.status === "pending"}>Add</button>
    </form>
  );
}

function TeamTodos() {
  const todos = useQuery(teamTodos, { team: DEMO_TEAM });
  return (
    <>
      <h1 className="section">Team Platform</h1>
      <ul>
        {(todos.data ?? []).map((todo) => (
          <li key={todo._id} className={todo.completed ? "done" : undefined}>
            <span className="text">{todo.text}</span>
            <span className="owner">{todo.owner?.name}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * The inspector is deliberately META: it renders the raw cache. It re-renders
 * whenever the queries above do and when presence changes — reading
 * client.size inline at render time.
 */
function StoreInspector() {
  const online = usePresence();
  const mine = useQuery(myTodos);
  useQuery(teamTodos, { team: DEMO_TEAM });
  const triples = client
    .snapshot()
    .sort((a: Triple, b: Triple) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const stats =
    mine.status === "outdated"
      ? "schema changed — refresh the page"
      : `${client.size} triples · ${online.length} online` +
        (client.outboxCount > 0 ? ` · ${client.outboxCount} queued` : "");
  return (
    <>
      <header>
        <h1>The store</h1>
        <span className="stats">{stats}</span>
      </header>
      <p className="hint">
        Every row is one triple, and only the triples your query functions read
        arrive here — Ada's private todo never does.
      </p>
      <table>
        <thead>
          <tr><th>subject</th><th>predicate</th><th>object</th></tr>
        </thead>
        <tbody>
          {triples.map(([subject, predicate, object]) => (
            <tr key={`${subject} ${predicate} ${JSON.stringify(object)}`}>
              <td className="subject">{subject}</td>
              <td className="predicate">{predicate}</td>
              <td className={isRef(object) ? "object ref" : "object"}>
                {isRef(object) ? `→ ${object._id}` : JSON.stringify(object)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function App() {
  return (
    <main>
      <section className="panel">
        <MyTodos />
        <TeamTodos />
      </section>
      <section className="panel">
        <StoreInspector />
      </section>
    </main>
  );
}

void client.ready.then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
