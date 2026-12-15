# Schema and access

A schema is configured first: `Schema.configure()`, or `Schema.configure({ actor: { … } })` when the app has callers. Models are derived from it: `AppSchema.from` checks that every value is a field builder. `AppSchema.build` assembles the models into the app and stamps each entity with the key you gave it. That key is the id prefix and the predicate namespace: field `title` on `issue` is the predicate `issue/title`. `build` throws on a model derived from a different configured schema. The server and the client both take the app: `new TripleServer({ app })`, `new TripleClient({ app, transport })`.

```ts
title: Schema.string()                 // required string
note: Schema.string().optional()       // string | undefined
tags: Schema.string().multiple()       // string[]
owner: Schema.ref(User)                // { _id }
members: Schema.ref(User).multiple()
updatedAt: Schema.number()
done: Schema.boolean()
```

A value that does not match the field is rejected at the write, on the client draft and again when the server compiles the operation.

## Roles and rules

```ts
const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() } });

const User = AppSchema.from({
  name: Schema.string(),
  actor: Schema.ref("$actor"),
});

const Issue = AppSchema.from({
  title: Schema.string(),
  status: Schema.oneOf("draft", "open", "done"),
  notes: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
})
  .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
  .rules({
    read: ["owner", "admin", { roles: ["teammate"], where: { status: Query.not("draft") } }],
    update: ["owner", "admin"],
    fields: {
      notes: { read: ["owner", "admin"] },
      status: { write: ["owner", "teammate", "admin"] },
    },
  });

const app = AppSchema.build({ User, Issue });
```

`actor` takes primitives only: string, number, boolean, `oneOf`. A ref there is a type error and a runtime error. It creates the `$actor` entity. Every row has `_id`, assigned by the system and not writable. `actor` in a query is that row, or null when the connection has no caller. `actor._id` is the caller. `$actor` is the one name with a `$`: the entity (`Schema.ref("$actor")`, rows `$actor_ada`), and in a role the caller's own row (`["owner.actor", "=", "$actor"]`) or one of its fields (`["$actor.isAdmin", "=", true]`). A User is ordinary app data whose `actor` ref points at `$actor`.

Every role is written as a comparison, in one of three forms: `["<path>", "=", "$actor"]`, a path of field names that ends on a `$actor` ref; `["$actor.<field>", "=", true]`, a boolean on the actor row; or `["$actor.<field>", "=", "<field path>"]`, which holds when that actor field equals the row's field. There is no shorthand: a plain string is an error that names the form to write. The path may follow refs (`["$actor.orgId", "=", "project.orgId"]`), and a list field holds when any item equals (`["$actor.email", "=", "invited"]`). Callers with the same value of the compared actor field share one execution, as with flags. The compared actor fields join the sharing key for the whole app, so a comparison on a field that differs per person (an email) makes runs per person wherever it applies. `["owner.actor", "=", "$actor"]` walks the user and then `actor`, and holds when that id is `actor._id`. `["team.members.user.actor", "=", "$actor"]` walks the ref, then the reverse relation `Schema.many(() => Member, "team")`, then the user, then `actor`. `["$actor.isAdmin", "=", true]` holds when that boolean is true. A path that stops earlier, such as `["owner", "=", "$actor"]`, is a type error. So is an unknown field or a field that is not boolean. The server throws the same errors when it starts. The path is not extended past its last segment.

`.rules({ read: ["owner", "admin"], update: ["owner"] })` allows a verb when any listed entry holds. An entry is a role name, or `{ roles: ["teammate"], where: { status: Query.not("draft") } }`. The `roles` inside one entry all have to hold (`{ roles: ["owner", "teammate"] }` is both), and the `where` uses the same operators as a query, including `Query.not` and a nested ref (`where: { owner: { name: "Ada" } }`). An omitted verb denies, and so does an empty list: `create: []` is nobody, even when `update` is listed. `"anyone"` is the built-in role every caller holds, signed in or not: `read: ["anyone"]` is a public read. `update` covers create and delete when those are omitted. A field read list that does not match hides the triple and types the value as `T | undefined`. A field with no read list stays visible once the row is readable. A field write list falls back to `update` when it is omitted. Field read and write lists take the same entries, so a teammate can read `notes` on an open row and not on a draft. A field with a read rule is typed `T | undefined` even when the schema field is required. `optional()` is a different fact: the writer may omit the value. The sharing key is the roles. A where filters the rows inside the shared run, and the engine does not try it against an empty row.

No `.rules()` means anyone can read and write. That is the right default for a fixture and the wrong default for a user table.

A write entry can also say what must hold on the row as the write leaves it, with `after`. `{ roles: ["owner"], after: { roles: ["teammate"] } }` lets the owner move an issue only to a team they are in. `{ roles: ["owner"], where: { status: "done" }, after: { where: { status: "done" } } }` keeps a done issue done. The entry's own `roles` and `where` are judged on the row before the write; `after` on the row after it. `after` is for `create`, `update` and a field's `write` list; in a read list it is a type error and a runtime error.

