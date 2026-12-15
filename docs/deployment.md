# Deployment

One workspace is one cell. The cell is a `TripleServer` plus the storage adapter that owns both the triples and the log, in one transaction. The log is the truth. The store is a fold of it.

## Node

`createHttpHandler` speaks JSON posts and one Server-Sent Events stream.

```
POST /api/fn            watch or run a query
POST /api/fn/unwatch
POST /api/mutate
POST /api/transact      a draft, when the write is not a function
POST /api/collab        one collaborative-text update
POST /api/presence      room presence, not logged
POST /api/broadcast     ephemeral, not logged
GET  /api/subscribe     SSE: hello, then function updates, collab, rooms, broadcasts
```

`SqliteStorage` is the durable adapter. `MemoryStorage` is the one tests use. Both implement the same reads, including the sorted attribute range the function queries need.

`createCellHost` serves many workspaces from one process: `/w/<workspace>/api/*` builds a cell on first touch and caches it. The rule that matters is that one process owns a workspace. Scaling is moving cells between processes, not splitting one workspace across writers.

## Durable Objects

`DurableStorage` is the same contract against Cloudflare's synchronous SQLite (`ctx.storage.sql`). `createFetchHandler` is the Worker-side twin of the Node handler: same routes, `Request` / `Response`, SSE for the stream.

A Durable Object is the single writer. Mutations are also queued inside the server, because the function is async and two `await`s would otherwise interleave even on one thread. You do not add a second lock. You do not run two objects for one workspace and reconcile them. If you need a second region, that is a different workspace or a router that sends each workspace to one object.

The object does not wait for the platform's output gate. Durability and the loss window belong to Cloudflare. This SDK does not add its own fsync.

## What you still write

Authentication. `resolveActor` reads the cookie, the bearer token, or the mTLS peer, and returns an actor id or null. The id is the caller the rules see. The message body cannot choose it.

The registry. The build emits it. The server is constructed with it. A client bundle that was not produced by that build gets `unknown_query`, `unknown_mutation`, or `schema_mismatch`.

Retention. `retainLog` caps the log the store keeps beside the triples. Clients never read it. Function-query cursors are separate: eight snapshots per execution, then a reset of that execution's triples.

## What this is not

There is no hosted control plane in this repository. There is no multi-writer cluster, no CRDT merge, and no global secondary index across cells. A query runs inside the cell that holds the workspace. Its updates go to the subscribers of that cell.
