/**
 * Differential tests for function queries: `pnpm queries`.
 *
 * A reference evaluator, written here in plain JavaScript over a plain copy of
 * the data, answers every query. Random queries (equality, IN lists, ranges,
 * Query.not, nested refs, relation filters, orderBy and limit, over refs,
 * list fields and optional fields) are watched, random writes land, and after
 * every write each of these must equal the reference:
 *
 *   - a fresh run of the query against the store;
 *   - every live watch on the server (its re-runs reuse caches and patch lists);
 *   - a real client over a WebSocket (row patches, local runs).
 *
 * A second phase turns access rules on (owner, teammate through membership
 * rows, an admin flag, a where on the teammate role, a field read rule) and
 * compares each caller's view with the reference's.
 *
 * Every failure prints the seed, the query and the write that exposed it.
 * SEED=<n> replays one run; STEPS=<n> changes how many writes each phase makes.
 */

import { TripleClient } from "../sdk/client/index.ts";
import { WebSocketTransport } from "../sdk/client/transport.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { SqliteStorage } from "../sdk/server/sqlite.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenTripleSockets } from "../sdk/server/ws.ts";
import { canonicalJson, defineRegistry, executeFunctionQuery, Query } from "../sdk/shared/fnquery.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";
import { Schema, type FieldBuilder, type ManyBuilder } from "../sdk/shared/schema.ts";
import { compareEncoded, encodeValue } from "../sdk/shared/value.ts";
import type { Value } from "../sdk/shared/types.ts";

// ---------------------------------------------------------------------------
// The schema, twice: open (no rules) and ruled.
// ---------------------------------------------------------------------------

const STATUSES = ["draft", "open", "blocked", "done"] as const;
const TAGS = ["bug", "ui", "api", "perf", "docs"];
const TITLES = ["Login", "Search", "Billing", "Export", "Import", "Zebra", "Ａlpha", "😀 emoji", "apple", "Login"];

/**
 * `teammateFirst` lists the teammate clause before `owner` in the read rule.
 * The rules mean the same either way, but a run checks a list in order and
 * stops at the first role that allows. With teammate first, `owner` is often
 * never asked on the row, so only the notes rule reads the owner; that read
 * was once missing from the read set, and a new owner kept the old notes.
 */
function makeApp(ruled: boolean, teammateFirst = false) {
  const AppSchema = Schema.configure({ actor: { isAdmin: Schema.boolean() }, rawWrites: true });
  const User = AppSchema.from({ name: Schema.string(), actor: Schema.ref("$actor") });
  // Team and Member refer to each other, so each side is typed explicitly.
  type TeamFields = {
    name: FieldBuilder<"string", false, false>;
    org: FieldBuilder<"string", false, false>;
    members: ManyBuilder<MemberFields, "team">;
  };
  type MemberFields = {
    team: FieldBuilder<"ref", false, false, TeamFields>;
    user: FieldBuilder<"ref", false, false, typeof User>;
  };
  const Team: TeamFields = AppSchema.from({ name: Schema.string(), org: Schema.string(), members: Schema.many((): MemberFields => Member, "team") });
  const Member: MemberFields = AppSchema.from({ team: Schema.ref((): TeamFields => Team), user: Schema.ref(User) });
  const fields = {
    title: Schema.string(),
    status: Schema.oneOf(...STATUSES),
    priority: Schema.number(),
    tags: Schema.string().multiple(),
    team: Schema.ref(Team),
    owner: Schema.ref(User).optional(),
    due: Schema.number().optional(),
    notes: Schema.string().optional(),
  };
  const Issue = ruled
    ? AppSchema.from(fields)
        .roles({ owner: ["owner.actor", "=", "$actor"], teammate: ["team.members.user.actor", "=", "$actor"], admin: ["$actor.isAdmin", "=", true] })
        .rules({
          read: teammateFirst
            ? [{ roles: ["teammate"], where: { status: Query.not("draft") } }, "owner", "admin"]
            : ["owner", "admin", { roles: ["teammate"], where: { status: Query.not("draft") } }],
          update: ["owner", "admin"],
          fields: { notes: { read: ["owner", "admin"] } },
        })
    : AppSchema.from(fields);
  const app = AppSchema.build({ user: User, team: Team, member: Member, issue: Issue });
  return { app, User, Team, Member, Issue };
}

