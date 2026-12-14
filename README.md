# Triple SDK

A local-first sync engine on triples. You write a query or a mutation as an ordinary async function. The same function runs on the client, against the rows it has already synced, and on the server, where it is the authority. The wire carries a hash and the arguments, never the source. One workspace is one writer — a SQLite file, or one Cloudflare Durable Object — so a commit is just a transaction.

```ts
const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });

const User = AppSchema.from({
  name: Schema.string(),
  email: Schema.string(),
  actor: Schema.ref("$actor"),
});

const Team = AppSchema.from({
  name: Schema.string(),
  members: Schema.many(() => Member, "team"), // reverse relation: Member where team = this
  issues: Schema.many(() => Issue, "team"),
})
  .roles({ member: ["members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({ read: ["member", "admin"], update: ["admin"] });

const Member = AppSchema.from({ team: Schema.ref(Team), user: Schema.ref(User) })
  .roles({ self: ["user.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({ read: ["self", "teammate", "admin"], update: ["admin"] });

const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("draft", "open", "done"),
  notes: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
  comments: Schema.many(() => Comment, "issue"),
})
  .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({
    read: ["owner", "admin", { roles: ["teammate"], where: { status: Query.not("draft") } }],
    update: ["owner", "admin"],
    fields: {
      notes: { read: ["owner", "admin"] },
      status: { write: ["owner", "teammate", "admin"] },
    },
  });

const Comment = AppSchema.from({ body: Schema.string(), author: Schema.ref(User), issue: Schema.ref(Issue) })
  .roles({ author: ["author.actor", "=", "$actor"], reader: ["issue.team.members.user.actor", "=", "$actor"] })
  .rules({ read: ["author", "reader"], update: ["author"] });

export const app = AppSchema.build({ User, Team, Member, Issue, Comment });

export const openForMe = app.query(async (db, { actor }) =>
  db.issues
    .where({ owner: { actor }, status: Query.not("done") })
    .select({ title: true, status: true }),
);

export const myTeams = app.query(async (db, { actor }) => {
  if (!actor) return [];
  const mine = await db.users.where({ actor: { _id: actor._id } });
  const me = mine[0];
  if (!me) return [];
  return db.teams.where({ members: { user: { _id: me._id } } }).select({ name: true, members: { user: { name: true } } });
});

export const issueDetail = app.query(async (db, _ctx, { id }: { id: Ref<typeof Issue> }) =>
  db.issues.get(id).select({
    title: true, status: true, notes: true,
    owner: { name: true },
    team: { name: true, members: { user: { name: true } } },
    comments: { body: true, author: { name: true } },
  }));

export const closeIssue = app.mutation(async (db, _ctx, { issueId }: { issueId: string }) => {
  await db.issues.update(issueId, { status: "done" });
});

export const addComment = app.mutation(async (db, { actor }, args: { issue: Ref<typeof Issue>; body: string; author: Ref<typeof User> }) => {
  if (!actor) return;
  await db.comments.create({ issue: args.issue, body: args.body, author: args.author });
});

const client = new TripleClient({ app, transport });
client.watch(openForMe);
client.watch(issueDetail, { id });
await client.mutate(closeIssue, { issueId });
```

A cycle (`Team` ↔ `Member`, `Issue` ↔ `Comment`) needs a type on each side, because TypeScript cannot infer it: `type TeamSchema = { name: Schema.String; members: Schema.Many<MemberSchema, "team"> }`, and the thunk that closes the cycle returns it, `Schema.many((): MemberSchema => Member, "team")`. The types mirror the builders (`Schema.String`, `Schema.Ref<T>`, `Schema.Many<T, "field">`, `Schema.Optional<…>`), the models stay inferred, and a type that disagrees with its model is an error on the thunk. The compiling version is `packages/sdk/src/sdk/shared/roles.type-test.ts`. `Schema.configure` comes first: the actor fields, when the app has callers. Models are derived from it with `AppSchema.from`, and `AppSchema.build` assembles them into the app. `build` accepts only models derived from that same configured schema. `app.query` and `app.mutation` type `db` from the models passed to `build`. The server and the client both take the `app`, and `server.actor.upsert` is typed from its actor fields. `Query.not` is the only negation, and it belongs in `where`. A `oneOf` rejects a literal outside the enum.

