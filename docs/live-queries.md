# Live queries and sharing

`client.watch(fn, args)` subscribes. The server keeps one execution per `(hash, args, access class)`, not per connection.

The access class is what the caller's roles read. A membership role (`"team.members.user.auth"`) contributes the caller's teams. A direct role (`"owner.auth"`) contributes the caller's id, when a read list (the row's, or a field's) names it and the caller's flags do not already grant that list. Two members of the same teams, watching the same function with the same args, are one execution. A write re-runs it once and the result is delivered to all of them.

A membership change recomputes the class and moves that caller's watches. Joining a team delivers the rows. Leaving drops them. The people who were already on the destination class do not re-run just because someone joined, unless the write also overlaps the query's own read set.

No rules means one class for everyone: `*`. Same args, one execution.

## What does not share

A read rule that answers per caller (a direct role like `owner.auth`, or a callback that takes `auth`) makes a query per caller only when the query can reach that model. The class names those models (`per:doc`), and each query is checked against the models its source names and the refs and relations from them. A callback without `auth`, like `(row) => row.status !== "draft"`, is not per caller.

Different args are different executions. A function that may read `auth` is keyed by the caller as well, so Ada and Bea do not share it even when their grants match. The server decides this from the function's parameters before it runs, and errs toward "reads": a function is shared only when it has no context parameter, destructures one without `auth`, or names one (`_ctx`) its body never uses. If a shared run touches `auth` anyway, the run fails instead of answering for everyone.

## Invalidation

A committed delta is matched against the execution's keys. Hash lookup for `(E)`, `(E, A)`, `(A, V)`, and `(Model, A)`. Ranges are the exception: only the intervals subscribed on that attribute are tested.

The new result is sent when its canonical JSON changed. The facts are sent when the triple set changed, as a diff. A title write that does not overlap a status-only read sends nothing.

The client keeps the same index over its local watches. A pending mutation notifies only the watches whose keys the delta touches. A title edit does not re-run a status count on the client either.

## Declarative queries

`Query.from(Issue).where(...).select(...)` is still a live query. It syncs the triples the payload names and re-runs on the client when one of its predicates is in a delta. It does not go through the function registry, and it does not share an execution with a function that happens to read the same rows.

Use a function when the shape is easier as code. Use the builder when the query is a filter and a selection and you want that payload on the wire as data.
