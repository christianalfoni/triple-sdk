# Sustained-load comparison

One issue tracker under steady writes, run against triple-sdk, Convex (self-hosted), Triplit and InstantDB (self-hosted). Every number is measured. A system that does not start is an error row. Nothing is estimated.

```
pnpm bench:compare
```

That runs `load/drive.ts`. Every server starts from `docker-compose.yml`, each in its own container, so all of them are reached through the same port forwarding and measured by the same `docker stats`. Without Docker nothing runs. `BENCH_SYSTEMS=triple,triplit` runs a subset locally.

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

- **triple-sdk**: `load/triple-serve.ts` in the `triple` container, built from the working tree by `triple.Dockerfile`. SQLite with WAL. A write is acked and shown only after its WAL is fsynced; the fsync runs off the main thread. The read rule checks the user's members row for the issue's team, as Convex's functions do.
- **Convex**: the self-hosted image. The functions are `convex/issues.ts`, and each client presents an RS256 JWT.
- **Triplit**: the server image pinned by digest in `docker-compose.yml`, with `@triplit/client` 1.0.50. The schema and permissions are `load/triplit-schema.ts`, and each client presents a user token.
- **InstantDB**: its server and Postgres images, pinned by digest, without MinIO. The schema and rules are `load/instant-schema.ts`; the app is created through the self-hosted temporary-app endpoint, and each client (`@instantdb/core` 1.0.67, one per user, in memory) signs in with an admin-created token. CPU and memory are the server and Postgres together.

The summary's "What is the same, and what is not" section lists what differs between the three: durability settings, Triplit's read rule (a team claim on the token, not a members lookup) and Convex's concurrency caps.

## Output

`results/` holds:

- `summary.md`: the sustained-load table, the open-loop probe, latency by watch shape, and failures. Only what every system is measured on.
- `results.json`: one row per run.

## CI

GitHub Actions workflow `bench-compare` runs on `workflow_dispatch`, and on a pull request when the `bench-compare` label is added. It uploads `results/` and writes `summary.md` to the job summary.

## Typecheck

```
pnpm typecheck:bench
```

The bench runs through `tsx`, which does not check types, so this is the only check. `pnpm typecheck` includes it. `convex-api.ts` types the Convex client calls from `convex/issues.ts`, so a wrong function name or argument fails here instead of in a run.
