# Schema and access

`Schema.from` checks that every value is a field builder. `Schema.build` stamps each entity with the key you gave it. That key is the id prefix and the predicate namespace: field `title` on `issue` is the predicate `issue/title`.

```ts
title: Schema.string()                 // required string
note: Schema.string().optional()       // string | undefined
tags: Schema.string().multiple()       // string[]
owner: Schema.ref(User)                // { id }
members: Schema.ref(User).multiple()
updatedAt: Schema.number()
done: Schema.boolean()
```

A value that does not match the field is rejected at the write, on the client draft and again when the server compiles the operation.

## Roles and rules

```ts
const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.oneOf("draft", "open", "done"),
  notes: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
})
  .roles({ owner: "owner", teammate: "team.members.user", admin: "$me.isAdmin" })
  .rules({
    read: ["owner", { role: "teammate", when: { status: Query.not("draft") } }, "admin"],
    write: ["owner", "admin"],
    fields: {
      notes: { read: ["owner", "admin"] },
      status: { write: ["owner", "teammate", "admin"] },
    },
  });
```

A role is a path. `"owner"` means the caller is that user. `"team.members.user"` walks the ref, then the reverse relation `Schema.many(() => Member, "team")`, and ends at the user. `"$me"` means this row is the caller. `"$me.isAdmin"` is a boolean on the caller. The path is checked as you type it: a bad segment is an error, a row path must end at the caller entity, and `$me.x` must end at a boolean.

`read` and `write` name those roles, or `"everyone"`. `{ role, when }` adds a condition. `when` is a where-clause on the row: a literal, `Query.not(...)`, or a `$me` path. `Query.not` is the same helper a query uses, and a `oneOf` rejects a literal outside the enum. Several entries are a union.

No `.rules()` means anyone can read and write. That is the right default for a fixture and the wrong default for a user table. `read: []` is the opposite: nobody. If you omit `write`, it uses `read`. An empty write list denies every client write.

`fields` replaces the model list for that field. `notes` is visible to the owner and an admin even when a teammate can read the row. The value is `string | undefined`, and the triple is not loaded for a caller who fails the field rule. `status` has its own write list, so a teammate can set status and cannot set title.

A create or update is checked per field on the row the write leaves behind. A field with a write list uses that list. Every other field uses the model write list. A delete uses the model write list on the row that is about to disappear.

Every path is an index lookup. The sharing key is the resolved input: the caller id for `"owner"`, the team ids for `"team.members.user"`, the boolean for `"$me.isAdmin"`. Callers with the same inputs share one execution. See [Live queries and sharing](live-queries.md).

`Schema.many(() => Member, "team")` stores nothing. It is the rows of Member whose `team` is this row, which is the index that field already has. It can appear in a role path, in `where({ members: { user: me } })` as a semi-join, and in `select`.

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

## Closure policies

`Policy.build` is the escape hatch for a rule a path cannot say. It is a function, so two actors cannot be proved equivalent, and executions are not shared across them. When a policy is installed it wins: the roles are not consulted.

The cost is in [Performance](performance.md): at 1,000 subscribers a shared role re-ran once, and the same write behind a closure re-ran once per subscriber.
