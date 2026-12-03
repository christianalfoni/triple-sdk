# Getting started

A workspace is a schema, a set of functions, and one server. The client never sends source. It sends the hash the build stamped, plus JSON arguments.

## Schema

Names come from the keys in `Schema.build`. A ref's id prefix is that name: `issue_…` is an issue.

```ts
import { Schema } from "triple-sdk/schema";

const User = Schema.from({
  name: Schema.string(),
}).roles({ self: "$me" });

const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  closedAt: Schema.number().optional(),
})
  .roles({ owner: "owner" })
  .rules({ read: "owner", write: "owner" });

const app = Schema.define({ user: User, issue: Issue });
export const schema = app.schema;
```

`.roles()` names paths. `"owner"` means the caller is that user. `"$me"` means the row is the caller. `.rules()` lists those names for read and write. No `.rules()` means the model is public. See [Schema and access](schema-and-access.md).

## A query

```ts
import { Query } from "triple-sdk/fn";
import type { Ref } from "triple-sdk/types";

export const openForMe = app.query(async (db, { me }) => {
  const open = await db.issues.where({ owner: me, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});
```

`where` is an indexed read. `select` reads only those fields. `me` is the signed-in caller, taken from the connection, not from the arguments. `Query.not("done")` stays on that index. On the server, a row the caller may not see is absent, not an error.

## A mutation

```ts
export const closeIssue = app.mutation(async (db, _ctx, { id }: { id: Ref<typeof Issue> }) => {
  const issue = await db.issues.get(id);
  if (!issue || issue.status === "done") return;
  await db.issues.update(id, { status: "done", closedAt: db.now() });
});
```

`db.issues.get` takes the ref. `db.now()` is the seed the client sent, so the client and the server write the same `closedAt` when they take the same path. `db.id(Issue)` mints an id from that same seed. See [Mutations](mutations.md).

## Server

```ts
import { TripleServer } from "triple-sdk/server";
import { createHttpHandler } from "triple-sdk/server/http";
import { queryRegistry, mutationRegistry } from "./queries.registry.ts";

const server = new TripleServer({
  schema,
  queries: queryRegistry,
  mutations: mutationRegistry,
});

// createHttpHandler(server, (req) => actorIdFrom(req))
```

Identity comes from the connection. It is not a field of the message. An unknown hash is an error. A schema fingerprint the server does not accept is `schema_mismatch`.

The registry is generated. See [Build step and versioning](build-and-versioning.md).

## Client

```ts
import { TripleClient, HttpTransport, indexedDbPersistence } from "triple-sdk/client";

const client = new TripleClient({
  schema,
  transport: new HttpTransport("/api"),
  persistence: indexedDbPersistence({ name: "app" }),
});
await client.ready;

const open = client.watch(openForMe);
const live = client.watch(openForMe);
await live.ready;
live.subscribe((rows) => {
  // rows is undefined while the read is provisional
});

await client.mutate(closeIssue, { id });
```

`open` stays open for the life of the app, so the triples are local before a screen asks. `live.status` is `local`, `confirmed`, `provisional`, `loading`, `error`, or `outdated`. See [Local-first and offline](local-first.md).

`client.watch` and `client.run` still accept a declarative `Query.from(...)`. Function queries sit next to that, they do not remove it.

## Vite

```ts
import { functionQueries } from "triple-sdk/fn/extract";

export default { plugins: [functionQueries()] };
```

The plugin rewrites `query(fn)` and `mutation(fn)` to `query(fn, "<hash>")` and `mutation(fn, "<hash>")` using the source text, so a minifier cannot change the hash. The server imports the same modules through the generated registry and runs those functions.
