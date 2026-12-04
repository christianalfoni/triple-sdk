# Sustained-load comparison

One issue tracker under steady writes, run against triple-sdk, Convex (self-hosted) and Triplit. Every number is measured. A system that does not start is an error row. Nothing is estimated.

```
pnpm bench:compare
```

That runs `load/drive.ts`. Convex and Triplit start from `docker-compose.yml` when `docker info` succeeds. Without Docker, only triple-sdk runs.

## The workload

- 20 teams × 500 issues (10,000 issues), and 200 users, each a member of one team.
- 200 subscribers in 4 Node worker processes. Each watches one of three shapes for its team: the open count, the issue list, or one issue.
- 4 writers (the users of teams 0 to 3) each write once every 500 ms, for 12 s after a 4 s warmup. Only the 12 s window is measured.
- Latency is from a write to each subscriber seeing it. The confirm columns are a write's own round trip.
- 3 runs per system and profile. The table shows the median of the runs.

## Profiles

- **loopback**: clients and server on one machine.
- **netem**: through a proxy that adds about 15 ms ± 5 ms each way (about 30 ms extra round trip), using `tc netem` in the `delay` container.
- **loopback-fast**: one open-loop probe, a write every 50 ms for 8 s after 2 s of warmup (about 80 writes/s), without waiting for the previous confirm. Not a saturation curve.

## Systems

- **triple-sdk**: `load/triple-serve.ts`, SQLite with WAL. A write is acked and shown only after its WAL is fsynced; the fsync runs off the main thread. Run twice: the read rule checks team membership rows (`triple-sdk`), or the team comes from the sign-in (`triple-sdk claim`), as Triplit's rule does.
- **Convex**: the self-hosted image. The functions are `convex/issues.ts`, and each client presents an RS256 JWT.
- **Triplit**: the server image pinned by digest in `docker-compose.yml`, with `@triplit/client` 1.0.50. The schema and permissions are `load/triplit-schema.ts`, and each client presents a user token.

The summary's "Still not the same" section lists what differs between the three, such as durability settings and concurrency caps.

## Output

`results/` holds:

- `summary.md`: the tables, a write breakdown, and a "Server pauses" table.
- `results.json`: one row per run.
- `stalls-*.log`: each triple-sdk event-loop stall over 50 ms, with markers for when a run's clients connected and when the measured run started.

"Server pauses" lists, for each triple-sdk run, its longest garbage-collection pause, its longest event-loop stall, and how many stalls over 50 ms fell while clients connected, in the warmup, in the measured window, and after it.

## CI

GitHub Actions workflow `bench-compare` runs on `workflow_dispatch`, and on a pull request when the `bench-compare` label is added. It uploads `results/` and writes `summary.md` to the job summary.

## Typecheck

```
pnpm typecheck:bench
```

The bench runs through `tsx`, which does not check types, so this is the only check. `pnpm typecheck` includes it. `convex-api.ts` types the Convex client calls from `convex/issues.ts`, so a wrong function name or argument fails here instead of in a run.
