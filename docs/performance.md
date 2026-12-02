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

`bench/compare/triple.ts` is the shared issue tracker: 20 teams, 25 issues, N subscribers spread one team each, each watching that team's open-issue count through `.access(via team)`. One warmup write, then five measured writes. Time to first result is the herd: every subscriber connects before any write. Write latency is when that subscriber's watch shows the new count. The transport is an in-process function call. There is no socket and no Postgres.

The default query time cap is 100ms of wall clock. A herd of cold queries on one thread exceeds it, so most watches at 1,000 subscribers failed the cap and never got a count. The numbers below raise `maxMs` to 60s so they measure fan-out rather than the cap. With the default cap, that herd does not succeed.

| subscribers | TTFR p50 | TTFR p99 | write p50 | write p99 | re-runs / write | CPU ms / write | heap after subscribe | samples |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 82.93 ms | 85.22 ms | 2.96 ms | 5.22 ms | 1 | 5.47 | 20.9 MB | 25 / 25 |
| 1,000 | 2,593.78 ms | 2,777.29 ms | 22.45 ms | 42.60 ms | 1 | 49.75 | 210.8 MB | 250 / 250 |

Node v22.23.5. `yjs` is installed for collaborative text and is not on this path. RSS after 1,000 subscribers was 213.5 MB. Re-runs stay 1 because the 50 members of the written team share one execution.

5,000 subscribers did not finish. After ten minutes the process was still opening connections, at about 1.8 GB RSS and a full core. Each new subscriber tells every existing subscriber that they joined, which is O(N²) messages before any write is measured. At 1,000 that cost is inside the 2.6 s time-to-first-result. At 5,000 it had not produced a row, so there is no 5,000 number.

### Systems that were not run

No estimated numbers.

- **Convex self-hosted.** The open-source backend is a Docker image (`ghcr.io/get-convex/convex-backend`). This machine has no Docker daemon and no `docker` binary. Standing that up, plus the dashboard and a deployment, was not something this run completed. Convex's own docs describe self-hosting at https://docs.convex.dev/self-hosting.
- **Zero.** Needs Postgres plus `zero-cache` (a view-syncer and a replication manager). Postgres is not installed. Their self-host guide is https://zero.rocicorp.dev/docs/self-host. A Zero number would include a Postgres commit and logical replication, which this in-process table does not.
- **InstantDB.** Self-hosting is documented (https://www.instantdb.com/docs/self-hosting) and is a multi-service deploy. It was not brought up here.
- **ElectricSQL.** The sync service sits in front of Postgres. Neither is installed.
- **Triplit.** Publishes a Docker image (`aspencloud/triplit-server`) and an npm client. No server was started, so there is no Triplit row.

A fair run of any of those would add at least one process boundary and, for Zero and Electric, a Postgres commit. Comparing their latency to the table above without that setup would be fiction. The workload file is `bench/compare/triple.ts` so the same shape can be pointed at them later.

## What this does not show

No network. No SQLite fsync on the mutation bench (the function bench's server is in-memory). No contended cell. The older `pnpm --filter triple-sdk bench` numbers for the declarative query path and the fan-out of a plain transact are a different harness; don't add them to this table. The 1,000-subscriber time-to-first-result is the whole herd becoming ready, not one client connecting to a warm server. One client against a warm store is the 0.35–6.98 ms table higher up.
