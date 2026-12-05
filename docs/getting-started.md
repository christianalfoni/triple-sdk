# Getting started

A workspace is a schema, a set of functions, and one server. The client never sends source. It sends the hash the build stamped, plus JSON arguments.

## Schema

Configure the schema first, derive the models from it, then build the app from those models. Names come from the keys in `build`. A ref's id prefix is that name: `issue_…` is an issue.

```ts
import { Schema } from "triple-sdk/schema";

const AppSchema = Schema.configure({ auth: { isAdmin: Schema.boolean() } });

const User = AppSchema.from({
  name: Schema.string(),
  auth: Schema.ref("$Auth"),
});

const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  closedAt: Schema.number().optional(),
})
  .roles({ owner: "owner.auth", admin: "$auth.isAdmin" })
  .rules({ read: ["owner", "admin"], update: ["owner", "admin"] });

export const app = AppSchema.build({ User, Issue });
```

`.roles()` names a path that ends on a `$Auth` ref, or a boolean on the auth row. `"owner.auth"` holds when that id is `auth._id`. `"$auth.isAdmin"` holds when the boolean is true. `.rules({ read: ["owner", { roles: ["teammate"], where: { status: Query.not("draft") } }] })` allows the verb when any entry holds. A string is one role. A `{ roles, where }` entry requires every named role and a row that matches the where. No `.rules()` means the model is public. See [Schema and access](schema-and-access.md).

## A query

```ts
import { Query } from "triple-sdk/fn";
import type { Ref } from "triple-sdk/types";

export const openForMe = app.query(async (db, { auth }) => {
  const open = await db.issues.where({ owner: { auth }, status: Query.not("done") }).select({ title: true, status: true });
  return open.map((row) => ({ title: row.title, status: row.status }));
});
```

`where` is an indexed read. `select` reads only those fields. `auth` is the signed-in caller, taken from the connection, and it is null when the connection has no caller. Passing that object compares `User.auth` by `_id`. A null auth matches nothing. `Query.not("done")` stays on that index. On the server, a row the caller may not see is absent. `_id` is assigned by the system.

## A mutation

```ts
export const closeIssue = app.mutation(async (db, _ctx, { issueId }: { issueId: string }) => {
  const issue = await db.issues.get(issueId);
  if (!issue || issue.status === "done") return;
  await db.issues.update(issueId, { status: "done", closedAt: db.now() });
});
```

`db.issues.get` takes the ref. `db.now()` is the server's clock on the server; the client paints with its own and the ack replaces it. `db.id(Issue)` mints an id from the seed the client sent, so both sides mint the same id when they take the same path. See [Mutations](mutations.md).

## Server

```ts
import { TripleServer } from "triple-sdk/server";
import { createHttpHandler } from "triple-sdk/server/http";
import { queryRegistry, mutationRegistry } from "./queries.registry.ts";

const server = new TripleServer({
  app,
  queries: queryRegistry,
  mutations: mutationRegistry,
});

// createHttpHandler(server, (req) => actorIdFrom(req))
// The verified token writes the auth row. Clients cannot.
server.auth.upsert(actorId, { isAdmin }); // typed: the fields come from Schema.configure({ auth })
```

Identity comes from the connection. It is not a field of the message. `server.auth.upsert` and `server.auth.delete` commit through the normal path, so a connected caller is refreshed and their queries re-run. An unknown hash is an error. A schema fingerprint the server does not accept is `schema_mismatch`.

The registry is generated. See [Build step and versioning](build-and-versioning.md).

## Client

```ts
import { TripleClient, HttpTransport, indexedDbPersistence } from "triple-sdk/client";

const client = new TripleClient({
  app,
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

await client.mutate(closeIssue, { issueId });
```

`open` stays open for the life of the app, so the triples are local before a screen asks. `live.status` is `local`, `confirmed`, `provisional`, `loading`, `error`, or `outdated`. See [Local-first and offline](local-first.md).

`client.watch` and `client.run` still accept a declarative `Query.from(...)`. Function queries sit next to that, they do not remove it.

## Vite

```ts
import { functionQueries } from "triple-sdk/fn/extract";

export default { plugins: [functionQueries()] };
```

The plugin rewrites `query(fn)` and `mutation(fn)` to `query(fn, "<hash>")` and `mutation(fn, "<hash>")` using the source text, so a minifier cannot change the hash. The server imports the same modules through the generated registry and runs those functions.
