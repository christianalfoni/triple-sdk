# Triple SDK

A local-first sync engine on triples. You write a query or a mutation as an ordinary async function. The same function runs on the client, against the rows it has already synced, and on the server, where it is the authority. The wire carries a hash and the arguments, never the source. One workspace is one writer — a SQLite file, or one Cloudflare Durable Object — so a commit is just a transaction.

```ts
// No .query(): anyone can read a team.
const team = Schema.from({ name: Schema.string() });

const user = Schema.from({
  name: Schema.string(),
  role: Schema.oneOf("admin", "member"),
});

const member = Schema.from({
  team: Schema.ref(team),
  user: Schema.ref(user),
});

const issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(user),
  assignee: Schema.ref(user).optional(),
  team: Schema.ref(team),
  closedAt: Schema.number().optional(),
});

const comment = Schema.from({
  body: Schema.string(),
  author: Schema.ref(user),
  issue: Schema.ref(issue),
});

// Keys are singular. Policies and queries see the plurals on db: issue → db.issues.
const app = Schema.define({ user, team, member, issue, comment });

app.member
  // Describes rows. It does not run a query.
  .query((db, me) => db.members.where({ user: me }))
  .mutate(() => []); // an empty list denies every client write

app.issue
  // A list is a union. where() is equalities. pick() is a semi-join.
  .query((db, me) => [
    db.issues.where({ owner: me, status: "draft" }), // your drafts
    db.issues.where({ assignee: me }), // issues assigned to you
    db.issues.where({
      team: db.members.where({ user: me }).pick("team"),
      status: not("draft"), // teammates, once it leaves draft
    }),
  ])
  // Narrower than read: a teammate who can see it still cannot change it.
  .mutate((db, me) => db.issues.where({ owner: me }));

app.comment
  .query((db, me) => db.comments.where({ author: me }))
  .mutate((db, me) => db.comments.where({ author: me }));

export const Issue = app.issue;
export const schema = app.schema;

// me is the signed-in caller, from the connection. It is not an argument.
export const openForMe = query<typeof schema>()(async (db, { me }) => {
  const open = await db.issues.where({ owner: me, status: not("done") });
  return open.map((row) => ({ id: row.id, title: row.title }));
});

export const issueDetail = query<typeof schema>()(async (db, _ctx, args: { id: string }) => {
  const row = await db.issues.get(args.id);
  return row ? { id: row.id, title: row.title, status: row.status } : null;
});

export const closeIssue = mutation(async (db, { id }: { id: Ref<typeof Issue> }) => {
  const row = await db.get(id);
  if (!row || row.status === "done") return;
  await db.set(id, { status: "done", closedAt: db.now() });
});

const client = new TripleClient({ schema, transport, actor: me });
const live = client.watch(openForMe);
const detail = client.watch(issueDetail, { id: issueId });
await client.mutate(closeIssue, { id: issueId });
```

| Form | What it allows | Shared execution |
| --- | --- | --- |
| `where({ author: me })` | The actor is that field | Yes. Callers with the same id |
| `db.members.where({ user: me }).pick("team")` | A membership row links the actor to that team | Yes. Callers who pick the same team ids |
| `where({ status: "draft" })` and `not("draft")` | The row's field must match, or must not | Yes. Literals do not split callers |
| no `.query()` | Anyone can read | Yes, when the caller's other inputs match |
| `.mutate(() => [])` | No client writes | |
| `Policy.from` | A function. Roles, and a write rule for one field | No. One run per actor |

A function query that reads `me` is keyed by that caller too, so two people do not share the run. A closure policy is the escape hatch, for a rule the list above cannot say. It is not shared across users. Installed on the server, it replaces the grants.

```ts
const Policy = definePolicy({ actor: User });

const issuePolicy = Policy.from(Issue, {
  fields: { owner: true },
  read: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
  create: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
  update: (ctx) => ctx.fields.owner?.id === ctx.actor.id,
  delete: (ctx) => ctx.actor.role === "admin", // only an admin deletes the row
  overrides: {
    status: {
      // This field's writes use this rule instead of update.
      write: (ctx) => ctx.fields.owner?.id === ctx.actor.id || ctx.actor.role === "admin",
    },
  },
});
```

`client.watch` paints from local data when every key that run read is already here (`local`, then `confirmed`). A key that was never synced stays `provisional` instead of flashing an empty list. `client.mutate` applies on the client first, so the watch moves before the server answers. The server runs the mutation once, in one transaction, and its result replaces the optimistic one.

## Benchmark