// ---------------------------------------------------------------------------
// Query specs: data, sent as args to one registered query.
// ---------------------------------------------------------------------------

type Cond =
  | [field: string, op: "eq", value: unknown]
  | [field: string, op: "in", value: unknown[]]
  | [field: string, op: "range", value: { gt?: number; gte?: number; lt?: number; lte?: number }]
  | [field: string, op: "not", value: unknown]
  | [field: string, op: "nest", value: Record<string, unknown>]
  | [field: string, op: "semi", value: Record<string, unknown>];

type Spec = { c: "issues" | "teams"; w: Cond[]; o?: [string, "asc" | "desc"]; l?: number; s: string[] };

function normalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && "_id" in (value as object)) return (value as { _id: string })._id;
  return value;
}

function makeQuery(app: ReturnType<typeof makeApp>["app"]) {
  return app.query(async (db, _ctx, args: { spec: Spec }) => {
    const spec = args.spec;
    const where: Record<string, unknown> = {};
    for (const [field, op, value] of spec.w) where[field] = op === "not" ? { not: value } : value;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let found: any = (db as any)[spec.c].where(where);
    if (spec.o) found = found.orderBy(spec.o[0], spec.o[1]);
    if (spec.l !== undefined) found = found.limit(spec.l);
    const shape = Object.fromEntries(spec.s.map((field) => [field, true]));
    const rows = (await found.select(shape)) as Record<string, unknown>[];
    return rows.map((row) => {
      const out: Record<string, unknown> = { id: row._id };
      for (const field of spec.s) out[field] = normalize(row[field]);
      return out;
    });
  });
}

// ---------------------------------------------------------------------------
// The reference: a plain copy of the data and a plain evaluator.
// ---------------------------------------------------------------------------

type IssueRow = { title: string; status: string; priority: number; tags: Set<string>; team: string; owner?: string; due?: number; notes?: string };
type Model = {
  issues: Map<string, IssueRow>;
  teams: Map<string, { name: string; org: string }>;
  members: Map<string, { team: string; user: string }>;
  users: Map<string, { name: string; actor: string }>;
  admins: Set<string>;
};

function issueValues(row: IssueRow, field: string): unknown[] {
  const value = (row as Record<string, unknown>)[field];
  if (value instanceof Set) return [...value];
  return value === undefined ? [] : [value];
}

function valueMatches(actual: unknown, expected: unknown): boolean {
  const id = (x: unknown) => (typeof x === "object" && x !== null && "_id" in x ? (x as { _id: string })._id : x);
  return id(actual) === id(expected);
}

function issueMatches(model: Model, row: IssueRow, conds: Cond[]): boolean {
  for (const [field, op, value] of conds) {
    const values = issueValues(row, field);
    if (op === "eq" && !values.some((v) => valueMatches(v, value))) return false;
    if (op === "in" && !values.some((v) => (value as unknown[]).some((e) => valueMatches(v, e)))) return false;
    if (op === "range") {
      const b = value as { gt?: number; gte?: number; lt?: number; lte?: number };
      // Same type only (a number range never matches a string), in the
      // engine's order: encoded values, compared by code point.
      const cmp = (v: unknown, bound: unknown) => compareEncoded(encodeValue(v as Value), encodeValue(bound as Value));
      const inRange = (v: unknown) =>
        v !== undefined &&
        [b.gt, b.gte, b.lt, b.lte].every((bound) => bound === undefined || typeof bound === typeof v) &&
        (b.gt === undefined || cmp(v, b.gt) > 0) &&
        (b.gte === undefined || cmp(v, b.gte) >= 0) &&
        (b.lt === undefined || cmp(v, b.lt) < 0) &&
        (b.lte === undefined || cmp(v, b.lte) <= 0);
      if (!values.some(inRange)) return false;
    }
    if (op === "not") {
      const excluded = Array.isArray(value) ? value : [value];
      if (values.some((v) => excluded.some((e) => valueMatches(v, e)))) return false;
    }
    if (op === "nest") {
      const team = model.teams.get(row.team);
      if (!team) return false;
      for (const [key, expected] of Object.entries(value)) {
        if ((team as Record<string, unknown>)[key] !== expected) return false;
      }
    }
  }
  return true;
}

