# Docs

The pitch is the [README](../README.md). These pages are the rest.

1. [Getting started](getting-started.md) — schema, one query, one mutation, the server, the client.
2. [Schema and access](schema-and-access.md) — fields, roles, per-field rules, `select`, comparisons, and a function `where` for row conditions.
3. [Query functions](query-functions.md) — `db.issues.get` / `.where` / `.select`, read-set keys, limits.
4. [Live queries and sharing](live-queries.md) — one execution per `(hash, args)` for everyone who gives the same answers about themselves.
5. [Local-first and offline](local-first.md) — coverage, `local` / `confirmed` / `provisional`, a watch that outlives the screen, cursors.
6. [Mutations](mutations.md) — optimistic run, the server transaction, seeds, idempotent retries, the queue.
7. [Collaborative text](collab.md) — the one CRDT field.
8. [Presence](presence.md) — cursors and who's viewing, never logged.
9. [Build step and versioning](build-and-versioning.md) — AST hashes, `schema_mismatch`, `previous`.
10. [Deployment](deployment.md) — Node, SQLite, Durable Objects, one writer per cell.
11. [Performance](performance.md) — numbers from this tree, and what they do not say.
12. [Comparison](comparison.md) — Convex, Zero, InstantDB, Triplit, Jazz, Replicache, LiveStore, ElectricSQL, Firestore, Meteor.
13. [Future optimizations](future-optimizations.md) — incremental view maintenance, the stall sources still open, admission control.

[`SPEC.md`](../SPEC.md) is the contract those pages are describing. Where a page and the spec disagree, the spec wins.