Convex stands in for the use case, an app backend with server functions. Triplit stands in for the approach, a triple store. The middle of three runs, [run 47118224352](https://github.com/christianalfoni/triple-sdk/actions/runs/47118224352).

| | Typical update | Slowest 1% | With 15 ms delay each way | Burst writes kept up | Server memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| triple-sdk, membership | 42.73 ms | 80.13 ms | 77.82 ms | 808 / 808 | 327 MB |
| Convex | 134.15 ms | 465.72 ms | 151.61 ms | 629 / 807 | 1,517 MB |
| Triplit | 67.82 ms | 85.51 ms | 83.83 ms | 807 / 807 | 183 MB |

Steady load is a write every 500 ms. Typical update and the slowest 1% are how long until another screen shows it. The delay column is that typical time when each message waits about 15 ms going out and again coming back. The slowest 1% on that delay was 218.69 ms, 325.37 ms, and 119.69 ms.

Burst is 4 users writing every 50 ms without waiting. Kept up is how many of those writes the server finished, out of how many were sent.

Server memory is from the steady test on this same run. Triplit uses less memory than triple-sdk. The speed in the table is update time and keeping up with writes, not memory.

Triplit's SQLite adapter uses `synchronous=NORMAL`, which fsyncs at checkpoint. Triplit's confirm is a local return. Details are in [Performance](docs/performance.md#sustained-load).

## Why it's fast

- The read set is the triple keys the function touched, so a title write does not wake a status read.
- Replacing a triple with the same value is not a write.
- One execution per query, arguments, and access class. Same grants share one run.
- A new watcher joins the execution already running.
- The JSON frame is encoded once and written to every subscriber of that execution.
- The client sends a build-time hash and the arguments. The server runs the registered function.
- The client runs the same function and paints before the server answers.
- One writer per workspace: one SQLite transaction, or one Durable Object.
- Writes that arrive together share one flush. Each mutation keeps its own version, and the batch re-runs each query once.

How the read set is recorded is in [Performance](docs/performance.md#how-it-works).

### A query

```mermaid
sequenceDiagram
  participant Build
  participant Client
  participant Server
  Build->>Client: Stamp the function's hash
  Client->>Server: Subscribe with the hash and the arguments
  Server->>Server: Run the registered function on rows the access rules allow
  Server->>Server: Record the keys that run read
  Note over Server: Same hash, arguments, and access share one execution
  Server-->>Client: Encode the result once and send that frame
```

### A mutation

```mermaid
sequenceDiagram
  participant Client
  participant Server
  participant Disk as SQLite
  participant Others as Other clients
  Client->>Client: Apply the mutation locally and paint
  Client->>Server: Send the hash, the arguments, and a seed
  Server->>Server: Run the registered mutation
  Server->>Disk: Group the burst into one commit and fsync the WAL
  Server-->>Client: Ack, with this mutation's own version
  Server->>Server: Re-run queries whose read set the write overlaps
  Server-->>Others: Send that result, encoded once per query
  Client->>Client: Confirm, or roll the local write back
```

The Vite plugin stamps the source hash at bundle time. Point the server at the registry that import produces.

```ts
// vite.config.ts
import { functionQueries } from "triple-sdk/fn/extract";

export default { plugins: [functionQueries()] };
```

```ts
// server
new TripleServer({ schema, queries: queryRegistry, mutations: mutationRegistry });
```

`keep(fn, args)` holds a watch for the life of the client. Put it on screens the user leaves and comes back to. When the screen unmounts, its own watch closes, and the kept one still holds the execution and the synced rows, so the next visit paints immediately. A query with no arguments, like `openForMe`, is just `keep(openForMe)`.

```ts
const client = new TripleClient({
  schema,
  transport,
  actor: me, // local runs only. The server uses the connection.
  sync: [keep(openForMe)],
});

// The list screen. Closing it does not drop the kept watch.
const list = client.watch(openForMe);
list.close();

// The detail screen, while the list rows stay on the client.
const detail = client.watch(issueDetail, { id });
detail.close();

// Back on the list. The rows are already here.
const again = client.watch(openForMe);
```

A dropped connection retries with backoff and sends the same mutation seed again, so the server returns the original result instead of applying it twice. `Field.collabText()` is the one Yjs field. `client.presence(room)` is cursors and who's viewing, and it is never written to the log.

## Docs

- [Getting started](docs/getting-started.md)
- [Schema and access](docs/schema-and-access.md)
- [Query functions](docs/query-functions.md)
- [Live queries and sharing](docs/live-queries.md)
- [Local-first and offline](docs/local-first.md)
- [Mutations](docs/mutations.md)
- [Build step and versioning](docs/build-and-versioning.md)
- [Deployment](docs/deployment.md)
- [Performance](docs/performance.md)
- [Compared with other sync engines](docs/comparison.md)

[`SPEC.md`](SPEC.md) is the numbered contract. [`GOALS.md`](GOALS.md) is the measured burn-down behind the storage and fan-out work.
