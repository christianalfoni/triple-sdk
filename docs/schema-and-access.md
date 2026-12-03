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

## Query grant

```ts
export const Issue = Schema.from({
  title: Schema.string(),
  status: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team).optional(),
})
  .query((rules) => [
    rules.me("owner").when("status", "draft"),
    rules.via("team", Member, "user").whenNot("status", "draft"),
  ]);
```

Several rules are OR. Every `.when` / `.whenNot` on a rule must hold.

- `me("owner")` grants the row when `owner` is the actor. The field is a ref or a string.
- `via("team", Member, "user")` grants the row when its `team` points at a `Member` row whose `user` is the actor. `team` must be a ref field of both the row and the link entity.

Only the fields a rule names are read. A title write does not wake a rule that looks at `team` and `status`.

No `.query()` means the entity is public to every caller. That is the right default for a fixture and the wrong default for a user table.

The access class is that query grant, evaluated for the caller: the actor id for each `me`, and the sorted link keys for each `via` (the team ids). Two callers with the same grants share one function execution. A membership write moves that caller's watches onto the new class. See [Live queries and sharing](live-queries.md).

## Mutate grant

```ts
.mutate((rules) => [rules.me("owner")])
```

`.mutate()` uses the same rule builder. It is checked against the row the write leaves behind, so a create that sets `owner` to the actor passes `me("owner")`. A delete is checked against the row that is about to disappear.

- Omit `.mutate()` and writes use the query grant.
- `.mutate(() => [])` denies every write. An empty list is not "public".
- A read the actor fails is absent (`db.get` returns null). A write the actor fails rejects the mutation. The client's optimistic delta is removed.

Rules are part of the schema fingerprint. Changing who may read or write is a new generation. See [Build step and versioning](build-and-versioning.md).

## Closure policies

`Policy.build` is the escape hatch for a rule `.query()` cannot express. It is a function, so two actors cannot be proved equivalent, and executions are not shared across them. When a policy is installed it wins: the query grant and the mutate grant are not consulted.

Use `.query()` / `.mutate()` when the rule is "owner" or "member of the linked team". Use a policy when the rule is anything else. The cost of the policy is in [Performance](performance.md): at 1,000 subscribers a shared access class re-ran once, and the same write behind a closure re-ran 50 times, once per member of the team that was written.

`.access()` is a deprecated alias of `.query()`. `.write()` is a deprecated alias of `.mutate()`.
