# Triple SDK

A local-first sync engine on triples. You write a query or a mutation as an ordinary async function. The same function runs on the client, against the rows it has already synced, and on the server, where it is the authority. The wire carries a hash and the arguments, never the source. One workspace is one writer — a SQLite file, or one Cloudflare Durable Object — so a commit is just a transaction.

```ts
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  closedAt: Schema.number().optional(),
}).access((rules) => [rules.me("owner")])
  .write((rules) => [rules.me("owner")]);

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
