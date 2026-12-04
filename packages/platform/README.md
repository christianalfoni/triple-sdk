# workspace-platform

Apps as data over a workspace cell. A coding agent connects to a workspace over
MCP, writes files, and publishes; members open the app at a URL. Under the
hood there is no file store and no second permission system: apps, their draft
files and their releases are **entities in the workspace schema**, read and
written through the same `query` and `transact` paths every client uses —
as the member, policy-checked, fanned out live.

```
packages/platform/src/
  schema.ts     the entities — App · DraftFile · Release · ReleaseFile   (shared shape)
  policy.ts     their rules                                              (server only)
  platform.ts   createPlatform(): drafts, publish, serve — over TripleServer
  mcp.ts        the MCP endpoint (JSON-RPC over HTTP)
  serve.ts      HTTP for …/apps/<name>/ and …/apps/<name>/draft/
  shell.ts      the implicit index.html (Tailwind + import map + Preact/htm)
```

## The schema is data

A fresh workspace has people and apps and nothing else. What it is *about* is
declared — by an admin, usually through an agent — as a JSON document the cell
validates, stores, and enforces (`set_schema`; `get_schema` prints the whole
thing back for editing):

```json
{
  "entities": {
    "note": {
      "fields": { "text": "string", "to": { "ref": "user" }, "from": { "ref": "user" },
                  "at": "number", "read": { "type": "boolean", "optional": true } },
      "rules": {
        "read":   { "anyOf": [ { "equals": ["fields.to", "actor"] }, { "equals": ["fields.from", "actor"] } ] },
        "create": { "equals": ["fields.from", "actor"] },
        "update": { "equals": ["fields.from", "actor"] },
        "delete": { "equals": ["fields.from", "actor"] },
        "overrides": { "read": { "write": { "equals": ["fields.to", "actor"] } } }
      }
    }
  }
}
```

Field types: `"string"` · `"number"` · `"boolean"` · `{ "ref": "<entity>" }` ·
`{ "oneOf": [ … ] }` · `{ "object": { … } }`, each with `multiple` / `optional`.
Rules are expressions over paths — `equals`, `in`, `anyOf`, `allOf`, `not` —
and only that: the SDK keeps lambdas for code (SPEC §10.7), the platform
speaks rules as data and **compiles them to lambdas at load**, so the cell runs
one kind of rule. Being declarative-only here pays exactly what §10.7 said it
would: the `fields` a rule needs derive from the paths it mentions, so the
visibility dependency map is static, and a rule prints itself for an agent.

What `set_schema` does: structural validation; then **accrete, never break**
(§7.3) — adding a *required* field to an entity that already has rows, or
changing a field's type, is refused with the reason; removing fields or
entities is fine (the data goes dark); then a build, which throws on an unknown
ref or a rule that names a field that isn't there; then the declaration is
stored in the cell's own SQLite as a new **generation** and the server reloads
**in place** — same storage, same log, every open stream kept. Every earlier
generation stays accepted, so an app built against last week's schema keeps
working until it refreshes; the console speaks only the fixed entities and is
accepted everywhere.

**What it costs.** Nothing at read time that code would not: a declaration
becomes ordinary builders once per generation, and a rule becomes a closure
tree once (paths pre-split, literal lists pre-set) — evaluated exactly where a
lambda would be, with the same field caching. Measured (`pnpm --filter
workspace-platform bench`, 20k todos, a policy-dominated query over 10k
candidates): 30.4 ms declared vs 30.5 ms as lambdas; the rule alone ~48 ns vs
~4 ns — invisible under field loading.

Apps get the schema from the cell: `/w/<org>/schema.js` is the whole schema —
fixed entities and declared — **as data**, rebuilt in the browser with the same
builders, so the hash the client presents is the cell's own. One export per
entity, PascalCase: `import { app, Note, User } from "schema"`.

## The model

