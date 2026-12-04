# Head-to-head workload

One issue tracker, the same shape for every system that actually starts.

- 20 teams, 25 open issues each.
- N subscribers. Subscriber `i` belongs to team `i % 20` and watches that team's open issues.
- One warmup write, then five measured writes.
- Time to first result is the whole herd becoming ready, p50 and p99 across subscribers.
- Write latency is p50 and p99 across the subscribers of the team that was written.
- Memory is the harness heap after subscribe, and the container's memory when the system runs in Docker.

triple-sdk is an in-process function call. There is no socket and no Postgres. Convex, Zero, Electric, and Triplit run from `docker-compose.yml` when Docker is available. A system that does not start is an error row. Nothing is estimated.

```
pnpm bench:compare
```

That times triple-sdk at 100, 1,000, and 5,000. If `docker info` succeeds it also starts the compose file and times the other systems at 100 and 1,000, and at 5,000 only when the 1,000 run stayed under 800 MB. `--local` skips Docker. `--docker` is the same as the default when Docker is up, and records the failure when it is not.

```
pnpm bench:compare -- --local --triple-sizes 100,1000
pnpm bench:compare -- --docker --sizes 100,1000 --triple-sizes 100,1000,5000
```

Pinned images are in `docker-compose.yml`: Postgres 16.8, Electric 1.8.1, Zero 1.12.0, Triplit server 1.0.50 (the newest server tag with a matching `@triplit/client` release). Convex's self-host compose publishes `latest`; the run records the digest it pulled. The clients are pinned in `bench/compare/package.json`.

GitHub Actions workflow `bench-compare` runs the Docker path on `workflow_dispatch`, and on a pull request when the `bench-compare` label is added. It uploads `bench/compare/results/` and writes `summary.md` to the job summary.

InstantDB has no official image on Docker Hub (the lookup is in `run.ts`). No container is started.