A create is checked on the row as it lands, with `create` (or `update` when omitted). An update is checked on the row as it is before the write, so a write cannot grant itself the role it needs. A delete uses `delete` when the rule lists it, and `update` otherwise, on the row as it is. A field with its own write list uses it instead of the verb. Every server path applies these rules: function queries and their updates, mutations, raw transacts and their acks, collaborative text, and ephemeral broadcasts.

Every path is an index lookup. While a query runs, each question its rules ask about the caller is recorded with the answer: "is team_web one of mine?" for a membership role, "is issue_17's owner me?" for a direct role, the field's value for a flag or a comparison. Callers who give the same answers to every question a run asked share it. A list is checked with the roles that do not depend on the individual caller first, so when `teammate` already allows a row, nobody is asked whether they own it. An actor write refreshes the in-memory row for each connection on that id, asks their questions again, and re-runs the queries that read `actor`. See [Live queries and sharing](live-queries.md).

Clients cannot write `$actor`. `mutate` and `transact` reject it, and the mutation `db` has no `actors` collection. `server.actor.upsert(id, fields)` and `server.actor.delete(id)` commit through the normal path, which is how a verified token creates the row on connect.

`Schema.object({ x: Schema.number(), y: Schema.number() })` is one triple. Members are primitives. A mutation replaces the whole value. A partial object is a type error and a rejected write.

`Schema.many(() => Member, "team")` stores nothing. It is the rows of Member whose `team` is this row, which is the index that field already has. It can appear in a role path, in `where({ members: { user: { _id } } })` as a semi-join, and in `select`.

Rules are part of the schema fingerprint. Changing who may read or write is a new generation. See [Build step and versioning](build-and-versioning.md).

## Select

```ts
db.issues.get(id).select({
  title: true,
  notes: true,
  owner: { name: true },
  comments: { body: true, author: { name: true } },
})
```

`true` reads one triple. A nested object follows a ref or a many-relation. The result type is that shape. A field with its own read rule is `T | undefined`. Fields you leave out are not in the read set, so a write to one of them does not re-run the query.

## Comparisons and function wheres

Everything that depends on who is asking is a role, because the engine can read a role and tell which callers get the same answer. A comparison role takes an operator, read left to right as the actor value, then the row's:

```ts
const Doc = AppSchema.from({ title: Schema.string(), clearance: Schema.number(), status: Schema.string() })
  .roles({ admin: ["$actor.isAdmin", "=", true], cleared: ["$actor.level", ">=", "clearance"] })
  .rules({
    read: ["admin", "cleared"],
    update: [{ roles: ["cleared"], after: { roles: ["cleared"] } }],
  });
```

- The operators are `=`, `!=`, `>`, `>=`, `<` and `<=`. Ordered ones compare two numbers or two strings.
- A list field holds when any item does. `!=` holds when the row has a value and none of them is equal, so a missing field never grants.
- A ref compares by id, with `=` or `!=` only. An ordered comparison on a ref is refused when the server starts.
- The key is the actor field's value: everyone at level 5 shares one run.

A clause's `where` can also be a function of the row, for what the object shape cannot say. Inside a clause everything must hold, so it narrows the roles beside it:

```ts
const Doc = AppSchema.from({ title: Schema.string(), clearance: Schema.number(), status: Schema.string() })
  .roles({ cleared: ["$actor.level", ">=", "clearance"] })
  .rules({
    read: [{ roles: ["cleared"], where: (row) => row.status !== "draft" }],
    update: [{ roles: ["cleared"], after: { roles: ["cleared"], where: (row) => (row.title ?? "").trim() !== "" } }],
  });
```

- The function gets the row it is judged on: the row before the write for `where`, the row as it lands for `after.where`. Its own fields, refs as `{ _id }`, every field possibly `undefined`. Related rows are not loaded.
- It is not given the caller. What depends on who is asking is a role.
- A throw does not hold.
- The client runs it too, before it shows a write. The server's check is the one that counts.
- The schema fingerprint includes its source text. A value it closes over is not part of it.
- A function on its own in a list is refused: it is always a `where`, so it can only narrow a clause, never open one.

Because the function never sees the caller, everyone gets the same answer, and runs stay shared: in [Performance](performance.md), 1,000 subscribers, a membership role re-ran once and a function `where` re-ran once.

A rule that does depend on the caller in a way only some queries can reach (a direct role like `owner.actor`) makes those queries per caller. Which queries can reach a model is read from the query's source: the `db.<collection>` names it uses, plus every model a ref or relation leads to from those. A query that passes `db` along or indexes it (`db[name]`) counts as reaching everything. If a shared run meets a row of a per-caller model anyway, it fails rather than answer for everyone.
