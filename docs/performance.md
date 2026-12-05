# Performance

## How it works

These are the techniques in the code. A number below is from a bench in this file. Where a technique has no published timing, it is described without one.

**Exact read sets.** `db.issues.get` and `db.issues.where` record the index keys they touch: `(entity)` when a row is enumerated, `(entity, attribute)` when one field is read, `(attribute, value)` for an equality scan, and a range on one attribute for a range scan. A write is a lookup in those maps. The subscribers of a query are not scanned to decide who cares. Past 256 keys the noisiest attribute widens to one `(model, attribute)` key, which can wake a run that did not need it and cannot miss one that did. The first table on this page is that lookup: 1,000 subscribers, a function that read `status` only, a title write, 0 re-runs and 0.03 ms. The same write against a query that selected `title` re-ran all 1,000.

**No-op writes.** If the new value of a triple is the value already stored, the commit is not a write. The read-set lookup does not run, and no execution is scheduled. The tests cover this as "old value equals new value does not re-run." There is no separate latency number for it.

**Shared executions.** A watched function is shared by everyone who calls it with the same arguments and gives the same answers to the questions its run asked about the caller: "is team_web one of mine?" for `team.members.user.auth`, "is this row's owner me?" for a direct `$Auth` path, only on rows nothing shared already allows. Everyone with the same answers shares one execution. A write that overlaps that execution re-runs it once, and the new result is delivered to every subscriber. The access-class table is 1,000 subscribers, 20 teams: a membership role re-runs once in 2.57 ms, and the same rule written as a closure re-runs 50 times in 24.15 ms. The 50 are the members of the team that was written. The closure cannot share, because the server will not prove two arbitrary functions equivalent.

**Joining does not broadcast.** A new watch looks up that key. If an execution is already there, or one is in flight, the watcher is attached and sent the cached result. No other connection is notified. Presence is separate: `client.presence(room)` tells the members of that room, and it is not written to the log. On the GitHub runner below, commit `2e024c2`, the in-process herd of 1,000 was ready in 246 ms p50, and 5,000 finished. The earlier join path told every existing subscriber about every new connection, and 5,000 did not finish.

**One encoded frame.** When a shared execution's result or triple diff changes, the server builds the JSON once. Each subscriber is handed that string. The HTTP and WebSocket bindings write it. They do not call `JSON.stringify` again per socket. The compare harness times that against a path that stringifies once per subscriber, and labels the rows `frames once` and `frames each`.

**The registry is built, not parsed.** `query()` and `mutation()` are hashed from their AST when the bundle is built, comments and whitespace ignored. The client sends `{ hash, args }`. The server runs the function stored under that hash. An unknown hash is an error. A schema fingerprint the server does not accept is `schema_mismatch`. The request does not carry source, and the server does not parse a query language to decide what to run.

**The client runs the function too.** `client.watch` executes the same function on the synced triples before the server answers. If every key that run read is already local, the status is `local`, then `confirmed` when the server agrees. A missing key stays `provisional`, and an empty result is not flashed. `client.mutate` applies the same way: the watch moves, the call is still in flight, and the server's transaction replaces the optimistic result. On this page that optimistic paint is 0.56 ms for 100 subscribers on one shared watch, with the server call blocked. The server commit in that bench is 1.48 ms in memory, not an fsync.

**One writer.** A workspace is one SQLite file or one Durable Object. Mutations and commits are serialized there. The server re-runs the mutation inside that transaction. There is no multi-writer merge for an ordinary field. `Schema.collabText()` is the exception, and it is one Yjs document, not a second database.

The tables under this section are the measurements. In-process rows are a function call, not a socket. WebSocket rows are a second process. Container rows include that process, and Electric and Zero also include Postgres. Do not add those columns together.

These numbers are from `pnpm --filter triple-sdk fn:bench` in this tree, in one process. The transport is a function call, not a socket. They are a ceiling on CPU, not a prediction of production latency. The machine was otherwise idle and the runs are single-shot, so treat the milliseconds as order of magnitude.

20 owners, 25 issues each. No policy. Main's live query selects `title` and `status`, so either write re-runs every subscriber. The function only reads `status`.

| subscribers | system | write | re-runs | ms / write |
| --- | --- | ---: | ---: | ---: |
| 100 | main | status | 100 | 4.57 |
| 100 | main | title | 100 | 3.66 |
| 100 | function | status | 1 | 0.53 |
| 100 | function | title, status-only | 0 | 0.05 |
| 1,000 | main | status | 1,000 | 67.34 |
| 1,000 | main | title | 1,000 | 75.43 |
| 1,000 | function | status | 1 | 0.47 |
| 1,000 | function | title, status-only | 0 | 0.03 |

The function number is shared server executions, not client renders. Main's number is client `rematerialize` calls. A title write re-runs every main query that selected `title`. The function did not read `title`, so it does not re-run.

