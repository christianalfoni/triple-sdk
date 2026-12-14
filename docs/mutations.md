# Mutations

A mutation is an async function, hashed and registered like a query. The client runs it for the optimistic paint. The server runs it again, inside one transaction, and that run is the one that is stored.

```ts
export const closeIssue = app.mutation(async (db, _ctx, { issueId }: { issueId: string }) => {
  const issue = await db.issues.get(issueId);
  if (!issue || issue.status === "done") return;
  await db.issues.update(issueId, { status: "done", closedAt: db.now() });
});

await client.mutate(closeIssue, { issueId });
```

`client.mutate` returns the function's return value. Online, that is the server's return value. Offline, it is the local one, and the call is queued.

## What db can do

A mutation reaches rows through the same model names a query uses.

| Call | Effect |
| --- | --- |
| `db.issues.get(id)` | The row, or null. Sees this run's earlier writes. |
| `db.issues.where(filter)` | The matching rows, with the same operators as a query's where. Sees this run's earlier writes, and leaves out rows the caller may not read. |
| `db.issues.update(id, patch)` | Sets fields. A list field replaces the list. |
| `db.issues.create(fields)` | Mints an id from the seed and writes the row. Refused when that id already names a row. |
| `db.issues.remove(id)` | Deletes the row and inbound refs. |
| `db.now()` | On the server, the server's clock; in the client's optimistic run, the seed's time, which the ack replaces. Every call in a run returns the same number. A client's clock can be wrong or forged, and a time a mutation writes is shared data, so the server decides it. |
| `db.id(Issue)` | An id derived from the seed and a counter: `issue_<nonce>_0`, then `_1`. |

Each model only takes its own ids: `db.issues.update(userId, …)` is refused.

A mutation is a transaction: it reads, then writes from what it read, and mutations run one at a time per workspace. So a check like "at most five open issues each" holds:

```ts
export const openIssue = app.mutation(async (db, { actor }, args: { owner: string; title: string }) => {
  const mine = await db.issues.where({ owner: args.owner, status: "open" });
  if (mine.length >= 5) throw new Error("At most five open issues each.");
  await db.issues.create({ title: args.title, status: "open", owner: { _id: args.owner } });
});
```

`where` leaves out rows the caller may not read, so a mutation cannot learn that hidden rows exist by counting them. A uniqueness check across rows the caller cannot see is not something a mutation can do.

## Who may write

The rules are checked on the server for every write. The client runs the same function before the optimistic paint when `actor` is set, and a local denial only skips the paint (see Authorization). Each row is judged in the state it exists in:

- **create**: the row as it lands. The model's `create` list, or `update` when `create` is omitted.
- **update**: the row as it is before the write. A teammate cannot make themselves an issue's owner, because the issue they edit is not theirs. The owner can still hand it to someone else.
- **delete**: the row as it is. `delete`, or `update` when omitted.

A field with its own `write` list uses that list instead of the verb.

The client picks the seed (`now`, and a 12-character hex `nonce` from `crypto.getRandomValues`) and sends it with the hash and the args. A ref field accepts a string id or any object with `_id`, and the stored triple is `{ _id }` only. The server uses that seed. A function that takes the same branches mints the same ids and the same timestamps, so the optimistic rows and the committed rows are the same rows.

If the server's reads differ — the issue was already closed, the owner changed — the branches differ. The server's delta is the one that commits. The ack also carries the post-commit triples of every subject the function read or wrote. The client replaces those subjects and drops the optimistic overlay in one step, so a server no-op does not flash the stale local value back and then forward again.

## One writer

Mutations on a cell run one at a time, whoever sends them. The function is async, so two calls could otherwise interleave at an `await` and lose an update. The server keeps one queue per cell. It moves on as soon as a mutation joins the flush group, so a burst still shares one fsync. A Durable Object is already single-threaded; the queue is what gives a Node cell the same shape.

There is no multi-writer optimistic concurrency control. The server does not compare a version the client read and reject on mismatch. It re-runs the function on the committed store. That is the authority. Two offline clients that both close an issue both replay; the second run sees the first run's commit and returns without writing.

## Raw writes are off unless you opt in

`client.transact((tx) => …)` sends raw operations (set, add, remove) instead of calling a registered mutation. It is off by default: the server refuses it, and the client refuses before it paints. Then only registered mutations write, so a check a mutation makes in code, such as "a done issue stays done", cannot be skipped by sending the operations directly. The rules apply on both paths.

```ts
const AppSchema = Schema.configure({ actor: { … }, rawWrites: true }); // allow client.transact
```

## Authorization

The server checks every write with the rules in "Who may write" above, through the same guard every other path uses. A function `where` in a write clause gets the row before the write, and under `after` the row as it lands. A failure is `MutationRejected` with `code: "access"`, the optimistic delta is removed, and watches re-run on the previous rows.

The client runs the same check before it paints. Its cache is partial, so a membership row the client never synced can make an allowed write look denied. A local denial therefore only skips the optimistic paint: the write is still sent, and the server's answer is the one that counts.

## Errors

`MutationRejected` carries a `code`:

| Code | When |
| --- | --- |
| `access` | A write rule or the policy refused the delta. |
| `unknown_mutation` | The hash is not in this build's registry. |
| `schema_mismatch` | The schema fingerprint is not accepted. The client freezes. |
| `invalid` | The seed, the arguments, or the return value is not usable. |
| `failed` | The function threw. |

## Retries

The seed is the idempotency key. The server keeps the last 128 successful calls per caller, keyed by `nonce:now`. A retry of the same seed does not run the function again. The ack is the original one: same return value, and the log does not grow. A different seed is a different call, even if the arguments match.

That is what a shaky connection needs. The outbox replays the same seed. A lost response followed by a retry cannot close an issue twice or mint a second row.

`client.pendingMutations` lists calls the server has not acknowledged. `queued` means the call is in the outbox. `client.syncStatus` is `connecting`, `live`, `reconnecting`, or `offline`. The stream reconnects with exponential backoff and jitter (from 200ms, capped at 30s) and sends each watch's cursor, so the resume is a diff when the cursor is still in the last 8 snapshots.

## Offline

A network failure keeps the optimistic rows and queues `{ hash, args, seed }` plus the local delta. It does not queue a patch the client invented independently of the function. On reconnect the queue replays in order, same seed. The server runs each call it has not seen. The ack rebases, as above.

This is not offline-first. The queue exists so a blip does not lose a click. Reads of keys that were never synced stay provisional. Two clients offline for a long time do not merge; the second replay sees the first commit.

The queue lives in IndexedDB, next to the triples and the cursors. `await client.ready` on the next boot restores the call, and the replay sends the same seed. If the schema generation changed underneath it, the cache is dropped and an entry that still compiles is kept. One that does not is reported through `onRejected`. A hash the server rejects takes the optimistic rows off.

Ordinary `client.transact((tx) => { ... })` is still there for a draft that is not a function. A function mutation is the one that round-trips as code identity instead of as a list of operations.
