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
const { issue: Issue } = Schema.grants({ user, team, member, issue });

Issue.query(({ issues, members }, me) => [
  issues.where({ owner: me, status: "draft" }),
  issues.where({
    team: members.where({ user: me }).pick("team"),
    status: not("draft"),
  }),
]);
```

A policy describes rows. It does not run a query. `where` is equalities. `pick` is a semi-join: the row's `team` is in the teams of `member` rows whose `user` is the caller, checked by an index lookup, not by loading every issue. An array of descriptions is a union. Names are the plurals of the `Schema.build` keys (`issue` → `issues`). The description is compiled against the unfiltered store, so it does not call another model's policy.

`not("draft")` is still an index check on that field. There is no callback over rows. `Policy.from` remains the escape hatch for a rule this cannot say.

No `.query()` means the entity is public to every caller. That is the right default for a fixture and the wrong default for a user table. `.query(() => [])` is the opposite: nobody can read.

The sharing key is what the policy reads that varies by caller. `owner: me` keys by the actor id. A `pick` keys by the ids it yields, the team ids the caller belongs to. Two callers with the same inputs share one function execution. A membership write changes those ids and moves that caller's watches onto the new class. See [Live queries and sharing](live-queries.md).

## Mutate grant

```ts
.mutate(({ issues }, me) => issues.where({ owner: me }))
```

`.mutate()` uses the same row set. It is checked against the row the write leaves behind, so a create that sets `owner` to the actor passes `where({ owner: me })`. A delete is checked against the row that is about to disappear.

- Omit `.mutate()` and writes use the query grant.
- `.mutate(() => [])` denies every write. An empty list is not "public".
- A read the actor fails is absent (`db.get` returns null). A write the actor fails rejects the mutation. The client's optimistic delta is removed.

Rules are part of the schema fingerprint. Changing who may read or write is a new generation. See [Build step and versioning](build-and-versioning.md).

## Closure policies

`Policy.build` is the escape hatch for a rule `.query()` cannot express. It is a function, so two actors cannot be proved equivalent, and executions are not shared across them. When a policy is installed it wins: the query grant and the mutate grant are not consulted.

Use `.query()` / `.mutate()` when the rule is "owner" or "member of the linked team". Use a policy when the rule is anything else. The cost of the policy is in [Performance](performance.md): at 1,000 subscribers a shared access class re-ran once, and the same write behind a closure re-ran 50 times, once per member of the team that was written.

`.access()` is a deprecated alias of `.query()`. `.write()` is a deprecated alias of `.mutate()`.