**Query runs take turns.** A run never waits on I/O (SQLite here is synchronous), so runs started together would finish as one block. Runs go one at a time, and before each one the server yields a full event-loop turn if it has been busy for more than 8 ms, so timers and sockets get in between. With 200 clients connecting, stalls over 50 ms went from two to six per run, up to 215 ms, to one in twelve runs.

**Open screens first.** A re-run after a write, for a watch that is already open, goes ahead of a first run for a new watch. Every 8 re-runs in a row let one first run through.

**Writes flush at the end of the turn.** A write is committed when the current turn ends, not after a fixed window. Writes that arrive while a flush is in progress share the next one, so batches grow with load.

**Durable before visible, off the main thread.** SQLite runs at `synchronous=NORMAL`, and the storage fdatasyncs the WAL itself after each batch on a libuv thread; that is the flush `synchronous=FULL` does on each commit. Until it lands no writer is acked, no update is sent, no query run starts and no new subscriber is greeted. Checkpoints run on a worker thread. A slow disk delays the write but no longer stops the server.

**Slow clients are bounded.** Past 256 KB queued on a socket, its live-query updates are held, newest per query, as whole results, and sent when it drains. Past 8 MB the connection is closed, and the client reconnects with backoff and catches up from its cursor.

What is not built yet, and why it might be, is in [Future optimizations](future-optimizations.md).

## Access class versus a closure

1,000 subscribers across 20 teams, 50 per team, each watching their team's issues. The write is a title change on one team.

| system | re-runs | ms / write |
| --- | ---: | ---: |
| membership role `team.members.user.auth` | 1 | 2.57 |
| closure policy, per caller (since removed) | 50 | 24.15 |

The 50 are the members of the team that was written. The other 950 do not re-run in either mode, because their `where` cannot see that team. Sharing by answers turns those 50 into one execution. The closure could not, because the server will not guess that two functions agree. Closure policies have since been replaced by a function `where`, which is given the row and not the caller, so it shares: `pnpm fn:bench` on this machine in December 2026 gave 1 re-run in 1.18 ms for the role and 1 re-run in 1.17 ms for a function `where`.

## Time to first result

One owner, the open-count function, 25 issues. The cold client has an empty store. The warm client already holds the read set.

| | ms |
| --- | ---: |
| cold, waiting on the server | 6.98 |
| warm, local | 0.35 |
| warm, then confirmed | 0.93 |

Wire for that watch: 3,253 bytes for the first payload, 1,300 bytes for one status update. Retained per client: 50 triples, 2,031 bytes of JSON. That is the read set (owner link and status for each of 25 issues), not the whole database.

## Mutations

100 subscribers on one shared open-count watch. One `mutation` sets `status` to `done`.

| | ms |
| --- | ---: |
| optimistic, until the local watch updates | 0.56 |
| server commit | 1.48 |
| server commit, then the function fan-out | 1.84 |

The optimistic number is the local function plus the watch re-run, with the server call still blocked. The commit is the authoritative re-run and the log append. The fan-out waits until the shared query execution has finished. One status change of a shared watch is one re-run, delivered to the subscribers of that execution.

## Head-to-head workload

`bench/compare/triple.ts` is the shared issue tracker: 20 teams, 25 issues, N subscribers spread one team each, each watching that team's open-issue count through a membership query grant. One warmup write, then five measured writes. Time to first result is the herd: every subscriber's watch is ready before any write. Write latency is when that subscriber's watch shows the new count. The transport is an in-process function call. There is no socket and no Postgres. Each size below is its own process, so the heap is not leftover from the previous size.

Joining a stream does not message the other streams. Presence notifies only the members of its room. A second subscriber of a query attaches to the execution that is already running, or to the one already in flight, and is handed the cached result. One status update is encoded once and reused. The commit ack returns before that push. Commits that land in the same turn share one frame per subscriber, at the latest version, still filtered to what that actor may read. The 100ms cap counts time inside `db` calls. Time spent waiting behind another query is not counted, so the cold herd is not failed by the cap. The default cap was not raised for these numbers. Write latency below is when the watched count changes, which is the shared execution and its subscribers, not the later push of the raw delta to every connection.

| subscribers | TTFR p50 | TTFR p99 | write p50 | write p99 | re-runs / write | CPU ms / write | heap | RSS | samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 58.83 ms | 61.80 ms | 2.21 ms | 2.73 ms | 1 | 3.11 | 15.0 MB | 21.0 MB | 25 / 25 |
| 1,000 | 276.16 ms | 292.82 ms | 4.66 ms | 6.52 ms | 1 | 8.98 | 125.1 MB | 121.1 MB | 250 / 250 |
| 5,000 | 1,164.59 ms | 1,248.03 ms | 4.20 ms | 6.20 ms | 1 | 23.82 | 458.2 MB | 481.5 MB | 1,250 / 1,250 |
| 10,000 | 2,120.47 ms | 2,238.77 ms | 10.27 ms | 56.65 ms | 1 | 144.98 | 605.2 MB | 609.0 MB | 2,500 / 2,500 |

