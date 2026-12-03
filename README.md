# Triple SDK

A local-first sync engine on triples. You write a query or a mutation as an ordinary async function. The same function runs on the client, against the rows it has already synced, and on the server, where it is the authority. The wire carries a hash and the arguments, never the source. One workspace is one writer — a SQLite file, or one Cloudflare Durable Object — so a commit is just a transaction.

```ts
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  closedAt: Schema.number().optional(),
}).query((rules) => [rules.me("owner")])
  .mutate((rules) => [rules.me("owner")]);

export const openForMe = query(async (db, { me }: { me: Ref<typeof User> }) => {
  const issues = await db.find(Issue, { owner: me });
  return issues.filter((issue) => issue.status !== "done").map((issue) => ({
    id: issue.id,
    title: issue.title,
  }));
});

export const closeIssue = mutation(async (db, { id }: { id: Ref<typeof Issue> }) => {
  const issue = await db.get(id);
  if (!issue || issue.status === "done") return;
  await db.set(id, { status: "done", closedAt: db.now() });
});

const live = client.watch(openForMe, { me });
await client.mutate(closeIssue, { id: issueId });
```

`client.watch` paints from local data when every key that run read is already here (`local`, then `confirmed`). A key that was never synced stays `provisional` instead of flashing an empty list. `client.mutate` applies on the client first, so the watch moves before the server answers. The server runs the mutation once, in one transaction, and its result replaces the optimistic one.

## Why it's fast

A write should wake the queries that read that fact, and nobody else. The details and the measurements are in [Performance](docs/performance.md#how-it-works).

**The read set is the triple keys the function touched.** A `get` or `find` records `(entity)`, `(entity, attribute)`, `(attribute, value)`, or a range on one attribute. A write looks those keys up. It does not scan the subscriber list. A function that read `status` does not re-run when `title` changes.

**A no-op is not a write.** Replacing a triple with the same value never enters the fan-out.

**One execution per query, arguments, and access class.** The query grant (`.query()`) is data, so two people with the same grants share one run. The result is computed once and handed to every subscriber of that execution. A closure policy cannot share, because the server will not guess that two functions agree.

**Joining is not a broadcast.** A new watcher attaches to the execution that is already running, or to the one in flight, and receives the cached result. Other connections are not told that someone connected. Room presence notifies only the members of that room.

**The update is encoded once.** When a shared execution changes, the JSON frame is built once and that same string is written to every subscriber.

**The query is hashed at build time.** The client sends the hash and the arguments. The server looks the function up in a registry it imported. Nothing parses a query language on the request.

**The client runs the same function.** If every key that run needs is already synced, the watch paints before the server answers, then confirms. A mutation paints the same way, and the server's transaction replaces that optimistic result.

**One writer per workspace.** The commit is one transaction on a SQLite file or one Durable Object. There is no lock across a cluster inside the cell.

**Commits that arrive together share one flush.** Each mutation still gets its own version, in order, and each caller waits until that flush has landed. Queries touched by the batch re-run once, not once per commit.

On the sustained runner ([run 47118224352](https://github.com/christianalfoni/triple-sdk/actions/runs/47118224352)), with team membership checked in all three, loopback write-to-visible median p50 was 42.73 ms for triple-sdk, 134.15 ms for Convex, and 67.82 ms for Triplit. Loopback p99 was 80.13 ms, 465.72 ms, and 85.51 ms. The open-loop probe issues a write every 50 ms without waiting. Membership confirmed 808 of 808, visible p50 55.94 ms and p99 92.55 ms. Triplit confirmed 807 of 807, visible p50 130.35 ms and p99 192.97 ms. Triplit's confirm is a local return (0.18 ms). Ours is the server ack (p50 31.31 ms), and that ack stayed flat. Convex confirmed 629 of 807 and its visible p50 was 12.3 s. triple-sdk fsyncs every commit (`synchronous=FULL`). Triplit's adapter uses `synchronous=NORMAL`, which fsyncs at checkpoint. Through the proxy, membership p99 is 218.69 ms and Triplit's is 119.69 ms. The setup and the caveats are in [Performance](docs/performance.md#sustained-load).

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

`keep(openForMe, { me })` on the client's `sync` option warms that read set at startup. A dropped connection retries with backoff and sends the same mutation seed again, so the server returns the original result instead of applying it twice. `Field.collabText()` is the one Yjs field. `client.presence(room)` is cursors and who's viewing, and it is never written to the log.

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
