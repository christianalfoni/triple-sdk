# Production simulator

A server with seeded data, and thousands of real clients that watch, switch
what they watch, write, go offline and come back, all at once, in Docker.
It checks that runs are shared and correct, that nothing stalls, and that
every client ends up showing what the server says.

```sh
pnpm sim                      # from the repo root; the report lands in sim/results/report.md
SIM_CLIENTS=500 pnpm sim      # smaller
SIM_SERVER_NODE_OPTIONS="--cpu-prof --cpu-prof-dir=/results" pnpm sim   # with a server CPU profile
SIM_MINIFY=0 SIM_GEN_NODE_OPTIONS="--cpu-prof --cpu-prof-dir=/results" pnpm sim   # generator profiles, readable names
```

Exits 0 when every check passes.

## Activity, and how much of it one server sustains

How many people a server holds depends on how active they are, which is the
product's to know. So a run reports what the server sustained (writes per
second, updates pushed per second, viewers per write) in its **Activity**
section, and the people are set by how often they write:

| setting | default | |
| --- | --- | --- |
| `SIM_ACTIVITY` | `stress` | `stress`: one person in ten is a power user writing every ~2 s, the rest every ~69 s (about 78% of writes are power users'). `realistic`: no power users, everyone every ~60 s. |
| `SIM_WRITE_EVERY_S` | 68.75 / 60 | Mean seconds between one person's writes. A write takes at most three ticks in four, so about 3.7 s is the floor. |
| `SIM_POWER_SHARE`, `SIM_POWER_WRITE_EVERY_S` | 0.1 / 0, 2.25 | Power users. |
| `SIM_FULL_CLIENTS` | all | How many people run the SDK client; the rest are lightweight (`app/light.ts`): the same load on the server without a store each. Only full clients measure latency and are checked. |
| `SIM_FN_WORKERS` | 0 | Query worker threads on the server (`fnWorkers`); give it `SIM_SERVER_CPUS` to match. |

`sweep.sh` keeps the people fixed and has them write more often each run,
until the checks fail; the table lands in `results/sweep.md`:

```sh
SIM_ACTIVITY=realistic SIM_CLIENTS=2000 SIM_TEAMS=100 SIM_ISSUES=40000 \
  SIM_FULL_CLIENTS=200 SIM_FN_WORKERS=4 SIM_SERVER_CPUS=6 sh sim/sweep.sh 60 30 15 8 4
```

Scale `SIM_TEAMS` and `SIM_ISSUES` with `SIM_CLIENTS` (20 people and 400
issues a team) to keep teams the size they are at 1000.

## The app, built like production

`sim/app` is the product as an app developer would write it: `schema.ts`,
`queries.ts` (query functions and mutations), `client.ts` (the views and
actions of a screen, without a DOM) and `server.ts` (the deployed server).
`sim/build.sh` is the production build: `fn:extract` generates the server's
registry (`app/registry.ts`) from `queries.ts`, and Vite with the
`functionQueries()` plugin builds the client bundle (`dist/client.mjs`) with
every query stamped by the same hash. The Docker image runs that build; the
load generators start many instances of the bundle. Locally:
`TSX="npx tsx" VITE="npx vite" sh sim/build.sh` from `packages/sdk`.

`node --import tsx sim/runs.ts` (after a build) times one run of each query
on the simulator's data, for quick work on query cost.

## What runs

| container | does |
| --- | --- |
| `server` | `TripleServer` on SQLite (a Docker volume), WebSockets on :8080. Limited to `SIM_SERVER_CPUS` (2) and `SIM_SERVER_MEM` (2g), so stalls mean something. Changes memberships on a schedule, samples itself every second, and audits shared runs against a fresh run. |
| `gen` × `SIM_GENS` | Each runs its share of the users as real `TripleClient`s over WebSockets. |
| `conductor` | Hands out generator numbers, sets one start time, collects every report, writes `results/report.md` and `results/report.json`. |

The product is an issue tracker (`model.ts`): teams of very different sizes,
`owner` or `teammate` may read an issue, only the owner may read its notes.
Clients watch their team's board and count, their own issues, an issue's
detail, and (30% of them) urgent issues across every team.

## Timeline (seconds)

| from | what |
| --- | --- |
| 0–20 | clients connect, spread out |
| 20 | steady: clients switch teams, open issues, write (10% are power users who write a lot), drop offline now and then |
| 50–80 | people join and leave teams, from the server, every 300 ms |
| 80–100 | the biggest team is hammered: its power users write to it, its members look at it |
| 105 | every client drops its connection and comes back within a second |
| 125 | writes stop |
| 135 | every client compares each watch with the server's answer |
| 150 | reports |

Every value is an environment variable (`SIM_*`, see `model.ts` and `docker-compose.yml`).

## Checks

| check | what fails it |
| --- | --- |
| audit | a shared run whose result differs from a fresh run for one of its callers, or a caller on a run whose answers are not theirs |
| final check | a client showing something other than the server's answer for any watch |
| stalls | the server's event loop held longer than `SIM_MAX_STALL_MS` (250) |
| latency | write-to-visible p99 on the team board over `SIM_MAX_LIST_P99_MS` (500) |
| storm | watches not all confirmed again within `SIM_MAX_STORM_MS` (10 s) |
| failures | any re-run that failed, any unhandled rejection in a client or on the server |

Latency is measured in the generators: a stamped title carries who wrote it
and when, and every other client that shows it records how long it took. The
report gives the generators' own lag and memory, so a busy generator can be
told apart from a slow server.