Node v22.23.5. An earlier run of this same herd: every subscriber became ready, and every team-0 sample updated. Re-runs stay 1 because the 50 members of the written team share one execution. The ready times in the section below, measured on this machine after the class check was fixed, follow the same slope and sit a little under these. The GitHub table further down is a different machine: one hosted runner. `yjs` is installed for collaborative text and is not on this path.

### Painting the first result

A watch's first server response is painted onto the client when no pending mutation overlaps that read set. The triples are still stored, so a later local run and an offline open see them. A pending mutation that overlaps the read set still re-runs the query locally, and the optimistic value stays.

Same herd, measured again on this machine (Node v22.23.5), one process per size. Wall is the time from the start of the subscribe loop until every `ready` promise has settled. Executions count entries into the query function, on the server and on the client. Confirmed is watches at `confirmed` whose value is 25. Before, the client re-ran the query on the synced triples. After, it paints the server result.

| subscribers | wall before | wall after | p50 before | p50 after | p99 before | p99 after | executions before | executions after | confirmed before | confirmed after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 186.35 ms | 171.03 ms | 180.53 ms | 164.85 ms | 184.00 ms | 168.48 ms | 120 | 20 | 100 | 100 |
| 1,000 | 4,195.92 ms | 4,299.05 ms | 4,166.77 ms | 4,272.06 ms | 4,191.34 ms | 4,293.50 ms | 1,020 | 20 | 1,000 | 1,000 |
| 5,000 | 98,976.94 ms | 95,410.86 ms | 98,859.81 ms | 95,292.86 ms | 98,963.78 ms | 95,395.02 ms | 5,020 | 20 | 5,000 | 5,000 |
| 10,000 | 421,102.21 ms | 410,951.94 ms | 420,903.04 ms | 410,734.42 ms | 421,081.17 ms | 410,930.94 ms | 20 | 20 | 0 | 0 |

At 100, 1,000, and 5,000 every watch confirmed with the right count. The query runs 20 times, once per team. Painting removed the per-subscriber re-run (120 executions down to 20 at 100 subscribers) and about 3.6 seconds at 5,000, out of about 99 seconds. The wall above still climbs with the square of the herd. That cost is the next section. At 10,000 in this table the server query read 20,001 triples, past the limit of 20,000, so confirmed stays 0.

### The herd was walking the seed once per subscriber

A CPU profile of 1,000 subscribers (about 4.6 s) put roughly 3 s in `#moveClasses`. The seed commit's follow-up yields once, and by then every subscriber has registered a grant. For each of those actors, `overlapsReadSet` grouped the entire seed delta again. That is one walk of every seeded triple per connected actor. The same profile's client apply path was a few tens of milliseconds.

The membership role did the other half. `team.members.user.auth` answered "is this caller a member?" by reading every member of the team, once per issue. The read set gained one key per teammate (40 keys at 200 subscribers, 80 at 1,000). At 10,000 subscribers each team has 500 members and 25 issues, and 25 × 500 member reads crosses the 20,000 cap. The cap is a real guard. Hitting it here was the check, amplified by a bench that makes every subscriber a member. A 500-person team is a fair herd, so the bench stays. The check now walks the path backwards from `$Auth` through the indexes: the users with that auth, the members whose user is one of those, then each member's team. The issue holds the role when its team is in that set. A longer path and a second many-hop are the same walk, and the set is reused for every row of the query. A 500-member watch returns the open count, and the covered-key list stays at 31.

After that, a profile of 2,000 subscribers shows `#moveClasses` at about 6 ms and the ready path in client triple apply and subscribe. Covered keys stay 31 at every size. Executions stay 20. The seed, which sits outside the ready clock, was still the large bucket: each `tx.edit` field write scanned every triple already staged in that transaction. At 10,000 subscribers that scan was 17.8 s. Staged adds are now indexed by subject and predicate, and the same seed is 173 ms. That is the harness building one transaction, and it is what any bulk `commit` paid.

Wall below is the subscribe loop plus the wait until every `ready` settles. It does not include seeding. Seed, the loop, and the wait after the loop are split out so the harness is visible. Confirmed is watches at `confirmed` whose value is 25. Before is the paint-only herd above. After is this fix.

