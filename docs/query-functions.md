# Query functions

A query is an async function. The build hashes it. The client sends the hash and the arguments. The server runs the copy it registered under that hash.

```ts
export const openForMe = app.query(async (db, { actor }) =>
  db.issues.where({ owner: { actor }, status: Query.not("done") }).select({ title: true, status: true }));
```

`app` is what `AppSchema.build` returns, and `app.query` types `db` from those models. The second argument is the context. `actor` is the signed-in caller, from the connection on the server and from the client's `actor` on a local run. With `Schema.configure({ actor })` it is the actor row, or null when the connection has no caller. It is not a query argument, and a function that reads it is not shared across callers. The third argument is the client's arguments. `Query.not` is the negative comparison.

`where` runs: an equality, `Query.not`, a range, a many-relation used as a semi-join (`where({ members: { user: { _id } } })`), or a ref followed by a where on its target (`where({ owner: { actor } })`), by index. A `where` with no equality reads the whole model and warns. `.select({ title: true, owner: { name: true } })` reads only those triples. A field you leave out is not in the read set.

The return value has to be JSON. `Date`, `undefined` inside an object, and class instances are errors.

`client.watch(openForMe)` stays subscribed. `client.run(openForMe)` is one shot and returns the server's result. It does not fill the local store.

## Reads

Each entity is loaded with one EAV scan. A proxy records the fields the function actually touches, so the read set is not "the whole row" unless the function enumerates it.

| Call | What it does |
| --- | --- |
| `db.issues.get(id)` | One entity, or null. A point get that then reads no field records the whole entity. |
| `db.issues.where({ owner: actor?._id, status: Query.not("done") })` | Equality, plus an exclusion on the same index. A value may be an array (`IN`) or a bound (`{ gte, lt }`). |
| `db.teams.where({ members: { user: { _id } } })` | Semi-join through `Schema.many`. The related rows are an index lookup. |
| `db.issues.where({ owner: { actor } })` | The ref is a where on User. The actor object compares by `_id`: one lookup on `user/actor`, then one on `issue/owner` per matched id. `{ _id }` is the ref itself. |
| `db.issues.get(id).select({ title: true, notes: true })` | Only those fields. A field read rule makes the value `T \| undefined` and skips the triple. |
| `db.issues.where({ team }).orderBy("updatedAt", "desc").limit(10)` | Sorted and cut before rows load. The sort field is read in one batch for the candidates, then only the 10 rows that make the cut load and are sent. A row without the field sorts last. `limit` without `orderBy` takes the first ids. |
| `db.issues.where({})` | Every entity of that type. This warns, and widens to attribute keys. |
| `db.issues.follow(issue, "owner")` | The target of a ref. A list of refs follows to a list. |

An entity the actor may not see is null or missing from the list. A field the actor may not read is absent on the row. The client does not re-check this: its store only contains triples it was allowed to hold.

## Read sets

The store has two indexes. EAV (`SPO`) answers "this entity". AVE (`POS`) answers "this attribute equals this value". There is no value-first index, because every read names the attribute. Range reads use a sorted view of the AVE keys for that attribute, built on demand and dropped on the next write to it.

| Key | Recorded when | A write `(e, a, v → v')` wakes it when |
| --- | --- | --- |
| `(E, A)` | the function reads attribute `A` of entity `E` | `e` and `a` match. A title write does not wake a function that only read `status`. |
| `(A, V)` | an equality scan (`owner = me`) | the attribute matches and the old or new value is `V` |
| range on `A` | a range scan | the attribute matches and the old or new value falls inside |
| `(E)` | the row is enumerated, or a point `get` names an id and then reads no field | any attribute of `e` changes |
| `(Model, A)` | a scan of every value of an attribute, or the read set grew past `maxKeys` | any write of that attribute |

Replacing a triple with the same value is not a write. The lookup is skipped.

Past `maxKeys` (default 256) the noisiest attribute's fine keys collapse to one `(Model, A)` key. That wakes on writes the function did not actually touch. It does not miss an update. A function that only read `status` still does not wake on `title` after widening, because `title` was never a key.

This is finer than Convex's document read sets. Several conditions in one `find` behave like a compound index. `where({ team, status: "open" })` looks up whichever has fewer rows (`team`, from the store's counts) and checks `status` on those rows. The read set follows the same shape: `(issue/team, team_7)` is a key, and `status` is scoped to it, so a status write on another team's issue does not wake team 7's run. The counts only choose the order. A stale count costs speed, never a wrong row. The same holds for the other conditions beside an equality:

- a range (`updatedAt: { gte }`) is checked on the equality's rows, and its read-set range is scoped to the equality, so a recent write on another team does not wake the run;
- a `Query.not` is checked on the equality's rows before they load;
- a nested ref (`team: { name: "Web" }`) resolves first when it matches fewer rows than the equality, and the equality is checked on its rows, scoped to the team it found;
- `orderBy` reads its field scoped to the equality, so a row moving into the cut wakes the run and another team's write does not.

On the client, a local run starts from the condition the server started from, which the server's keys show, so it records the same keys and the watch still answers locally. Without the server's keys yet, it looks up each equality and intersects. The comparison is in [comparison.md](comparison.md).

## What is synced

The triples behind those keys, and only the ones the actor may see: the equality or range triples that selected the rows, and the attributes the function then read. A watch remembers a cursor. A later re-run sends the added and removed triples. The server keeps the last 8 snapshots of that execution. An older cursor gets the whole set again.

Triples are refcounted across the watches on one client. The last unwatch drops what nothing else needs, after a short grace (`fnGraceMs`, default 200ms), so a re-watch in that window is still local. A triple a re-run replaced is dropped immediately. Holding it for the grace would leave two values of one attribute in the store.

## Limits

Each run stops at `maxReads` triples fetched (default 20,000) or `maxMs` (default 100). Both are checked at every `db` call and when the function returns. `maxMs` counts time inside those `db` calls. Time spent queued behind another query is not counted. The error names the cap.

A synchronous infinite loop between reads is not preempted. The server only runs functions it registered, but a registered function can still spin. `maxMs` is not a sandbox.

```ts
new TripleServer({
  app,
  queries,
  fnLimits: { maxReads: 5_000, maxMs: 50, maxKeys: 128 },
});
```
