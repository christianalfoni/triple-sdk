# Head-to-head workload

One issue tracker, described the same way for every system that can actually run here.

- 20 teams, 25 open issues each.
- N subscribers. Subscriber `i` belongs to team `i % 20` and watches that team's open-issue count.
- Measure, after one warmup write: time to first result (p50/p99 across subscribers), write-to-subscriber latency (p50/p99 across the subscribers of the team that was written, five writes), re-runs or the equivalent server work per write, CPU time per write, and process memory after the subscribers are ready.
- Sizes: 100, 1,000, and 5,000 when the process survives it.

`triple.ts` is triple-sdk. The transport is an in-process function call. There is no socket, no Postgres, and no second process. A system that puts a database on the other side of a port is doing more work per write. That is a real difference, and the tables say so. It is not a reason to invent a number for a system that was not run.

```
pnpm --filter triple-sdk exec tsx ../../bench/compare/triple.ts
```

Convex's self-hosted backend, Zero, InstantDB, and ElectricSQL were not given estimated numbers. What was tried, and why a system is absent, is in `docs/performance.md`.