| subscribers | wall before | wall after | p50 before | p50 after | p99 before | p99 after | executions | confirmed before | confirmed after | seed | loop | wait |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 171.03 ms | 49.01 ms | 164.85 ms | 41.05 ms | 168.48 ms | 46.50 ms | 20 | 100 | 100 | 7.9 ms | 9.5 ms | 39.5 ms |
| 1,000 | 4,299.05 ms | 189.75 ms | 4,272.06 ms | 162.14 ms | 4,293.50 ms | 185.50 ms | 20 | 1,000 | 1,000 | 27.6 ms | 52.0 ms | 137.7 ms |
| 5,000 | 95,410.86 ms | 823.68 ms | 95,292.86 ms | 701.51 ms | 95,395.02 ms | 811.29 ms | 20 | 5,000 | 5,000 | 90.5 ms | 199.9 ms | 623.8 ms |
| 10,000 | 410,951.94 ms | 1,402.62 ms | 410,734.42 ms | 1,191.78 ms | 410,930.94 ms | 1,382.03 ms | 20 | 0 | 10,000 | 173.3 ms | 347.5 ms | 1,055.1 ms |

From 5,000 to 10,000 the wall goes from 824 ms to 1,403 ms. At 10,000 the subscribe loop is 348 ms of that 1,403 ms, and seeding is 173 ms that the ready clock does not include. They are the same metric as the 2.1 s table above, on this machine, with the per-subscriber walk gone. That earlier table tracks this one within about 1.7× at every size.

### What the server spends

The number on the slide is server-side. Stubs call `functions.watch` and keep the frame. The clock starts at the first subscribe, after the seed commit has finished its follow-up, and stops when the last frame has been handed back. µs each is that span divided by the subscribers. Median of three runs, one process per size, Node v22.23.5.

| subscribers | server | accept | after the last subscribe | µs each |
| --- | ---: | ---: | ---: | ---: |
| 100 | 20.8 ms | 5.5 ms | 15.2 ms | 208 |
| 1,000 | 36.8 ms | 20.0 ms | 16.8 ms | 36.8 |
| 5,000 | 87.6 ms | 70.0 ms | 16.6 ms | 17.5 |
| 10,000 | 144.4 ms | 118.4 ms | 26.0 ms | 14.4 |

Accept is the synchronous part of each subscribe: parse the request, resolve the sharing key, register the grant. After the last subscribe is in, the remaining time is the 20 query executions and handing each stub its frame. That tail stays near 16 ms through 5,000 subscribers and is 26 ms at 10,000. From 5,000 to 10,000 the span grows by 56.8 ms, about 12 µs for each subscriber added. At 100 the average is 208 µs because those 20 queries sit inside a span shared by only 100 callers.

The query runs once per team. At 10,000, all 9,980 followers received their team's frame object. A CPU profile of that run samples about 96 ms inside `watch` (the clean wall above is 144 ms; the rest is garbage collection and delivering the promises). Of the sampled 96 ms, parsing and the sharing key are 71 ms. The reverse membership walk is 21 ms of that, reading each caller's auth row is 7 ms, and indexing the grant is 10 ms. Canonicalizing the args is 8 ms. Joining the in-flight execution is 9 ms. The 20 query bodies are 2 ms. Returning the cached frame is 1 ms.

Two pieces of per-subscriber work were doing the same thing repeatedly. A follower rebuilt the covered-key list and rehashed the result, then threw that away because the snapshot was already current. The reply now returns that snapshot immediately. The args were also canonicalized again inside `#ensure` after `#parse` had just done it. The key is computed once and passed through. `connect()` was arming an outbox-drain timer even when the outbox was empty, one timer per client; an empty outbox no longer arms it. The slide shows this server span.

### Same runner, one-write herd

