# Local-first and offline

The client store is not a replica of the database. It is the triples the watches on this client have asked for, plus optimistic writes that have not been acknowledged. A function runs against that set. If the set covers the read, the result is authoritative enough to paint. If it does not, the client waits.

## Coverage

A watch syncs the triples in that execution's read set, access-filtered, and the keys those triples cover. The next local run is covered when every key it read is in that set.

| Status | Meaning |
| --- | --- |
| `loading` | Nothing to show yet. |
| `provisional` | The local run read a key that was never synced. The previous result stays. An empty result is not shown. |
| `local` | Every key was covered. The result is from this client. The server has not agreed yet, or a write is still pending. |
| `confirmed` | The server's result matches, and nothing is pending. |
| `error` | The run failed. `live.error` is the cause. |
| `outdated` | The schema fingerprint is not one the server accepts. The client stops. |

The first watch on an empty store is provisional until the server answers, because the scan keys are not covered yet. A second watch of the same function paints locally and then confirms, as long as the first watch is still open.

`live.ready` resolves on `local` or `confirmed`. It does not resolve on `provisional`. Subscribe if you want the later confirmation:

```ts
live.subscribe((data) => {
  if (live.status === "local" || live.status === "confirmed") render(data);
});
```

## A watch that outlives the screen

```ts
const client = new TripleClient({ schema, transport });
const open = client.watch(openForMe);
```

`open` is an ordinary watch. Leave it open and the triples stay. A screen calls `client.watch(openForMe)` and closes that one on unmount. The app-level watch is still holding the rows, so the next visit can be `local` before the round trip returns.

Closing the last watch drops the triples after `fnGraceMs` (default 200ms). The next flush deletes them. What is available offline is what a live watch holds.

## Persistence

```ts
import { indexedDbPersistence } from "triple-sdk/client";

const client = new TripleClient({
  schema,
  transport,
  persistence: indexedDbPersistence({ name: "app" }),
});
await client.ready;
const open = client.watch(openForMe);
```

The in-memory store is what reads see. `persistence.load()` runs once, and `client.ready` resolves when that read is in memory, so a watch opened after it can paint from the saved rows before the server answers. The saved state is the confirmed triples, the outbox of unsent calls with their seeds, the sync cursors, the covered keys, the version, and the epoch.

Flushes are debounced. Each one is a single IndexedDB transaction: a put or delete per triple that changed, plus the outbox, cursors, and meta when those changed. A reload does not stringify the store.

`mutate` and `transact` wait for `ready`. A write made while the cache is loading is ordered after the restored outbox, and a network failure queues it with the same seed.

A different schema hash keeps triples whose field still exists and whose value still validates, and drops the rest. Those kept triples are unconfirmed: they are visible immediately, and cursors and covered keys are cleared so every watch resyncs. A triple the server does not return is removed, including a row the user can no longer read. The outbox still carries every entry whose intent compiles. The rest are reported through `onRejected`. A different server epoch deletes the stored triples and refetches. The outbox stays. A corrupt read loses only the cache.

## Cursors and reconnect

Each watch has a cursor: the version of the triple set it holds. On reconnect the client sends that cursor with `resume`, so the server does not count a second subscriber. The reply is a diff when the cursor is one of the last 8 snapshots, and a reset of that execution's triples when it is older.

Cursors and the covered keys are in IndexedDB, next to the triples and the outbox. After `await client.ready` a watch paints before the server answers, and the request it then sends carries the cursor.

A different server epoch drops the cache and refetches. The outbox is kept. See [Mutations](mutations.md).

## What is not offline

A read whose keys were never synced does not invent an answer. It stays provisional. There is no full-database replica and no background sync of tables you have not watched.

Two clients offline at once do not merge. Each queues its mutation calls. On reconnect they replay, one after another, against the server. The server's run wins. The client's optimistic rows are replaced by the subjects the server sends back. That is a rebase, not a CRDT.

The grace period (`fnGraceMs`, default 200ms) only keeps triples around after the last unwatch, so a quick re-watch does not flash provisional. It is not a conflict window.
