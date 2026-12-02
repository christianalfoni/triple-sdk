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

## What this does not show

No network. No SQLite fsync on the mutation bench (the function bench's server is in-memory). No 10,000 subscribers. No contended cell. The older `pnpm --filter triple-sdk bench` numbers for the declarative query path and the fan-out of a plain transact are a different harness; don't add them to this table.