function orderKey(value: unknown): string | undefined {
  return value === undefined ? undefined : encodeValue(value as Value);
}

function reference(model: Model, spec: Spec, visible: (id: string, row: IssueRow) => boolean, readable: (id: string, row: IssueRow, field: string) => boolean): unknown[] {
  if (spec.c === "teams") {
    const ids = [...model.teams.keys()].filter((id) => {
      for (const [field, op, value] of spec.w) {
        const team = model.teams.get(id)!;
        if (op === "eq" && (team as Record<string, unknown>)[field] !== value) return false;
        if (op === "semi") {
          const user = (value as { user: string }).user;
          if (![...model.members.values()].some((m) => m.team === id && m.user === user)) return false;
        }
      }
      return true;
    }).sort();
    return ids.map((id) => {
      const out: Record<string, unknown> = { id };
      for (const field of spec.s) out[field] = (model.teams.get(id) as Record<string, unknown>)[field] ?? null;
      return out;
    });
  }
  let ids = [...model.issues.entries()]
    .filter(([id, row]) => visible(id, row) && issueMatches(model, row, spec.w))
    .map(([id]) => id)
    .sort();
  if (spec.o) {
    const [field, direction] = spec.o;
    const sign = direction === "desc" ? -1 : 1;
    ids = [...ids].sort((a, b) => {
      const ka = orderKey((model.issues.get(a) as Record<string, unknown>)[field]);
      const kb = orderKey((model.issues.get(b) as Record<string, unknown>)[field]);
      if (ka === undefined || kb === undefined) {
        if (ka !== kb) return ka === undefined ? 1 : -1;
        return a < b ? -1 : a > b ? 1 : 0;
      }
      if (ka !== kb) return compareEncoded(ka, kb) * sign;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }
  if (spec.l !== undefined) ids = ids.slice(0, spec.l);
  return ids.map((id) => {
    const row = model.issues.get(id)!;
    const out: Record<string, unknown> = { id };
    for (const field of spec.s) {
      if (!readable(id, row, field)) {
        out[field] = null;
        continue;
      }
      const value = (row as Record<string, unknown>)[field];
      out[field] = value instanceof Set ? [...value].sort((x, y) => compareEncoded(encodeValue(x), encodeValue(y))) : value ?? null;
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// Randomness, data, queries and writes.
// ---------------------------------------------------------------------------

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}

type R = ReturnType<typeof rng>;
const TEAM_IDS = ["team_a", "team_b", "team_c", "team_d"];
const USER_IDS = ["user_1", "user_2", "user_3", "user_4", "user_5", "user_6"];

function randomCond(r: R, used: Set<string>): Cond | undefined {
  const options: (() => Cond)[] = [
    () => ["team", "eq", { _id: r.pick(TEAM_IDS) }],
    () => ["team", "eq", r.pick(TEAM_IDS)],
    () => ["team", "in", [{ _id: r.pick(TEAM_IDS) }, { _id: r.pick(TEAM_IDS) }]],
    () => ["team", "in", [r.pick(TEAM_IDS), r.pick(TEAM_IDS)]],
    () => ["owner", "not", r.pick(USER_IDS)],
    () => ["team", "nest", r.chance(0.5) ? { name: r.pick(["Web", "API", "Data", "Ops"]) } : { org: r.pick(["acme", "globex"]) }],
    () => ["status", "eq", r.pick(STATUSES)],
    () => ["status", "in", [r.pick(STATUSES), r.pick(STATUSES)]],
    () => ["status", "not", r.chance(0.5) ? r.pick(STATUSES) : [r.pick(STATUSES), r.pick(STATUSES)]],
    () => ["priority", "eq", r.int(4)],
    () => ["priority", "range", r.chance(0.5) ? { gte: r.int(4) } : { gt: r.int(2), lte: 2 + r.int(2) }],
    () => ["tags", "eq", r.pick(TAGS)],
    () => ["tags", "not", r.pick(TAGS)],
    () => ["owner", "eq", { _id: r.pick(USER_IDS) }],
    () => ["owner", "not", { _id: r.pick(USER_IDS) }],
    () => ["due", "range", { gte: r.int(50) }],
    () => ["title", "eq", r.pick(TITLES)],
    () => ["title", "range", { gte: r.int(2) ? "B" : "Z" } as never],
  ];
  for (let tries = 0; tries < 10; tries++) {
    const cond = r.pick(options)();
    if (used.has(cond[0])) continue;
    used.add(cond[0]);
    return cond;
  }
  return undefined;
}

function randomSpec(r: R): Spec {
  if (r.chance(0.12)) {
    return r.chance(0.5)
      ? { c: "teams", w: [["members", "semi", { user: r.pick(USER_IDS) }]], s: ["name", "org"] }
      : { c: "teams", w: [["org", "eq", r.pick(["acme", "globex"])]], s: ["name"] };
  }
  const used = new Set<string>();
  const count = 1 + r.int(3);
  const w: Cond[] = [];
  for (let i = 0; i < count; i++) {
    const cond = randomCond(r, used);
    if (cond) w.push(cond);
  }
  const spec: Spec = { c: "issues", w, s: [] };
  const selectable = ["title", "status", "priority", "tags", "team", "owner", "due", "notes"];
  for (const field of selectable) if (r.chance(0.4)) spec.s.push(field);
  if (spec.s.length === 0) spec.s.push("title");
  if (r.chance(0.35)) spec.o = [r.pick(["priority", "due", "title"]), r.chance(0.5) ? "asc" : "desc"];
  if (r.chance(0.3)) spec.l = 1 + r.int(5);
  return spec;
}

type Built = ReturnType<typeof makeApp>;
type Tx = ReturnType<TripleServer["transaction"]>;

function seedData(r: R, built: Built, server: TripleServer, model: Model, issues: number): void {
  const tx = server.transaction();
  const orgs = ["acme", "acme", "globex", "globex"];
  const names = ["Web", "API", "Data", "Ops"];
  TEAM_IDS.forEach((id, i) => {
    tx.edit(built.Team, id).name = names[i]!;
    tx.edit(built.Team, id).org = orgs[i]!;
    model.teams.set(id, { name: names[i]!, org: orgs[i]! });
  });
  USER_IDS.forEach((id, i) => {
    const actor = `$actor_${i + 1}`;
    tx.edit(built.app.$actor, actor).isAdmin = i === 5;
    if (i === 5) model.admins.add(actor);
    tx.edit(built.User, id).name = id;
    tx.edit(built.User, id).actor = { _id: actor };
    model.users.set(id, { name: id, actor });
  });
  for (let i = 0; i < 8; i++) {
    const id = `member_${i}`;
    const team = r.pick(TEAM_IDS);
    const user = r.pick(USER_IDS);
    tx.edit(built.Member, id).team = { _id: team };
    tx.edit(built.Member, id).user = { _id: user };
    model.members.set(id, { team, user });
  }
  for (let i = 0; i < issues; i++) createIssue(r, built, tx, model, `issue_${String(i).padStart(3, "0")}`);
  server.commit(tx);
}

function createIssue(r: R, built: Built, tx: Tx, model: Model, id: string): void {
  const row: IssueRow = {
    title: r.pick(TITLES),
    status: r.pick(STATUSES),
    priority: r.int(4),
    tags: new Set(TAGS.filter(() => r.chance(0.3))),
    team: r.pick(TEAM_IDS),
    ...(r.chance(0.7) ? { owner: r.pick(USER_IDS) } : {}),
    ...(r.chance(0.6) ? { due: r.int(60) } : {}),
    ...(r.chance(0.5) ? { notes: `note ${r.int(100)}` } : {}),
  };
  const edit = tx.edit(built.Issue, id);
  edit.title = row.title;
  edit.status = row.status as never;
  edit.priority = row.priority;
  edit.team = { _id: row.team };
  for (const tag of row.tags) edit.tags.push(tag);
  if (row.owner) edit.owner = { _id: row.owner };
  if (row.due !== undefined) edit.due = row.due;
  if (row.notes !== undefined) edit.notes = row.notes;
  model.issues.set(id, row);
}

/** One random write, applied to the store and the reference. Returns a description for repro output. */
function randomWrite(r: R, built: Built, server: TripleServer, model: Model, step: number): string {
  const tx = server.transaction();
  const issueIds = [...model.issues.keys()];
  const id = r.pick(issueIds);
  const row = model.issues.get(id)!;
  const edit = () => tx.edit(built.Issue, id);
  let what: string;
  switch (r.int(14)) {
    case 0: { const v = r.pick(STATUSES); edit().status = v as never; row.status = v; what = `${id}.status = ${v}`; break; }
    case 1: { const v = r.int(4); edit().priority = v; row.priority = v; what = `${id}.priority = ${v}`; break; }
    case 2: { const v = r.pick(TAGS); if (!row.tags.has(v)) { edit().tags.push(v); row.tags.add(v); } what = `${id}.tags += ${v}`; break; }
    case 3: { const v = r.pick(TAGS); if (row.tags.has(v)) { edit().tags.remove(v); row.tags.delete(v); } what = `${id}.tags -= ${v}`; break; }
    case 4: { const v = r.pick(TEAM_IDS); edit().team = { _id: v }; row.team = v; what = `${id}.team = ${v}`; break; }
    case 5: {
      if (r.chance(0.3)) { edit().owner = undefined; delete row.owner; what = `${id}.owner = none`; }
      else { const v = r.pick(USER_IDS); edit().owner = { _id: v }; row.owner = v; what = `${id}.owner = ${v}`; }
      break;
    }
    case 6: {
      if (r.chance(0.3)) { edit().due = undefined; delete row.due; what = `${id}.due = none`; }
      else { const v = r.int(60); edit().due = v; row.due = v; what = `${id}.due = ${v}`; }
      break;
    }
    case 7: { const v = r.pick(TITLES); edit().title = v; row.title = v; what = `${id}.title = ${v}`; break; }
    case 8: { const fresh = `issue_n${step}`; createIssue(r, built, tx, model, fresh); what = `create ${fresh}`; break; }
    case 9: { if (issueIds.length > 10) { tx.delete(id); model.issues.delete(id); what = `delete ${id}`; } else what = "noop"; break; }
    case 10: {
      const team = r.pick(TEAM_IDS);
      const v = r.pick(["Web", "API", "Data", "Ops"]);
      tx.edit(built.Team, team).name = v;
      model.teams.get(team)!.name = v;
      what = `${team}.name = ${v}`;
      break;
    }
    case 11: {
      const member = `member_n${step}`;
      const team = r.pick(TEAM_IDS);
      const user = r.pick(USER_IDS);
      tx.edit(built.Member, member).team = { _id: team };
      tx.edit(built.Member, member).user = { _id: user };
      model.members.set(member, { team, user });
      what = `${member}: ${user} joins ${team}`;
      break;
    }
    case 12: {
      const members = [...model.members.keys()];
      if (members.length > 2) {
        const member = r.pick(members);
        tx.delete(member);
        model.members.delete(member);
        what = `delete ${member}`;
      } else what = "noop";
      break;
    }
    default: {
      // Several fields of one row at once.
      const s = r.pick(STATUSES);
      const p = r.int(4);
      const t = r.pick(TEAM_IDS);
      edit().status = s as never;
      edit().priority = p;
      edit().team = { _id: t };
      row.status = s;
      row.priority = p;
      row.team = t;
      what = `${id}: status ${s}, priority ${p}, team ${t}`;
    }
  }
  server.commit(tx);
  return what;
}

// ---------------------------------------------------------------------------
// Running and checking.
// ---------------------------------------------------------------------------

let failures = 0;
const MAX_REPORTS = 8;

function fail(phase: string, seed: number, step: number, write: string, spec: Spec, who: string, got: unknown, want: unknown): void {
  failures++;
  if (failures > MAX_REPORTS) return;
  console.log(`\nFAIL ${phase} seed=${seed} step=${step} (${who})`);
  console.log(`  write: ${write}`);
  console.log(`  query: ${JSON.stringify(spec)}`);
  console.log(`  got:   ${JSON.stringify(got)}`);
  console.log(`  want:  ${JSON.stringify(want)}`);
}

async function settle(server: TripleServer): Promise<void> {
  await server.functions.idle();
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(check: () => boolean, ms = 400): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return check();
}

async function runPhase(phase: "open" | "ruled", seed: number, steps: number): Promise<{ checks: number }> {
  const r = rng(seed);
  // Odd seeds list owner first, even seeds teammate first.
  const built = makeApp(phase === "ruled", seed % 2 === 0);
  const query = makeQuery(built.app);
  // QUERIES_SQLITE=1: on SQLite, as in production, where caches keep what
  // the store's write journal says no write has touched.
  const storage = process.env.QUERIES_SQLITE ? new SqliteStorage(join(tmpdir(), `queries-${process.pid}-${phase}-${seed}.db`)) : undefined;
  const server = new TripleServer({ app: built.app, queries: defineRegistry({ [query.hash]: query }), ...(storage ? { storage } : {}) });
  const model: Model = { issues: new Map(), teams: new Map(), members: new Map(), users: new Map(), admins: new Set() };
  seedData(r, built, server, model, 40);

  const callers = phase === "open" ? ["$actor_1"] : ["$actor_1", "$actor_2", "$actor_3", "$actor_6"];
  const userOf = (actor: string) => [...model.users.entries()].find(([, u]) => u.actor === actor)?.[0];
  const visibleFor = (actor: string) => (_id: string, row: IssueRow) => {
    if (phase === "open") return true;
    if (model.admins.has(actor)) return true;
    const user = userOf(actor);
    if (row.owner !== undefined && row.owner === user) return true;
    const teammate = [...model.members.values()].some((m) => m.team === row.team && model.users.get(m.user)?.actor === actor);
    return teammate && row.status !== "draft";
  };
  const readableFor = (actor: string) => (_id: string, row: IssueRow, field: string) => {
    if (phase === "open" || field !== "notes") return true;
    return model.admins.has(actor) || (row.owner !== undefined && row.owner === userOf(actor));
  };
  const want = (actor: string, spec: Spec) => reference(model, spec, visibleFor(actor), readableFor(actor));

  const specs = Array.from({ length: 24 }, () => randomSpec(r));
  // Live watches, per caller, fed by the raw stream (whole results).
  const latest = new Map<string, unknown>();
  const keyOf = (actor: string, i: number) => `${actor}\u0000${i}`;
  // Two identical specs share one argsKey, so a key maps to every index using it.
  const argsKeys = new Map<string, number[]>();
  for (const actor of callers) {
    server.subscribe(actor, (message: StreamMessage) => {
      if (message.kind !== "fn") return;
      const update = message as { argsKey: string; result?: unknown };
      if (update.result === undefined) return;
      for (const i of argsKeys.get(`${actor}\u0000${update.argsKey}`) ?? []) latest.set(keyOf(actor, i), update.result);
    });
    for (let i = 0; i < specs.length; i++) {
      const out = await server.functions.watch({ kind: "fn", schema: built.app.schema.hash, hash: query.hash, args: { spec: specs[i] }, watch: true }, actor);
      const key = `${actor}\u0000${out.argsKey}`;
      argsKeys.set(key, [...(argsKeys.get(key) ?? []), i]);
      latest.set(keyOf(actor, i), out.result);
    }
  }

  // A real client over a WebSocket, for the first caller, watching a third of the queries.
  const port = 41_000 + Math.floor(Math.random() * 8_000);
  const listener = await listenTripleSockets(server, port);
  const client = new TripleClient({ app: built.app, transport: new WebSocketTransport(`ws://127.0.0.1:${port}/api/ws?actorId=${encodeURIComponent(callers[0]!)}`) });
  client.connect();
  const clientWatches = specs.map((spec, i) => (i % 3 === 0 ? { i, live: client.watch(query, { spec }) } : undefined)).filter((x) => x !== undefined);
  await Promise.all(clientWatches.map((watch) => watch!.live.ready));

  let checks = 0;
  const verify = async (step: number, write: string) => {
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      if (phase === "open") {
        const fresh = (await executeFunctionQuery({ query, args: { spec }, store: server.storage, schema: built.app.schema, limits: { maxReads: 1e9 } })).result;
        checks++;
        if (canonicalJson(fresh) !== canonicalJson(want(callers[0]!, spec))) fail(phase, seed, step, write, spec, "fresh run", fresh, want(callers[0]!, spec));
      }
      for (const actor of callers) {
        checks++;
        const expected = want(actor, spec);
        const got = latest.get(keyOf(actor, i));
        if (canonicalJson(got ?? null) !== canonicalJson(expected)) {
          fail(phase, seed, step, write, spec, `live watch, ${actor}`, got, expected);
          latest.set(keyOf(actor, i), expected);
        }
      }
    }
    for (const watch of clientWatches) {
      const spec = specs[watch!.i]!;
      const expected = canonicalJson(want(callers[0]!, spec));
      checks++;
      if (!(await waitFor(() => watch!.live.data !== undefined && canonicalJson(watch!.live.data) === expected))) {
        fail(phase, seed, step, write, spec, `client over WebSocket, ${watch!.live.status}`, watch!.live.data, JSON.parse(expected));
      }
    }
  };

  await verify(0, "initial data");
  for (let step = 1; step <= steps; step++) {
    const write = randomWrite(r, built, server, model, step);
    if (process.env.TRACE) console.log(`  ${phase} step ${step}: ${write}`);
    await settle(server);
    await verify(step, write);
    if (failures > MAX_REPORTS) break;
  }
  client.disconnect();
  await listener.close();
  return { checks };
}

const seeds = process.env.SEED ? [Number(process.env.SEED)] : [1, 2, 3];
const steps = Number(process.env.STEPS ?? 150);
let total = 0;
for (const seed of seeds) {
  for (const phase of ["open", "ruled"] as const) {
    const { checks } = await runPhase(phase, seed, steps);
    total += checks;
    console.log(`  ${phase} seed ${seed}: ${checks} checks`);
    if (failures > MAX_REPORTS) break;
  }
  if (failures > MAX_REPORTS) break;
}
if (failures > 0) {
  console.log(`\nqueries: ${failures} failures in ${total} checks`);
  process.exit(1);
}
console.log(`queries: all ${total} checks passed`);
process.exit(0);
