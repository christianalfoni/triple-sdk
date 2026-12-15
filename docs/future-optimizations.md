# Future optimizations

Candidates that are not built. Each says what it would fix, what we measured that points at it, and what it would cost. Numbers come from the sustained-load bench (`pnpm bench:compare`, see [Performance](performance.md#sustained-load)) unless the text says otherwise. Where something is a guess, it says so.

## Incremental view maintenance

**What we do today: re-run the function.** A watch keeps the query's read set: the facts its last run read, such as "rows where `issue/team` is team_web" or "issue_17's status". A write that touches one of those facts re-runs the whole function, and the new result is compared with the old one.

Take the bench's count:

```ts
export const openCount = app.query(async (db, _ctx, args: { team: Ref<typeof Team> }) => {
  const open = await db.issues.where({ team: args.team, status: Query.not("done") });
  return open.length;
});
```

Team_web has 500 issues and someone closes issue_17.

1. The first watch ran the function: it read the team's 500 issues, kept the ones not done, and returned 500.
2. The write changes one fact: issue_17's status, from `"open"` to `"done"`.
3. That fact is in the run's read set, so the execution is affected.
4. The server runs the function again. It goes through the team's issues (a cached id list saves some reading), filters, and counts: 499.
5. 499 differs from 500, so the update is sent.

A re-run costs about what the query reads (500 rows), not what changed (one row). A first run is the same full computation. Many first runs back to back were the connect-time stalls earlier runs of the bench recorded while clients connected.

**What incremental view maintenance does instead.** Zero's server works this way. The query is a pipeline of operators that the engine understands, and each operator keeps state between writes.

1. The query is issues → keep team = team_web → keep status ≠ done → count.
2. On the first run all 500 rows flow through, and the count operator keeps 500.
3. The write enters as a change: remove issue_17 with status `open`, add issue_17 with status `done`.
4. The team filter passes both. The status filter passes the removal and drops the addition: a net change of −1.
5. The count operator applies −1, holds 499, and that is sent.

The cost follows the change, not the result. The price is that a query must be a pipeline the engine can maintain, which is why Zero has its own query language. Ours are async functions with arbitrary JavaScript in them, and an arbitrary function cannot be maintained this way.

**Three ways to get closer, in increasing cost.**

1. Extend what already patches. A cached id list is patched, not rebuilt, when the write only touches the row's own fields in the `where` (`#reuse` in `shared/fnquery.ts`), and an update is sent as row patches. Covering more `where` shapes (nested refs, relation filters) and patching the rows of a `select` would cut most re-run work without changing the API.
2. Compile common shapes. Recognize a function that is one `where`, optionally `orderBy` and `limit`, then `select` or `.length`, build a maintained pipeline for it, and keep re-running everything else. The plain-function API stays.
3. A declarative query language, maintained throughout. This is what Zero did, and it gives up plain functions, which this SDK is built around.

If re-run cost becomes the limit, start with 2. Today it is not: on a laptop a warm first run of the bench's 500-row list takes 2.3 ms at the median.

## Keep an execution warm after its last watcher leaves

When the last watcher of an execution disconnects, its cache is freed at once. That fixed a leak: before, a closed tab's executions stayed forever. It also means that when a deploy restarts every connection, each reconnecting client recomputes its queries from scratch, which is the same burst of first runs as a cold start.

Keeping an execution for a grace period (say 30 seconds) after its last watcher leaves would let reconnecting clients join the existing execution instead. The execution must keep re-running on writes during the grace period, or be checked against the log on rejoin. The cost is memory for executions nobody is watching, bounded by the grace period. Nothing here measures a reconnect storm yet; the bench's runs reconnect the same 200 clients, which is the case this would help.

## Remaining stall sources

**A slow disk spell delays writes.** A write is acked and shown only once its WAL is fsynced. The fsync runs on a libuv thread, so the server keeps answering, but the write waits. In run 47406529062 one fsync took 194 ms, writes queued behind it for up to 214 ms, and the slowest 1% of updates was 239 ms in that run; another run of the same code, without a spell, had 36 ms. The only ways to make this shorter are faster storage or weaker durability. A documented opt-in for `synchronous=NORMAL` without our own fsync (what Triplit does: a power loss can roll back recent commits, a process crash cannot) would trade one for the other per deployment.

**The commit itself sometimes blocks.** With no fsync on the main thread, the SQLite `COMMIT` only writes to the page cache, yet it took 60 to 87 ms in some runs, during the same disk spells. Our guess, not verified: the Linux kernel throttling writers while it flushes dirty pages to a slow disk (`balance_dirty_pages`). Two fixes:

- Host configuration. Lower `vm.dirty_background_bytes` so writeback starts earlier and writers are throttled less. Oracle's database documentation suggests 10 MB as a starting point, more on fast SSDs. This belongs in [Deployment](deployment.md) once measured.
- Run every SQLite write on a worker thread, so no disk call of any kind is on the main thread. Larger: the storage adapter is synchronous today (`StorageAdapter.applyMany`), and writes would become messages to the worker.

**First runs on a crowded machine.** The longest connect-time pauses are single first runs of 20 to 70 ms on the CI runner. The bench records each long block's CPU time: a 49 ms run used 23 ms of CPU, and a 37 ms run used 7.5 ms. The server was waiting for a core, which the four client processes on the same runner compete for; a production server does not share its cores with its clients. Running the bench's clients on a separate machine would measure the server alone. The warm grace period above and incremental view maintenance would both shorten the runs themselves.

**Garbage collection.** The longest collection pause in any run has been 37 ms. `--max-semi-space-size` makes young-generation collections rarer at the cost of memory; reports of its effect are mixed, so it is worth trying only against the bench's own pause table.

## Admission control

Updates for open screens now go ahead of first runs for new watches, and a slow client's updates are held and then its connection closed (see [Performance](performance.md)). Not built: a cap on how many first runs may wait at once, and a per-connection limit on watch requests. In a reconnect storm far larger than the bench's 200 clients, a cap would turn an unbounded queue into a bounded delay plus a "try again" for the overflow, which the client's jittered backoff already handles.

## The client

Each row patch is checked by hashing the whole result after applying it (`hashResult` in `client/fnlive.ts`), so a list update costs the client time proportional to the list, not to the patch. The server hashes each new result the same way. A hash maintained per row would make both follow the change. On CI, the server's share of a typical update is about 3 ms of about 17; most of the rest is the bench's client processes, each applying every update for 50 simulated clients.

## Sources

- SQLite, [Write-Ahead Logging](https://www.sqlite.org/wal.html): checkpointing from a separate thread, and `synchronous=NORMAL` durability.
- Node.js, [Don't Block the Event Loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop) and [the event loop's phases](https://nodejs.org/en/guides/event-loop-timers-and-nexttick).
- Oracle NoSQL Database, [Linux Page Cache Tuning](https://docs.oracle.com/en/database/other-databases/nosql-database/24.1/admin/linux-page-cache-tuning.html).
- NearForm, [the impact of --max-semi-space-size](https://nearform.com/digital-community/optimising-node-js-applications-the-impact-of-max-semi-space-size-on-garbage-collection-efficiency).
- Rocicorp, [Zero's sync model](https://zero.rocicorp.dev/docs/deployment) and its zero-cache server.