| Form | What it allows | Shared execution |
| --- | --- | --- |
| `["owner.actor", "=", "$actor"]` | The path ends on a `$actor` ref. It holds when that id is `actor._id` | Keyed by the caller, unless an actor boolean alone grants the read |
| `["team.members.user.actor", "=", "$actor"]` | The path ends on `$actor` through the member rows | Keyed by the team ids |
| `["$actor.isAdmin", "=", true]` | A boolean on the actor row. It holds when the field is true | Callers with the same actor fields share one run |
| `["$actor.orgId", "=", "orgId"]`, `["$actor.level", ">=", "clearance"]` | An actor field compared with a row field, through refs if the path has them: `=`, `!=`, `>`, `>=`, `<`, `<=`. A list field holds when any item does. A ref compares by id, with `=` or `!=` | Callers with the same `orgId` (or `level`) share one run |
| `{ roles: ["owner", "teammate"], where: { status: Query.not("draft") } }` | Every named role, and the row matches the where. The same operators as a query, including a nested ref | The key uses the roles. The where filters rows inside that shared run |
| `{ roles: ["cleared"], where: (row) => row.status !== "draft" }` | A clause's `where` as a function of the row, for what the object shape cannot say. Under `after` it gets the row as it lands. It is not given the caller: that is a role. A throw does not hold | Yes: everyone gets the same answer |
| no `.rules()` | Anyone can read and write | Yes |
| omitted verb | The verb is denied. `update` covers create and delete when those are omitted | |
| `fields.notes.read` | Stricter than the row. Absent callers get `string \| undefined`, and the triple is not loaded | |
| `fields.status.write` | That field's own write bit. A teammate can set status and cannot set title | |

`.rules({ read: ["owner", "admin"] })` allows the verb when any listed entry holds. A string is one role. `{ roles: ["owner", "teammate"], where: { status: Query.not("draft") } }` allows when every named role holds and the row matches the where. The where uses the same operators as a query, including a nested ref and `Query.not`. The sharing key reads the role names. The where is applied to real rows, so a draft stays hidden from a teammate and visible to the owner, and those two do not share an execution. A path that stops before `$actor`, or a non-boolean `actor` field, is a type error, and the server throws when it starts. No `.rules()` means the model is public. A create is judged on the row as it lands, with `create` (or `update` when omitted). An update is judged on the row as it is, so nobody can grant themselves the role the write needs. A delete uses `delete` when the rule lists it, and `update` otherwise. Each field you set uses its own write list when it has one. Every server path enforces the rules: function queries and their updates, mutations, raw transacts and their acks, collaborative text, and ephemeral broadcasts. Clients cannot write `$actor`. The server writes it from the verified token with `server.actor.upsert(id, fields)`.

`select` names the fields. `true` is one triple. A nested object follows a ref or a `Schema.many`. Only those fields enter the read set, so a change to a field you did not select does not re-run the query. A field read rule applies inside the select. `_id` is on every row and every ref. The system assigns it, and a patch cannot set it. `where({ owner: { actor } })` compares the actor object by that id. A mutation stores a ref as `{ _id }` whether the caller passed a string or an object that has `_id`.

`client.watch` paints from local data when every key that run read is already here (`local`, then `confirmed`). A key that was never synced stays `provisional` instead of flashing an empty list. `client.mutate` applies on the client first, so the watch moves before the server answers. The server runs the mutation once, in one transaction, and its result replaces the optimistic one.

## Best of both

Convex is the use case: queries and mutations are functions, the run records what it read, and that read set is what makes a screen live. Identity comes from the connection (`ctx.auth` there, `actor` here). The client calls a named function by hash. Mutations are deterministic, so a retry is the same write.

Triplit is the approach: a typed schema, relations, and the database doing the work. Triplit's `Select` names attributes and `Include` follows a relationship. Our `select` nests both. `where` and `Schema.many` are index lookups. The same function runs on the client against rows already here, which is the optimistic half Triplit is built around.