```ts
App          { name: string, live?: ref(Release),                    // the registry row; `live` = what viewers see
               audience: "members" | "invited" | "public", invited: string[] }   // who may OPEN it
DraftFile    { app: ref(App), path: string, content: string }       // the agent's workbench — write_file edits these
Release      { app: ref(App), version: number, schemaGeneration: string, publishedBy: ref(User), publishedAt: number }
ReleaseFile  { release: ref(Release), path: string, content: string }   // a frozen copy of one draft at publish time

User         { …, role: "admin" | "member" | "appUser", email?: string }  // platformUserFields — what the platform needs of yours
```

**Publish is one transaction:** a `Release` (version = max + 1, stamped with
the schema generation it was built against), a `ReleaseFile` per draft, and
`App.live` repointed. Nothing is visible on the live channel until the pointer
moves, so publish is atomic by the pointer.

**Releases are copies, not log history.** The SDK's log is compacted
(`retainLog`), so a published version has to survive as *state*. "Serve version
12" is a query, not a replay. Unchanged files are duplicated across releases on
purpose — KB-scale strings in SQLite do not warrant content addressing.

**Immutability is policy.** `Release` and `ReleaseFile` never update, and only
an admin may delete them — which is what `delete_app` does: drafts, releases,
files and the row in one transaction. There is no frozen flag. Rollback is
publishing again (or `unpublish`). Short of an admin deleting the whole app,
history is permanent: releases reference their app, and required refs may not
dangle.

## Who is who

Rules run *as* a User: every rule sees `ctx.actor` — the caller's own row,
with `role` and `email` — and the edge is what fills that row. A person's
standing in a workspace comes from the identity provider (WorkOS: one
organization = one workspace; a membership carries a role):

| actor | who | may |
|---|---|---|
| `admin` | organization admins | everything, every app — and invite members |
| `member` | organization members | develop the apps they may open: drafts, publish, unpublish, audiences, invites |
| `appUser` | signed in, **not** a member — an app's user | open apps whose `audience` admits them, and see only what the workspace's rules grant an app user (typically: what they own). Never drafts |
| `anonymous` | not signed in | open `public` apps. Nothing else — their actor record is `{ id }`, and every rule denies it |

