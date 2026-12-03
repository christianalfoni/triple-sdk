# Triple SDK

A local-first sync engine on triples. You write a query or a mutation as an ordinary async function. The same function runs on the client, against the rows it has already synced, and on the server, where it is the authority. The wire carries a hash and the arguments, never the source. One workspace is one writer — a SQLite file, or one Cloudflare Durable Object — so a commit is just a transaction.

```ts
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  closedAt: Schema.number().optional(),
})
  .query((rules) => [rules.me("owner")])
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

## Benchmark

Convex stands in for the use case, an app backend with server functions. Triplit stands in for the approach, a triple store. [Run 47118224352](https://github.com/christianalfoni/triple-sdk/actions/runs/47118224352). Steady load is three runs, median p50 and p99, write to visible. The probe is open-loop: four writers issue a write every 50 ms and do not wait.

| | loopback p50 | loopback p99 | netem p50 | netem p99 | probe confirmed | probe visible p50 | probe visible p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| triple-sdk, membership | 42.73 ms | 80.13 ms | 77.82 ms | 218.69 ms | 808/808 | 55.94 ms | 92.55 ms |
| Convex | 134.15 ms | 465.72 ms | 151.61 ms | 325.37 ms | 629/807 | 12,267 ms | 19,150 ms |
| Triplit | 67.82 ms | 85.51 ms | 83.83 ms | 119.69 ms | 807/807 | 130.35 ms | 192.97 ms |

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
