# Getting started

A workspace is a schema, a set of functions, and one server. The client never sends source. It sends the hash the build stamped, plus JSON arguments.

## Schema

Names come from the keys in `Schema.build`. A ref's id prefix is that name: `issue_…` is an issue.

```ts
import { Schema } from "triple-sdk/schema";

const user = Schema.from({
  name: Schema.string(),
});

const issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(user),
  closedAt: Schema.number().optional(),
});

const { issue: Issue } = Schema.grants({ user, issue });
Issue
  .query(({ issues }, me) => issues.where({ owner: me }))
  .mutate(({ issues }, me) => issues.where({ owner: me }));

export const schema = Schema.build({ user, issue: Issue });
```

`.query()` describes the rows a caller may read. It does not run a query. `.mutate()` describes the rows they may write. Omit `.mutate()` and writes use the query grant. An array of descriptions is a union. `where({ owner: me })` is the rows whose `owner` is the signed-in caller. The name `issues` is the plural of the `issue` key. `.access()` and `.write()` are the old names and still work. See [Schema and access](schema-and-access.md).

## A query

```ts
import { query } from "triple-sdk/fn";
import type { Ref } from "triple-sdk/types";

export const openForMe = query(schema, async ({ issues }, { me }) => {
  const open = await issues.where({ owner: me, status: not("done") });
  return open.map((row) => ({ id: row.id, title: row.title }));
});
```

`issues.where` is an indexed read. `me` is the signed-in caller, taken from the connection, not from the arguments. `not("done")` stays on that index. Mapping the rows in JS is fine. On the server, a row the caller may not see is absent, not an error.

## A mutation

```ts
import { mutation } from "triple-sdk/fn";

export const closeIssue = mutation(async (db, { id }: { id: Ref<typeof Issue> }) => {
  const issue = await db.get(id);
  if (!issue || issue.status === "done") return;
  await db.set(id, { status: "done", closedAt: db.now() });
});
```

`db.get` takes the ref. `db.now()` is the seed the client sent, so the client and the server write the same `closedAt` when they take the same path. `db.id(Issue)` mints an id from that same seed. See [Mutations](mutations.md).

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
import { TripleClient, HttpTransport } from "triple-sdk/client";
import { keep } from "triple-sdk/fn";

const client = new TripleClient({
  schema,
  transport: new HttpTransport("/api"),
  sync: [keep(openForMe)],
});

const live = client.watch(openForMe);
await live.ready;
live.subscribe((rows) => {
  // rows is undefined while the read is provisional
});

await client.mutate(closeIssue, { id });
```

`keep` starts the watch at startup, so the triples are local before the first screen asks. `live.status` is `local`, `confirmed`, `provisional`, `loading`, `error`, or `outdated`. See [Local-first and offline](local-first.md).

`client.watch` and `client.run` still accept a declarative `Query.from(...)`. Function queries sit next to that, they do not remove it.

## Vite

```ts
import { functionQueries } from "triple-sdk/fn/extract";

export default { plugins: [functionQueries()] };
```

The plugin rewrites `query(fn)` and `mutation(fn)` to `query(fn, "<hash>")` and `mutation(fn, "<hash>")` using the source text, so a minifier cannot change the hash. The server imports the same modules through the generated registry and runs those functions.