`audience` is per app: `members` (the default on first `write_file`) — every
member; `invited` — **only** the emails listed in `invited`, member or app user
alike, matched against the email the identity provider verified (an invite can
precede the person's first sign-in); `public` — anyone. Admins always may.
An app for *some* members is therefore the same mechanism as an app for
outsiders: set `invited`, list them. "May open the app" **is** the App's read
rule; drafts, releases and their files inherit it by traversing to their app,
so an app user who may open an app may read exactly the files its live release
serves — and a member develops only the apps they may open (restrict an app,
and unlisted members lose its drafts too; list them, or be admin).

Two things follow that are worth stating plainly. `User.role` is written by the
cell from the edge's verified headers and **must be client-unwritable** in the
workspace policy (an override that never grants), or an app user could promote
themselves. And admitting app users means every rule in the workspace was written
with them in mind: a rule that says `shared === true` without also saying
`role === "member"` hands app users the board. The service's rules are the worked
example; the smoke proves an app user sees none of it.

Because they are entities, apps are queryable like anything else — a launcher
app lists apps with `Query.from(App)`, an editor app watches drafts change
live, and a running app watches its own row:

```js
const version = useQuery(
  () => Query.from(App).where("name", "hello").select({ live: { version: true } }), []);
// re-renders when someone publishes → "a new version is available — refresh"
```

## URLs and the shell

Two URL spaces per app, path-based so relative imports (`./app.js`) resolve
inside the right channel (`draft/` is therefore reserved inside an app):

```
…/apps/<name>/            the LIVE release — 404 "not published yet" until the first publish
…/apps/<name>/draft/      the DRAFT — what write_file just wrote
```

A request for `…/apps/<name>` without a trailing slash is redirected (308).
Any file the app wrote is served with a content type from its extension. An
app that has files but no `index.html` gets the implicit shell:

| import specifier | resolves to |
|---|---|
| `triple-sdk/client` · `/query` · `/react` · `/schema` | `/platform/sdk.js` — ONE bundle, one module instance, so `instanceof` and the `Schema` registry hold |
| `schema` | `/platform/schema.js` — the workspace's entities, incl. `App`, `Release` |
| `react` · `react/jsx-runtime` · `react-dom/client` | preact/compat on esm.sh — `triple-sdk/react`'s hooks run unchanged |
| `preact` · `preact/hooks` · `htm/preact` | esm.sh |

plus Tailwind from its CDN, `<div id="root">`, and `<script type="module"
src="./app.js">`. The two `/platform/*` bundles are static assets built once at
deploy (`pnpm --filter worker platform:build`), not per-workspace data.

From inside an app, on either channel, `auth` is the third platform module:

```js
import { auth } from "auth";
const me = await auth.me();                 // { actor, name, email?, role } — or null: nobody is signed in
if (!me) auth.login();                      // AuthKit (Google, Microsoft, passkeys, …), then back here
const client = new TripleClient({ app, transport: new HttpTransport(auth.apiBase) });
```

Auth is ambient — a cookie the edge set at sign-in — so there is nothing to
attach; `auth.me()` asks *this workspace* who the cookie belongs to and gets
their role in it. Apps are pure clients: they hit the same `/api` as everything
else, as the signed-in viewer, under the same policy. The worker ships two
starter apps written exactly this way ([`apps/todos`](../worker/apps/todos/app.js),
[`apps/members`](../worker/apps/members/app.js)); the seed publishes them
through MCP.

## The MCP protocol

Stateless [streamable HTTP](https://modelcontextprotocol.io): every message is
one `POST` to the workspace's `/mcp` with a JSON-RPC 2.0 body; there is no
session and nothing to keep open, which is what lets it ride the Durable
Object request model like any API call. Identity comes from the connection,
exactly as for `/api` — the edge verifies the member and rewrites the actor
headers before the cell sees the request. An agent has no browser cookie, so
it carries a **workspace token**: a signed-in member mints one in the console
(`POST /w/<workspace>/api/tokens` → `wt_…`, thirty days, scoped to that one
workspace — refused anywhere else), and the agent sends it as a bearer.

```
POST /w/<workspace>/mcp
authorization: Bearer wt_…
content-type: application/json
accept: application/json, text/event-stream
```

```bash
claude mcp add --transport http workspace https://…/w/<workspace>/mcp --header "Authorization: Bearer wt_…"
```

**From a chat — the service as one connector.** claude.ai's connector UI
speaks only the MCP specification's OAuth 2.1 flow (no headers), so the edge
also serves the whole service as **one MCP server at `/mcp`**: it publishes
`/.well-known/oauth-protected-resource` naming the AuthKit domain as its
authorization server, answers an unauthenticated call with `401` +
`WWW-Authenticate: Bearer … resource_metadata="…"`, and verifies the access
tokens AuthKit issues (signature against the AuthKit JWKS, issuer = the AuthKit
domain, audience = the service's `/mcp`). The user adds `https://…/mcp` as a
custom connector and signs in once; the tools are the same, plus
`list_workspaces`, and every tool takes `workspace` (optional when they belong
to exactly one) — the edge routes the call to that workspace's cell through
the same actor headers. WorkOS side: *Connect → Configuration* — enable Client
ID Metadata Documents (and Dynamic Client Registration for older clients), add
`https://…/mcp` as a Resource Indicator and make it the default; the worker
needs `WORKOS_AUTHKIT_DOMAIN`.

| method | result |
|---|---|
| `initialize` | `{ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo }` |
| `notifications/initialized` | `202`, no body |
| `ping` | `{}` |
| `tools/list` | the eight tools below with their JSON-schema inputs |
| `tools/call` `{ name, arguments }` | `{ content: [{ type: "text", text }] }`, plus `isError: true` on failure — the text is the reason (a policy rejection reads as the policy's own message) |

Every tool runs **as the member** who called it.

| tool | arguments | returns |
|---|---|---|
| `get_schema` | — | every entity — fixed and declared — with its fields and rules, the declaration verbatim, the rule language, and how to build, serve and publish. **Read this first.** |
| `set_schema` | `declaration` | admins only — replace the workspace's declared entities and rules; refused with reasons when breaking; live at once as a new generation |
| `list_apps` | — | `[{ name, live: version \| null }]` |
| `list_files` | `app` | the draft file paths |
| `read_file` | `app`, `path` | the draft's content |
| `write_file` | `app`, `path`, `content` | `{ draft: "…/apps/<app>/draft/", note }` — creates the app on first write; live is unchanged |
| `delete_file` | `app`, `path` | `{ deleted: boolean }` |
| `publish` | `app` | `{ version, url: "…/apps/<app>/" }` |
| `unpublish` | `app` | `{ live: null }` — the live URL 404s until the next publish; releases stay |
| `delete_app` | `app` | admins only — the app and its whole history, one transaction; `{ drafts, releases, files }` removed |
| `set_audience` | `app`, `audience` | `members` · `invited` · `public` — who may open it |
| `invite_to_app` | `app`, `email` | adds an email to `invited` — a member or an outsider (the audience must be `invited`) |
| `invite_member` | `email`, `role?` | admins only — an organization invitation from the identity provider (`inviteMember` in the wiring) |
| `query` | `entity`, `where?`, `select?` | permission-filtered rows — the same rows an app would see |

`query` speaks the schema's vocabulary, not the wire format: `where` is
`field → value` (an array means any-of; ref fields accept a bare id string),
`select` is a list of field names (default: all). Omitting `where` means every
instance the caller may see — a scan, so lead with one when you can. Names:
`app` and `path` are
validated (`[A-Za-z0-9_-]+`, simple relative paths, no `..`, not under
`draft/`).

A session, end to end:

```jsonc
→ { "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "agent", "version": "1" } } }
← { "jsonrpc": "2.0", "id": 1, "result": { "protocolVersion": "2025-06-18", "capabilities": { "tools": {} },
    "serverInfo": { "name": "workspace-platform", "version": "0.2.0" } } }

→ { "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "get_schema", "arguments": {} } }
← … "Workspace schema (generation de8cfa66): user: name, email? · todo: text, completed, shared, owner, … · app: name, live? · …"

→ { "jsonrpc": "2.0", "id": 3, "method": "tools/call",
    "params": { "name": "write_file", "arguments": { "app": "hello", "path": "app.js", "content": "import { html, render } from 'htm/preact'; …" } } }
← { "content": [{ "type": "text", "text": "{ \"draft\": \"/w/org_dev/apps/hello/draft/\", \"note\": \"live URL unchanged until you publish\" }" }] }

→ { "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": "publish", "arguments": { "app": "hello" } } }
← { "content": [{ "type": "text", "text": "{ \"version\": 1, \"url\": \"/w/org_dev/apps/hello/\" }" }] }

→ { "jsonrpc": "2.0", "id": 5, "method": "tools/call",
    "params": { "name": "query", "arguments": { "entity": "release", "where": { "version": 1 }, "select": ["publishedBy", "schemaGeneration"] } } }
← [ { "id": "release_9e4a5c2b", "publishedBy": { "id": "user_alice" }, "schemaGeneration": "de8cfa66" } ]
```

## Wiring it into a cell

```ts
// the shared shape — the user entity carries the platform's fields; spread the entities in
import { platformEntities, platformUserFields } from "workspace-platform/schema";
export const WorkspaceSchema = Schema.configure();
export const User = WorkspaceSchema.from({ name: Schema.string(), ...platformUserFields });
export const platform = platformEntities(WorkspaceSchema, User);
export const app = WorkspaceSchema.build({ user: User, todo: Todo, ...platform });
export const schema = app.schema;

// the server — rules run as a User; spread the platform's rules into the policy
import { platformPolicies } from "workspace-platform/policy";
const Policy = definePolicy({ actor: User });
export const policy = Policy.build(schema, { user: userPolicy, todo: todoPolicy, ...platformPolicies(User, platform) });

// the cell — three doors, one TripleServer; mirror the caller's role into their User row first
import { createPlatform, handleMcp, serveApp } from "workspace-platform";
const platform = createPlatform({ server, schema });
if (path === "/mcp")             return handleMcp(request, { platform, actor, appBase, accessRules, inviteMember });
if (path.startsWith("/apps/"))   return serveApp(platform, actor, path.slice("/apps".length));
```

`accessRules` is the workspace's policy in prose, handed to `get_schema` —
policies are lambdas and cannot describe themselves. The edge decides who
reaches the cell and as whom: it identifies the caller, asks the identity
provider for their role in *this* organization, strips every client-supplied
actor header and sets the verified ones (`x-actor`, `-name`, `-email`,
`-role`) — `appUser` for a signed-in non-member, `anonymous` for nobody — and
forwards `/api/*` and `/apps/*` for all of them. `/mcp` is members only. The
cell writes name, email and role into the caller's User row on every request
(one lookup when unchanged), which is what the rules read.

## Trade-offs and known gaps

- **Every connected member receives file contents on every save.** Fan-out is
  filtered by permission, not interest, and drafts are readable by every
  member — so an agent saving a 50KB `app.js` sends 50KB to every open client
  in the workspace. Fine at team scale; the designed fix is the client handing
  the cell its predicate set as a coarse pre-filter (SDK README, §11).
- **All apps in a workspace share one origin.** App A can read app B's
  `localStorage`, and both run under the same ambient cookie auth. The trust
  model today is "an app is as trusted as the members who can see it"; the
  real fix is per-app subdomains, and it is the unglamorous hard part of
  letting agents deploy code your colleagues run.
- **No per-app owner yet.** Any member can publish any app, change its
  audience, or invite app users to it. A `createdBy` ref plus an override that
  reserves audience changes for the creator is the next rule to write — in
  the same file, in the same vocabulary.
- **App users share the workspace's `/api`.** Their isolation is the workspace
  policy's job, rule by rule; the platform cannot tell a rule forgot them.
  Scoping an app user's data to the app they came through (a `Todo.app` ref, say)
  is the app builder's schema — the case for the per-workspace declarative
  schema.
- **A role change does not repair a live cache.** `ctx.actor.role` is read
  fresh on every query and fan-out, but an app user promoted to member keeps their
  app-user-sized cache until they reconnect; the visibility machinery (§10.6)
  does not yet treat writes to the actor's own row as affecting everything.
- **Limits.** A Durable Object row is capped at 2 MB, and a publish is one log
  row containing every file's content — so one publish must stay under ~2 MB.
  If that ever bites, create the `ReleaseFile`s across several transactions and
  move `App.live` last; publish stays atomic by the pointer.
- **No transforms.** Drafts are served verbatim (agents `read_file` them back);
  releases are the place a minifier or a TypeScript transpile would hook in.
- **Serving reads the whole file set** of a release or draft to serve one
  file. Files are few and small; a `where("path", …)` refinement is a
  one-line change when it matters.

## Try it

```bash
pnpm app:build && pnpm --filter worker platform:build
pnpm service:dev                     # DEV_AUTH=1 in packages/worker/.dev.vars — no WorkOS needed
pnpm --filter worker seed            # a couple of todos in org_dev, as Alice
pnpm service:smoke                   # 20 steps — the schema declared over MCP, every rule exercised through it
```

Then point any MCP client at `http://localhost:8787/w/org_dev/mcp` — for
Claude Code: `claude mcp add --transport http workspace http://localhost:8787/w/org_dev/mcp`
— ask it to build something against the todo schema, and open the URL
`publish` returns. Without headers, a plain browser is `user_dev`.
