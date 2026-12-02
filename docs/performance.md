# Performance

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

## Access class versus a closure

1,000 subscribers across 20 teams, 50 per team, each watching their team's issues. The write is a title change on one team.

| system | re-runs | ms / write |
| --- | ---: | ---: |
| `.access(via team)` | 1 | 2.57 |
| closure policy, per actor | 50 | 24.15 |

The 50 are the members of the team that was written. The other 950 do not re-run in either mode, because their `where` cannot see that team. The access class turns those 50 into one execution. The closure cannot, because the server will not guess that two functions agree.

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

`bench/compare/triple.ts` is the shared issue tracker: 20 teams, 25 issues, N subscribers spread one team each, each watching that team's open-issue count through `.access(via team)`. One warmup write, then five measured writes. Time to first result is the herd: every subscriber's watch is ready before any write. Write latency is when that subscriber's watch shows the new count. The transport is an in-process function call. There is no socket and no Postgres. Each size below is its own process, so the heap is not leftover from the previous size.

Joining a stream does not message the other streams. Presence notifies only the members of its room. A second subscriber of a query attaches to the execution that is already running, or to the one already in flight, and is handed the cached result. One status update is encoded once and reused. The 100ms cap counts time inside `db` calls. Time spent waiting behind another query is not counted, so the cold herd is not failed by the cap. The default cap was not raised for these numbers.

| subscribers | TTFR p50 | TTFR p99 | write p50 | write p99 | re-runs / write | CPU ms / write | heap | RSS | samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 57.41 ms | 70.98 ms | 3.57 ms | 7.42 ms | 1 | 7.52 | 11.6 MB | 17.8 MB | 25 / 25 |
| 1,000 | 309.01 ms | 331.91 ms | 29.65 ms | 32.77 ms | 1 | 50.72 | 122.4 MB | 142.7 MB | 250 / 250 |
| 5,000 | 1,580.37 ms | 1,659.65 ms | 178.65 ms | 209.25 ms | 1 | 268.31 | 625.7 MB | 639 MB | 1,250 / 1,250 |
| 10,000 | 2,934.87 ms | 3,098.22 ms | 378.73 ms | 495.73 ms | 1 | 689.83 | 942.9 MB | 1,225.2 MB | 2,500 / 2,500 |

Node v22.23.5, on the machine that produced this file. `yjs` is installed for collaborative text and is not on this path. Every subscriber became ready. Every team-0 sample updated. Re-runs stay 1 because the 50 members of the written team share one execution. The table below is a different machine: one GitHub-hosted runner.

### Same runner

[Run 46977195967](https://github.com/christianalfoni/triple-sdk/actions/runs/46977195967) on `ubuntu-latest`, commit `d104281`, Node v22.23.5. The job succeeded. Systems ran one after another, not at the same time. triple-sdk is an in-process function call: no socket, no Postgres. ElectricSQL and the Zero attempt commit through Postgres. Triplit is its own server process. Heap is the harness after the subscribers are ready. Service is the container's memory at that moment. A blank latency cell was not measured.

| system | subscribers | started | TTFR p50 | TTFR p99 | write p50 | write p99 | heap | service | samples |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| triple-sdk | 100 | yes | 49.63 ms | 56.65 ms | 3.56 ms | 5.22 ms | 16.7 MB (RSS 20.6) | | 25 / 25 |
| triple-sdk | 1,000 | yes | 294.89 ms | 313.72 ms | 30.05 ms | 48.95 ms | 122.7 MB (RSS 142.4) | | 250 / 250 |
| triple-sdk | 5,000 | yes | 1,222.61 ms | 1,298.89 ms | 147.08 ms | 174.53 ms | 619.3 MB (RSS 638.4) | | 1,250 / 1,250 |
| ElectricSQL 1.8.1 | 100 | yes | 238.35 ms | 265.65 ms | 87.06 ms | 94.05 ms | 9.4 MB (RSS 18.4) | 277.4 MB, Postgres 108.3 MB | 25 / 25 |
| ElectricSQL 1.8.1 | 1,000 | no | | | | | | | |
| Zero 1.12.0 | 100 | no | | | | | | | |
| Zero 1.12.0 | 1,000 | no | | | | | | | |
| Convex `latest` | 100 | no | | | | | | | |
| Convex `latest` | 1,000 | no | | | | | | | |
| Triplit 1.0.50 | 100 | yes | 271.52 ms | 309.10 ms | 29.98 ms | 31.69 ms | 15.0 MB (RSS 14.4) | 51.7 MB | 25 / 25 |
| Triplit 1.0.50 | 1,000 | yes | 1,260.41 ms | 1,386.29 ms | 30.95 ms | 42.49 ms | 79.3 MB (RSS 98.1) | 88.4 MB | 250 / 250 |
| Triplit 1.0.50 | 5,000 | yes | 5,888.85 ms | 7,231.63 ms | 58.68 ms | 67.58 ms | 370.7 MB (RSS 378.4) | 254 MB | 1,250 / 1,250 |
| InstantDB | | no | | | | | | | |

Triplit at 5,000 ran because its 1,000-subscriber containers stayed under 800 MB. Electric, Zero, and Convex were not asked for 5,000: their 1,000 row did not succeed.

- **ElectricSQL at 1,000.** The server answered the initial sync with HTTP 503 `concurrent_request_limit_exceeded`: "Concurrent initial request limit exceeded (limit: 300)". No latency was recorded.
- **Zero.** `rocicorp/zero:1.12.0` started, and Postgres held the issues, but one probe subscriber never saw 25 open issues. zero-cache logged `ProtocolError: shut down before initialization completed` while stopping a view-syncer. The 100 and 1,000 rows are that same probe failure. No latency was recorded.
- **Convex.** `ghcr.io/convex/convex-backend:latest` exited on startup: `Couldn't hexdecode key: odd number of digits`. `http://127.0.0.1:3210/version` never answered, so no digest and no latency were recorded. The compose file set `INSTANCE_SECRET` to `bench-compare-instance-secret`, which is not even-length hex.
- **InstantDB.** No container. Docker Hub returned HTTP 404 for `instantlabs/instant` on 2 Dec 2026. A search returned no official image. The [self-hosting guide](https://www.instantdb.com/docs/self-hosting) describes a multi-service deploy.

The workflow is `.github/workflows/bench-compare.yml`. `workflow_dispatch` is refused until that file is on the default branch; this run was the `bench-compare` label on pull request 5. The artifact is `bench-compare` on the run. `pnpm bench:compare` is the same harness locally when Docker is available.

## What this does not show

No network on the in-process tables. No SQLite fsync on the mutation bench (the function bench's server is in-memory). No contended cell. The older `pnpm --filter triple-sdk bench` numbers for the declarative query path and the fan-out of a plain transact are a different harness; don't add them to these tables. The 1,000-subscriber time-to-first-result is the whole herd becoming ready, not one client connecting to a warm server. One client against a warm store is the 0.35–6.98 ms table higher up. The GitHub runner table is a separate measurement, with a process hop for every system other than triple-sdk.
