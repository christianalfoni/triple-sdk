# Comparison

An honest map, not a ranking. The column values are what those projects' own docs say, plus what this repository actually does. Where a product has moved and the docs disagree with a blog post from a few years ago, the current docs win. Links are at the bottom.

| | Query model | Where the code runs | Reactivity | Permissions | Offline / local-first | Self-host | Data model |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **triple-sdk** | TS function, or a declarative filter. Hashed, not sent. | Same function, client (on synced triples) and server. | Read-set keys. Shared execution per hash, args, and access class. | `.access()` / `.write()` (`me`, `via`) or a closure policy that is not shared. | Partial. Covered reads are local. Uncovered reads stay provisional. Queued mutation calls replay. Not a CRDT. | You run the cell. Node + SQLite, or a Durable Object. No hosted service here. | Triples. EAV and AVE. |
| **Convex** | TS query and mutation functions. | Server. The client subscribes to the result. Optimistic updates are a separate client function you write. | Server re-runs queries whose reads a write overlapped, and pushes the result. | Argument validation plus code in the function. Auth is your identity provider. | Not local-first. Queries need the server. Optimistic updates are optional and hand-written. | [Documented self-hosting](https://docs.convex.dev/self-hosting) of their backend, and their cloud. | Documents, with indexes you declare. |
| **Zero** | ZQL. A named query usually exists on both sides; the server can return a different expression. | Client runs ZQL on the local replica immediately. zero-cache runs the server's ZQL. | Postgres logical replication into zero-cache, then row diffs to the client. | Not RLS. You filter in the query and authorize in the mutator, using a context the client does not choose. | Reads of synced data work offline. [Writes do not.](https://zero.rocicorp.dev/docs/when-to-use) Zero says it is not local-first. | [Yes](https://zero.rocicorp.dev/docs/self-host): zero-cache, Postgres, your API. | Relational, on your Postgres. |
| **InstantDB** | InstaQL, from the client. | Client against the local cache; the server checks permissions and syncs. | Server pushes changes for the queries you have open. | A rule language: `view` / `create` / `update` / `delete` expressions, in code or the dashboard. Missing rules default to allow. | Local cache and optimistic writes. Persistence and the length of offline are a property of their client; this repo has not measured them. | [Yes, open source](https://www.instantdb.com/docs/self-hosting). They also host it. | Namespaces, attributes, links. |
| **Triplit** | Client queries over a schema, with filters. | Client, on a local cache. The server stores and authorizes. | Subscriptions. The server sends attribute-level changes for queries you may see. | Schema-level permissions, rule-based rather than a TS function. | [Offline by default](https://www.triplit.dev/docs/offline-mode). Outbox. CRDT sync. IndexedDB if you want it to survive a reload. | [Yes](https://www.triplit.dev/docs/self-hosting), Docker, SQLite or LMDB. | Document schema. Sync is attribute-level, per their offline docs. |
| **Jazz** | TS queries against a schema you generate from. | Server, and a thin or local-first client. | Real-time queries. The current docs describe the database as running in your backend. | Co-located with the schema: `read` / `insert` / `update` / `delete` filters such as `$createdBy`. | Optional local-first client (they publish a Wasm size). The thin client is not that. | It runs inside your backend. There is no separate database server in their description. | Relational tables, in the current docs. |
| **Replicache** | No query language. You read a client-side map. | Mutators run on the client and again on the server. | Server poke of the diff. The client replays. | Whatever your server mutator enforces. | Local-first by design, including long offline. The poke/pull protocol is the product. | You host the backend that pulls and pokes. The client library is theirs. | A key-value map of JSON, plus an index you maintain. |
| **LiveStore** | SQL, against a local SQLite. | Client. The sync protocol ships events. | Reactive queries over the local database. | Your backend, on the events you accept. Not a built-in rule language in the client. | Local-first. SQLite is the primary store. Events sync. | You run the sync backend. The data plane is the client. | Relational, event-sourced into SQLite. |
| **ElectricSQL** | Your query, against a shape the server has synced. | The client reads a local copy of a shape. Writes are your API, not Electric's. | Postgres logical replication, then the shape's changes to the client. | The shape is the read permission. Writes are whatever your API checks. | Reads of a synced shape work offline. Writes are your problem; Electric does not run them. | [Yes](https://electric-sql.com/docs/intro), the sync service in front of Postgres. | Relational. Postgres stays the database. |
| **Firestore** | Document queries: collection, filters, order. | Client SDK, or a trusted server SDK. | Listeners. The server pushes document changes. | [Security rules](https://firebase.google.com/docs/firestore/security/get-started), a separate language, evaluated on the server. | [Offline persistence](https://firebase.google.com/docs/firestore/manage-data/enable-offline) on mobile and web. Queued writes. Not isomorphic functions. | No. Google hosts it. | Documents in collections. |
| **Meteor** | Minimongo selectors. | Client reads a local cache. Methods run on the client (latency compensation) and on the server. | Publications. DDP pushes the changing set. | `allow` / `deny`, or code in methods. Publications decide what is sent. | Latency compensation, and a cache. Not designed as local-first; the server is the authority and offline is limited. | Yes. A Node process you run. | Documents. MongoDB. |

## Where triple-sdk is ahead of this set

**The read set is the triples the function touched.** A function that reads `status` does not re-run when `title` changes. The bench in [Performance](performance.md) shows that as 0 re-runs against 1,000 subscribers, where the declarative query that selects both fields re-runs all 1,000. Convex invalidates a query when any field of a read document changes. Firestore and Meteor are document listeners. This is the difference the triple indexes buy.

**Sharing is by grant, not by connection.** Members of the same teams share one execution. The same bench shows 1 re-run for an `.access(via)` rule and 50 for a closure over the same write. Zero and Convex also deduplicate, by different keys (Zero by the ZQL the server returned, Convex by the query plus its args). The part that is ours is that the key is the declarative grant, so a membership change moves one caller without re-running the others.

**The function the screen runs is the function the server runs,** and the wire does not carry it. Zero also wants the query on both sides, and says the server copy may differ so it can add a permission filter. Ours must be the same function; permissions are outside it, in `.access()` / `.write()` or a policy. That is stricter, and it is why a hash is enough.

**One cell, no extra database.** Electric, Zero, and LiveStore's sync sit in front of Postgres or a log. A triple-sdk workspace is the SQLite file or the Durable Object. That is less machinery, and it is also the ceiling: you do not get Postgres.

## Where it is weaker, or simply unproven

**Not a CRDT, and not multi-writer.** Triplit, Replicache, and Jazz's local-first client are built for clients that diverge. This one queues calls and rebases onto the server's re-run. Two people offline, editing the same issue, do not merge fields. The second replay sees the first commit. If that is the product, say so. If you needed a merge, this is the wrong tool.

**Partial sync only.** Zero, Electric, and LiveStore will put a defined subset on the device and answer from it. We put the triples a watch has read, and a read of anything else stays `provisional` rather than answer. There is no "the table is here." `keep` is a list of watches, not a replica spec.

**Permissions are small.** `me` and `via` plus conditions, or a closure that gives up sharing. Instant's rule language, Firestore's security rules, and Zero's "write the filter in the query" each express more, and have more people depending on them. An empty `.access()` is public. An empty `.write()` is denied. That footgun is real.

**The sandbox is a hash.** The server runs code it imported. It does not run code in an isolate, and `maxMs` is checked at `db` calls, not continuously. A registered function can spin. Convex, by running your code on their servers, has the same class of problem with a longer operational history.

**No hosted multi-tenant service, and no production traffic in this repository.** The numbers are in-process. Firestore, Convex's cloud, and Instant's cloud have failure modes we have not met. Self-hosting a cell is the whole deployment story. That is an advantage if you wanted a cell, and a gap if you wanted an account, a dashboard, and a status page.

**Schema change is a fingerprint.** `previous` hashes are a list you maintain. There is no online migration framework. Electric and Zero sit on Postgres, which already has one.

**`db.now()` and `db.id()` agree only on the same path.** A branch the server does not take mints nothing, and the client's minted id is discarded on rebase. Replicache's client-generated ids are the ids, by protocol. Ours are the ids when the runs match.

## Sources

- Convex: [functions](https://docs.convex.dev/functions), [self-hosting](https://docs.convex.dev/self-hosting), [optimistic updates](https://docs.convex.dev/client/react/optimistic-updates)
- Zero: [when to use](https://zero.rocicorp.dev/docs/when-to-use) (not local-first, no offline writes), [queries](https://zero.rocicorp.dev/docs/queries), [auth and permissions](https://zero.rocicorp.dev/docs/auth), [self-hosting](https://zero.rocicorp.dev/docs/self-host), [connection](https://zero.rocicorp.dev/docs/connection)
- InstantDB: [InstaQL](https://www.instantdb.com/docs/instaql), [permissions](https://www.instantdb.com/docs/permissions), [self-hosting](https://www.instantdb.com/docs/self-hosting)
- Triplit: [offline mode](https://www.triplit.dev/docs/offline-mode), [self-hosting](https://www.triplit.dev/docs/self-hosting)
- Jazz: [docs home](https://jazz.tools/docs) (schema, permissions, thin client vs local-first client)
- Replicache: [how it works](https://doc.replicache.dev/concepts/how-it-works)
- LiveStore: [docs](https://docs.livestore.dev/)
- ElectricSQL: [intro](https://electric-sql.com/docs/intro)
- Firestore: [docs](https://firebase.google.com/docs/firestore), [security rules](https://firebase.google.com/docs/firestore/security/get-started), [offline](https://firebase.google.com/docs/firestore/manage-data/enable-offline)
- Meteor: [publications and subscriptions](https://docs.meteor.com/api/pubsub.html)

Jazz's row describes the product their current docs describe, not the earlier CRDT framework. If you knew Jazz as a CRDT, re-read [jazz.tools/docs](https://jazz.tools/docs) before comparing. Instant's query column says InstaQL; the reference is [their InstaQL page](https://www.instantdb.com/docs/instaql).
