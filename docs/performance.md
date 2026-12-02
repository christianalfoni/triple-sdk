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

Node v22.23.5. `yjs` is installed for collaborative text and is not on this path. Every subscriber became ready. Every team-0 sample updated. Re-runs stay 1 because the 50 members of the written team share one execution.

### Same runner, other systems

`pnpm bench:compare` runs the table above and, when Docker is available, the same workload against Convex self-hosted, Zero 1.12 (`zero-cache` plus Postgres), Electric 1.8.1, and Triplit 1.0.50. The workflow is `.github/workflows/bench-compare.yml` (`workflow_dispatch`, and a pull request labeled `bench-compare`). It uploads `bench/compare/results/` and writes the summary to the job log. Those rows include a process hop, and Zero and Electric also include a Postgres commit. They are not comparable to the in-process table as if the hops were not there.

The comparison table from that run is filled in below once the run has finished. No number is estimated. InstantDB is not in the compose file: Docker Hub returned 404 for `instantlabs/instant` on 2 Dec 2026, and the self-hosting guide describes a multi-service deploy rather than one image.

## What this does not show

No network. No SQLite fsync on the mutation bench (the function bench's server is in-memory). No contended cell. The older `pnpm --filter triple-sdk bench` numbers for the declarative query path and the fan-out of a plain transact are a different harness; don't add them to this table. The 1,000-subscriber time-to-first-result is the whole herd becoming ready, not one client connecting to a warm server. One client against a warm store is the 0.35–6.98 ms table higher up.