What neither gives you is the part in the example above. Convex checks actor in code, once per query, and a query that reads the caller is a run per subscriber. Triplit has collection permissions — a role from the token, and a filter such as `['authorId', '=', '$token.sub']` — and [says attribute-level access control is not supported yet](https://www.triplit.dev/docs/schemas/permissions). Roles here are typed paths that end on `$actor`, compared with `actor._id` (`["team.members.user.actor", "=", "$actor"]`), or a boolean on that row (`["$actor.isAdmin", "=", true]`). Callers with the same actor fields and the same resolved paths share one execution. A field you did not select is not in the read set.

## Benchmark

Convex stands in for the use case, an app backend with server functions. Triplit stands in for the approach, a triple store. The median of three runs, [run 47392000601](https://github.com/christianalfoni/triple-sdk/actions/runs/47392000601).

| | Typical update | Slowest 1% | With 15 ms delay each way | Burst writes kept up | Server memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| triple-sdk, membership | 26.41 ms | 44.17 ms | 56.82 ms | 807 / 807 | 350 MB |
| triple-sdk, team from the sign-in | 26.36 ms | 39.25 ms | 57.09 ms | 806 / 806 | 346 MB |
| Convex | 142.19 ms | 217.41 ms | 171.88 ms | 597 / 807 | 1,403 MB |
| Triplit | 93.48 ms | 112.43 ms | 108.14 ms | 806 / 806 | 185 MB |

Steady load is a write every 500 ms. Typical update and the slowest 1% are how long until another screen shows it. The delay column is that typical time when each message waits about 15 ms going out and again coming back. The slowest 1% on that delay was 154.15 ms (membership), 150.71 ms (sign-in), 246.76 ms (Convex), and 140.28 ms (Triplit). Membership compares with Convex, which checks membership the same way. The sign-in row is Triplit's rule, `team = $session.team`. The delay should add about 30 ms to any system, and now adds 30 to 31 ms to both of ours; it added 89 ms to the sign-in setup before updates went only to the connections that watch them.

Burst is 4 users writing every 50 ms without waiting. Kept up is how many of those writes the server finished, out of how many were sent.

Server memory is the peak during the steady test on this same run: for triple-sdk, the server process's own RSS sampled every 500 ms; for Convex and Triplit, the container's peak, which also counts the OS page cache. Triplit uses less memory than triple-sdk: it keeps one result per query and updates it in place on a write, where we re-run the query. Our live data after a garbage collection is about 45 MB; most of the peak is garbage not collected yet. The SQLite checkpoint runs on a worker thread, which adds about 10 to 15 MB: the first run of each setup, on a fresh process, peaked at 314 MB, against 299 to 305 MB before the worker.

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
const server = new TripleServer({ app, queries: queryRegistry, mutations: mutationRegistry });
server.actor.upsert(actorId, { isAdmin: false }); // typed from the configured actor
```

A watch you leave open holds its triples. A screen that unmounts closes its own watch. Open the same query once when the app starts, and that watch outlives the screen, so the next visit paints from the rows already here.

```ts
const client = new TripleClient({
  app,
  transport,
  actor: me, // local runs only. The server uses the connection.
});

const open = client.watch(openForMe);

// The list screen. Closing it does not close `open`.
const list = client.watch(openForMe);
list.close();

// The detail screen, while the list rows stay on the client.
const detail = client.watch(issueDetail, { id });
detail.close();

// Back on the list. The rows are already here.
const again = client.watch(openForMe);
```

A dropped connection retries with backoff and sends the same mutation seed again, so the server returns the original result instead of applying it twice.

```ts
import { indexedDbPersistence } from "triple-sdk/client";

const client = new TripleClient({
  app,
  transport,
  actor: me,
  persistence: indexedDbPersistence({ name: "app" }),
});
await client.ready; // one read, then the cache is in memory

const open = client.watch(openForMe);
```

Reads stay on the in-memory store. `client.ready` resolves after that one load, so a watch opened next paints from the saved rows. Later flushes are debounced IndexedDB transactions: a put or delete per triple that changed, plus the outbox, cursors, and meta. `mutate` waits for `ready`, then a queued call replays with the same seed. `Schema.collabText()` is the one Yjs field. `client.presence(room)` is cursors and who's viewing, and it is never written to the log.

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
- [Future optimizations](docs/future-optimizations.md)

[`SPEC.md`](SPEC.md) is the numbered contract. [`GOALS.md`](GOALS.md) is the measured burn-down behind the storage and fan-out work.