This table is the earlier herd: one warmup write, then five writes, clients in one process, loopback, 25 issues per team. It is not the sustained comparison. The harness that measured it (`bench/compare/run.ts`) has since been removed; it is in the history at commit `d322f7c`. [Run 47054344072](https://github.com/christianalfoni/triple-sdk/actions/runs/47054344072) on `ubuntu-latest`, commit `2e024c2`, Node v22.23.5. The job succeeded. Systems ran one after another. The in-process row is a function call. The websocket row is a second Node process on `127.0.0.1`, and the write is a `transact` frame from a member of the team. Convex, Electric, Triplit, Zero, and Instant are containers. Electric and the Zero attempt also commit through Postgres. Heap is the client process after subscribe. Service is the server container, or the WebSocket server process RSS. A blank latency cell was not measured. Every measured row had all of its samples update. Electric, Zero, and Instant are no longer in the harness.

| system | subscribers | started | TTFR p50 | TTFR p99 | write p50 | write p99 | heap | service | samples |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| triple-sdk, in-process | 100 | yes | 38.68 ms | 45.70 ms | 2.81 ms | 4.09 ms | 19.0 MB (RSS 20.7) | | 25 / 25 |
| triple-sdk, in-process | 1,000 | yes | 246.30 ms | 262.84 ms | 26.25 ms | 38.27 ms | 130.5 MB (RSS 139.4) | | 250 / 250 |
| triple-sdk, in-process | 5,000 | yes | 1,141.01 ms | 1,205.66 ms | 128.44 ms | 149.02 ms | 621.9 MB (RSS 638.4) | | 1,250 / 1,250 |
| triple-sdk, WebSocket | 100 | yes | 79.55 ms | 101.99 ms | 3.88 ms | 8.46 ms | 17.6 MB (RSS 38.4) | server RSS 147.8 MB | 25 / 25 |
| triple-sdk, WebSocket | 1,000 | yes | 408.08 ms | 514.44 ms | 34.90 ms | 42.22 ms | 114.1 MB (RSS 140.3) | server RSS 154.1 MB | 250 / 250 |
| triple-sdk, WebSocket | 5,000 | yes | 1,560.52 ms | 2,082.90 ms | 83.32 ms | 154.63 ms | 502.2 MB (RSS 552.7) | server RSS 187.8 MB | 1,250 / 1,250 |
| Convex `latest` | 100 | yes | 130.40 ms | 139.44 ms | 8.48 ms | 8.93 ms | 0.6 MB (RSS 9.3) | 150.8 MB | 25 / 25 |
| Convex `latest` | 1,000 | yes | 579.18 ms | 646.53 ms | 11.06 ms | 13.15 ms | 40.8 MB (RSS 56.3) | 617.1 MB | 250 / 250 |
| Convex `latest` | 5,000 | yes | 2,305.83 ms | 2,592.99 ms | 721.39 ms | 1,485.32 ms | 169.3 MB (RSS 249.6) | 2,676.7 MB | 1,250 / 1,250 |
| ElectricSQL 1.8.1 | 100 | yes | 200.18 ms | 215.29 ms | 78.65 ms | 83.56 ms | 10.7 MB (RSS 16.8) | 291.8 MB, Postgres 108.2 MB | 25 / 25 |
| ElectricSQL 1.8.1 | 1,000 | yes | 592.35 ms | 916.21 ms | 83.62 ms | 91.47 ms | 40.0 MB (RSS 72.4) | 454.7 MB, Postgres 108.5 MB | 250 / 250 |
| ElectricSQL 1.8.1 | 5,000 | no | | | | | | | |
| Triplit 1.0.50 | 100 | yes | 225.94 ms | 265.70 ms | 28.47 ms | 32.34 ms | 5.3 MB (RSS 4.8) | 52.1 MB | 25 / 25 |
| Triplit 1.0.50 | 1,000 | yes | 1,253.32 ms | 1,561.60 ms | 29.25 ms | 37.61 ms | 118.3 MB (RSS 113.0) | 92.2 MB | 250 / 250 |
| Triplit 1.0.50 | 5,000 | yes | 5,649.88 ms | 6,838.53 ms | 58.93 ms | 67.57 ms | 75.5 MB (RSS 468.3) | 262.5 MB | 1,250 / 1,250 |
| Zero 1.12.0 | 100 | no | | | | | | | |
| Zero 1.12.0 | 1,000 | no | | | | | | | |
| InstantDB | 100 | no | | | | | | | |
| InstantDB | 1,000 | no | | | | | | | |

Encode-once against per-subscriber `JSON.stringify`, same in-process herd, same runner. Both paths still `JSON.parse` once per subscriber, so this is the server encode, not the whole fan-out. Encode-once was not faster here.

| subscribers | each, write p50 | each, write p99 | once, write p50 | once, write p99 | each CPU | once CPU |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 28.87 ms | 39.35 ms | 25.72 ms | 41.13 ms | 52.61 ms | 49.07 ms |
| 5,000 | 131.97 ms | 151.32 ms | 132.43 ms | 150.77 ms | 194.94 ms | 195.23 ms |
| 10,000 | 259.36 ms | 288.60 ms | 309.91 ms | 329.29 ms | 373.96 ms | 457.16 ms |

- **Convex.** The backend started after `INSTANCE_SECRET` was set to 64 hex digits. The artifact names `ghcr.io/convex/convex-backend:latest` and does not record a digest. `APPLICATION_MAX_CONCURRENT_QUERIES` was 2048. The image default is 16. At 1,000 subscribers its write p50 was 11.06 ms, faster than the WebSocket row. At 5,000 the service was 2,676.7 MB and the write p99 was 1,485.32 ms.
- **ElectricSQL.** `ELECTRIC_MAX_CONCURRENT_REQUESTS` was `{"initial":8000,"existing":20000}`. The image default initial cap is 300. 100 and 1,000 completed. 5,000 failed with `fetch failed` and no latency. Postgres stayed near 108 MB.
- **Zero.** `rocicorp/zero:1.12.0` started. The query host reported no error, and one probe subscriber stayed at count 0 with connection state `error`. zero-cache logged `ProtocolError: shut down before initialization completed`. No latency at 100 or 1,000.
- **InstantDB.** The official compose was requested (`ghcr.io/instantdb/server`, `ghcr.io/instantdb/postgresql`, MinIO). The pull stopped on `minio/minio:latest`: `pull access denied for minio/minio, repository does not exist or may require docker login`. The server image was interrupted with it. No container finished starting, and no latency was measured. [Self-hosting](https://www.instantdb.com/docs/self-hosting) is documented upstream.

The workflow is `.github/workflows/bench-compare.yml`. `workflow_dispatch` is refused until that file is on the default branch. This run was the `bench-compare` label on pull request 5. The artifact is `bench-compare` on the run. `pnpm bench:compare` is the same harness locally when Docker is available. An earlier runner table, from [run 46977195967](https://github.com/christianalfoni/triple-sdk/actions/runs/46977195967), is superseded by this one.

### Sustained load

[Run 47392000601](https://github.com/christianalfoni/triple-sdk/actions/runs/47392000601) on `ubuntu-latest`, commit `1200adb`: updates sent only to the connections that watch them, row patches, closed connections releasing their watches, and the WAL checkpoint moved off the main thread. The run before this work, [47373228804](https://github.com/christianalfoni/triple-sdk/actions/runs/47373228804) at `8909fa3`, had membership at 26.24 ms typical and 41.18 ms for the slowest 1%, and the sign-in setup at 115.30 ms with delay. 20 teams × 500 issues. 200 subscribers in 4 processes, one connection each. Each subscriber watches an open count, a filtered open list, or one issue. Four writers, one write every 500 ms, for 12 s after 4 s of warmup. Three runs. The median below is the middle of the three runs' own percentiles. Spread is the lowest and highest of those three. The delayed profile is a new database for each system, then the same proxy.

Two triple-sdk grants ran in this same job. **Membership** is the headline: an issue is visible when its team is in the teams of `members` rows whose user is the caller, one check for a `find({ team })`. **Claim** is the team from the sign-in, the same rule as Triplit's token: the role `["$auth.teamId", "=", "team"]`, with no membership read.

Convex verifies an RS256 JWT when the connection authenticates. `ctx.auth.getUserIdentity()` reads that identity. The queries and `setStatus` look up `(user, team)` on `members.by_user_team`. Triplit's user token carries `sub` and `team`, and the issues rule is `team = $session.team`. Triplit's seed still uses a service token. The clients do not.

| system | profile | runs | median p50 | p50 spread | median p95 | median p99 | median samples | server CPU | server RSS |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- | ---: |
| triple-sdk, membership | loopback | 3 | 26.41 ms | 24.05–27.16 | 39.51 ms | 44.17 ms | 662 | 2092.23 ms | 349.66 MB |
| triple-sdk, membership | netem | 3 | 56.82 ms | 54.65–65.06 | 129.26 ms | 154.15 ms | 656 | 2318.41 ms | 331.9 MB |
| triple-sdk, claim | loopback | 3 | 26.36 ms | 25.49–27.45 | 36.78 ms | 39.25 ms | 656 | 1989.54 ms | 345.54 MB |
| triple-sdk, claim | netem | 3 | 57.09 ms | 54.04–63.65 | 131.06 ms | 150.71 ms | 662 | 2277.54 ms | 341.03 MB |
| Convex, pinned digest | loopback | 3 | 142.19 ms | 137.18–166.09 | 194.2 ms | 217.41 ms | 662 | 144.92% peak | 1402.88 MB |
| Convex, pinned digest | netem | 3 | 171.88 ms | 163.58–179.17 | 231.76 ms | 246.76 ms | 662 | 145.79% peak | 1299.46 MB |
| Triplit 1.0.50, pinned digest | loopback | 3 | 93.48 ms | 91.31–95.31 | 105.76 ms | 112.43 ms | 680 | 90.63% peak | 185.1 MB |
| Triplit 1.0.50, pinned digest | netem | 3 | 108.14 ms | 108.06–110.24 | 130.46 ms | 140.28 ms | 674 | 100.65% peak | 174.1 MB |

Convex's digest is `sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4`. Triplit's is `sha256:31c94fbfb274e2155595f6ede77adfc1506779f5716518f29a585c08154dd992`. Every steady run confirmed all its writes with 0 rejections, so all four kept the 500 ms schedule. The proxy should add about 30 ms to any system. It added 29.69 ms to Convex, 14.66 ms to Triplit, 30.41 ms to membership, and 30.73 ms to claim. Claim's extra 89 ms in the run before was per-user delivery. In the sign-in setup a team's 10 subscribers connect as one sign-in, `$Auth_team_N`, and every update for that sign-in went to all 10 connections, including whole lists that most of them did not watch. Memory is now a peak for every system. Ours is the server's own RSS sampled every 500 ms (the sampler used to read the pnpm wrapper process, so earlier triple-sdk figures were the end-of-run reading); Convex and Triplit are their containers' peaks, which also count the OS page cache. With 200 watches our live data after a garbage collection is about 45 MB; the rest of the peak is garbage not yet collected. The checkpoint worker adds about 10 to 15 MB: the first run of each setup, on a fresh process, peaked at 314 MB here, against 299 to 305 MB in the three runs before it. The three runs share one server process, so later runs' peaks include earlier runs' garbage.

Confirm time is how long the writer's call waited for the server ack. Visible time is when another subscriber saw the write. On membership loopback the middle run's confirm p50 was 22.08 ms, against a visible p50 of 26.41 ms. Triplit's writer call returned in 0.18–0.21 ms. That is a local return, not a server ack.

triple-sdk's CPU column is `process.cpuUsage` over that run. Convex and Triplit are peak `docker stats` percent. Convex's loopback RSS is 1,403 MB because each signed-in subscriber runs their own copy of the team query.

#### Open-loop probe

One loopback probe, 4 writers issuing a write every 50 ms for 8 s after 2 s of warmup, without waiting for the previous call. About 800 writes. triple-sdk uses `client.mutate`, which applies locally and confirms when the server acks. Convex fires `mutation` the same way. Triplit's `transact` returns locally. Rejections were 0 on every row.

| system | issued | confirmed | confirm p50 | confirm p99 | visible p50 | visible p99 | samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| triple-sdk, membership | 807 | 807 | 13.28 ms | 15.41 ms | 20.44 ms | 29.63 ms | 4,400 |
| triple-sdk, claim | 806 | 806 | 13.33 ms | 17.63 ms | 23.34 ms | 36.94 ms | 4,374 |
| Convex | 807 | 597 | 12,256.78 ms | 19,415.6 ms | 12,345.91 ms | 19,469.55 ms | 2,912 |
| Triplit | 806 | 806 | 0.12 ms | 0.2 ms | 168.78 ms | 235.42 ms | 4,384 |

Membership queue wait p50 was 10.12 ms and p99 10.95 ms, so confirms stayed in the 10 ms flush window. Visible p99 is 29.63 ms, under Triplit's 235.42 ms. Convex issued 807 and confirmed 597 before the drain ended; its visible p50 was 12.3 s, the same shape as the earlier runs.

On the membership probe the server recorded 403 flushes, batch p50 of 2 (max 3), WAL commit p50 0.27 ms and p99 2.7 ms, prepare p50 0.77 ms, 1,778 query re-runs at p50 1.42 ms and p99 3.89 ms (5 queries in a typical walk), and socket send p50 1.02 ms to 200 subscribers. Before the re-run work the same probe had re-runs at p50 5.58 ms and p99 15.24 ms. The claim probe was the same shape: re-runs p50 1.41 ms, visible p99 36.94 ms.

#### Server pauses

The bench records, for each run, the server's longest garbage-collection pause, the longest event-loop stall (how late a 10 ms timer fired), and when each stall over 50 ms happened: while the clients connected, in the warmup, in the measured window, or after it.

Two runs before this one ([47389106523](https://github.com/christianalfoni/triple-sdk/actions/runs/47389106523), `c3da211`), the event loop stalled for 94 to 291 ms, 0 to 6 times inside each measured window, and the slowest 1% was 128 to 345 ms. Garbage collection never paused longer than 37 ms. The longest SQLite COMMIT matched the longest stall (103 against 121 ms, and 366 against 376 ms in the probes), while every other write phase stayed under 10 ms. SQLite's default checkpoints inside the commit that takes the WAL past 1,000 pages, on the main thread, and fsyncs the database file there.

A worker thread now runs that checkpoint. In this run no measured window had a stall over 50 ms, the longest commit was 2.97 ms, and the longest checkpoint, on the worker, 30.23 ms. Each setup still stalls 2 to 6 times, up to 215 ms, while its 200 clients connect and register their 600 watches. That is before the measured window, so it is not in these numbers, and it is open.

Durability: triple-sdk uses SQLite with WAL, and acks or shows a write only after its WAL is fsynced. SQLite runs at `synchronous=NORMAL` and the server fdatasyncs the WAL itself after each batch, off the main thread; that is the flush `synchronous=FULL` does on each commit. Triplit's server adapter sets WAL and `synchronous=NORMAL`, which fsyncs at checkpoint; a power loss can roll back recent commits. Convex's `SqlitePersistence::new` sets neither pragma, so the connection keeps SQLite's default rollback journal and `synchronous=FULL`, which fsyncs the journal on commit. This harness does not change their pragmas. The query cap was the library default, 100 ms. Convex's query cap was 2048 (image default 16) and its mutation cap was 128. The delayed profile is a proxy, about 15 ms ± 5 ms each way. The CPU instruments still differ, and Triplit's seed still uses a service token.

## Two equalities in one find (December 2026)

`db.issues.where({ team, status: "open" })`, one watch per team, one machine. A write is a status or title change on one of team 7's open issues.

| | Before | After |
| --- | --- | --- |
| 20 teams × 500, re-runs per status write | 20 (73.44 ms) | 1 (2.14 ms) |
| 20 teams × 500, re-runs per title write | 20 (28.47 ms) | 1 (1.41 ms) |
| 100 teams × 1,000, re-runs per status write | 100 (779.44 ms) | 1 (1.45 ms) |
| 100 teams × 1,000, re-runs per title write | 100 (104.56 ms) | 1 (0.76 ms) |
| 100 teams × 1,000, one run, SQLite | 27,250 reads, `read_limit` at default limits | 2,250 reads, 2.58 ms |

Other shapes, 100 teams × 1,000, one machine, today against before:

| Query | Before | After |
| --- | --- | --- |
| `where({ team, updatedAt: { gte } })`, SQLite | 11,500 reads, 7.0 ms | 2,500 reads, 1.62 ms |
| `where({ team, status: Query.not("done") })`, SQLite | 6,000 reads, 6.72 ms | 4,000 reads, 2.99 ms |
| `where({ team: { name }, status: "open" })`, SQLite | 27,251 reads, 16.23 ms | 2,251 reads, 2.41 ms |
| Top 10 of a team by `updatedAt`, SQLite | sorted in JS: 5.18 ms, 3,000 triples sent | `orderBy` + `limit`: 1.68 ms, 20 triples sent |

The one shape still slow is two common values with no rare side: `where({ status: "open", priority: "p0" })` across every team reads 55,000 triples and hits `read_limit`. Only a maintained composite index would help it, at a cost on every write.

Before, each equality was its own read-set key, so `(issue/status, "open")` matched an open-issue write on any team, and the find fetched both id sets (1,000 for the team, 25,000 open) to intersect them. Now the equality with fewer rows drives, the others are checked on its rows and scoped to it in the read set. A fuzz test of 3,000 random writes against 9 executions found 0 writes that changed a result without waking its run. SQLite also no longer keeps an index on the value alone (`idx_o`): no read used it, and dropping it made a 500,000-triple file 70.3 → 46.7 MB and its bulk insert 2,885 → 1,730 ms.

## Access control on every path, and what it cost (December 2026)

The roles used to be checked only by function queries and mutations. Raw transacts, declarative queries, the delta stream, catch-up and collaborative-text broadcasts went to every connection unfiltered. They are now all filtered by the same rules (`src/demo/security.ts`). The rows below are from this machine, in one process, median of several runs. They are not comparable with the GitHub runner tables above.

| Case | Before | After | Change |
| --- | ---: | ---: | --- |
| Title write, 1,000 stream subscribers, membership role | 0.27 ms, sent to all 1,000 | 0.78 ms, sent to the 50 members | Correct now. Filtering each subscriber separately took 11.2 ms; finding the changed row's role holders once, 4.9 ms; one filtered delta per access signature (here two: the 50 members, everyone else), 0.78 ms |
| Commit of 20,000 triples with one watch | 2,102 ms | 56 ms | Affected runs found in one pass per written entity |
| Title write, 1,000 subscribers, closure policy per caller | 4.3 ms | 5.4 ms | A reused row is checked again on every re-run, so a row turned into a draft leaves the result |
| Title write, 1,000 subscribers, access class | 1.3 ms | 1.3–1.5 ms | Within run-to-run noise |
| Find of 50 rows × 10 fields selecting 1 field | 250 triples read | under 200 | Only the selected and matched fields are prefetched |
| Re-run holding 4,000 triples | 5.9 ms | 5.9 ms | No time change; each execution no longer keeps a string of all its keys |

Work that is no longer done at all (`src/demo/efficiency.ts`):

- A write that only an `update` rule reads (handing an issue to another owner) re-ran a title list. It does not: a read check resolves only the roles its read lists name.
- An auth field no role reads (`email`) split two teammates into two executions. The sharing key now holds only the `$auth.<field>` flags roles use.
- A run widened past `maxKeys` never painted locally again. The server now also sends the keys as read (up to 2,048), and the client records those as what it holds.

## What this does not show

No network on the in-process tables. No SQLite fsync on the mutation bench (the function bench's server is in-memory). No contended cell. The older `pnpm --filter triple-sdk bench` numbers for the declarative query path and the fan-out of a plain transact are a different harness; don't add them to these tables. The 1,000-subscriber time-to-first-result is the whole herd becoming ready, not one client connecting to a warm server. One client against a warm store is the 0.35–6.98 ms table higher up. The GitHub runner table is a separate measurement. Its in-process rows have no socket. Its WebSocket row and every container do.
