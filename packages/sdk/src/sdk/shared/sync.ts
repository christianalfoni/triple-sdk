/**
 * Lifted queries — main's sync, plus a declaration of what stays local.
 *
 * Main streams every fact an actor may read, and every query runs against that
 * cache. Here the app names, once, the queries that should always be local.
 * The server still has one log, still filters each subscriber by access, and
 * still speaks in cursors. A second filter keeps a fact only when it also
 * matches one of those queries: the root, an included child, or a row moving
 * into or out of an orderBy+limit window.
 *
 *   const teamIssues = Query.from(Issue).where("team", team).include(Comment, "issue");
 *   const myIssues = Query.from(Issue).where("owner", me);
 *   const client = new TripleClient({
 *     schema,
 *     transport,
 *     sync: Sync.build({ teamIssues, myIssues }),
 *   });
 *
 *   client.read(teamIssues.select({ title: true })); // local, live
 *   client.isCovered(q);                             // that query, or a narrowing
 *   await client.query(someOtherQuery);              // one-off, not stored
 *
 * There is no relevance rule, no shared evaluation across actors, no topic
 * index, and no incremental view. Each subscriber re-runs its own queries.
 * That is the whole mechanism; the things it will need later are named in the
 * pull request, next to the benchmark that says whether it needs them yet.
 */

import {
  collectPayloadTriples,
  payloadSubjects,
  toPayload,
  type Constraint,
  type QueryBuilder,
  type QueryInclude,
  type QueryPayload,
  type ReadFilter,
  type RuntimeSelection,
} from "./query.ts";
import { entityName, predicateOf, type EntityDef, type Field, type Schema } from "./schema.ts";
import type { Delta, Readable, Triple, Value } from "./types.ts";
import { tripleKey } from "./value.ts";

/** A client may name this many sync queries, each with this many includes. */
export const SYNC_QUERY_CAP = 32;
export const SYNC_INCLUDE_CAP = 8;

/**
 * Past this many log entries, a reconnecting sync client is sent the current
 * results instead of a replay. Replaying folds the store once per entry.
 */
export const SYNC_REPLAY_LIMIT = 32;

const VISIBLE: ReadFilter = () => true;

/** One sync query, ready to run: whole-entity selection, includes beside it. */
export type SyncPlan = {
  payload: QueryPayload;
  includes: readonly { predicate: string }[];
};

export type SyncWireInclude = { entity: string; ref: string };

/** What crosses the wire on subscribe. Field names, not a second builder. */
export type SyncWireQuery = {
  name: string;
  entity: string;
  payload: QueryPayload;
  include?: SyncWireInclude[];
};

export type SyncSubscribe = {
  queries: SyncWireQuery[];
};

/**
 * Thrown by `read` / `watch` when the query is not a synced query and not a
 * narrowing of one. The rows are not local; `client.query` asks the server
 * once and does not keep the answer.
 */
export class UncoveredQueryError extends Error {
  constructor() {
    super(
      "This query is not covered by the synced queries, so it is not available locally. Use client.query() for a one-off server read.",
    );
    this.name = "UncoveredQueryError";
  }
}

// The sync set mixes entities, so the builders are held untyped. Coverage
// reads the fields; it does not call the query.
type AnyQuery = QueryBuilder<any, any, any>;

type NamedQuery = { name: string; query: AnyQuery };

/**
 * The queries this client keeps. Built once, handed to `TripleClient`.
 * The server never imports it — the client sends {@link toSyncSubscribe}.
 */
export class SyncSchema {
  readonly queries: readonly NamedQuery[];
  /** Plans the client uses to know which cached triples still belong. */
  readonly plans: readonly SyncPlan[];

  constructor(queries: readonly NamedQuery[]) {
    this.queries = queries;
    this.plans = queries.map((entry) => planOf(entry.query));
  }
}

export const Sync = {
  /**
   * Name the queries that should always be available locally. Each value is a
   * `Query.from(...)` chain. The key is the query's name, stated once.
   * `Schema.build` must have registered every entity first.
   */
  build(queries: Record<string, AnyQuery>): SyncSchema {
    const named: NamedQuery[] = [];
    for (const [name, query] of Object.entries(queries)) {
      if (query == null || typeof query.entity !== "object") {
        throw new Error(`"${name}" is not a query. Start it with Query.from(...).`);
      }
      const builder = query;
      try {
        entityName(builder.entity);
      } catch {
        throw new Error(
          `Sync query "${name}" uses an entity with no name. Schema.build({ ... }) must register it first.`,
        );
      }
      for (const include of builder.includes) {
        try {
          entityName(include.entity);
        } catch {
          throw new Error(
            `Sync query "${name}" includes an entity with no name. Register it in Schema.build.`,
          );
        }
      }
      named.push({ name, query: builder });
    }
    if (named.length === 0) throw new Error("Sync.build needs at least one query.");
    if (named.length > SYNC_QUERY_CAP) {
      throw new Error(`Sync.build accepts at most ${SYNC_QUERY_CAP} queries.`);
    }
    return new SyncSchema(named);
  },
};

/** The subscribe body: every query, with a whole-entity selection. */
export function toSyncSubscribe(sync: SyncSchema): SyncSubscribe {
  return {
    queries: sync.queries.map((entry) => ({
      name: entry.name,
      entity: entityName(entry.query.entity),
      payload: planOf(entry.query).payload,
      include: entry.query.includes.map((include) => ({
        entity: entityName(include.entity),
        ref: include.ref,
      })),
    })),
  };
}

function planOf(query: AnyQuery): SyncPlan {
  const payload: QueryPayload = {
    ...toPayload(query),
    selection: wholeSelection(query.entity),
    subqueries: undefined,
  };
  return {
    payload,
    includes: query.includes.map((include: QueryInclude) => ({
      predicate: predicateOf(include.entity, include.ref),
    })),
  };
}

function wholeSelection(entity: EntityDef): RuntimeSelection {
  const selection: RuntimeSelection = {};
  for (const field of Object.keys(entity)) {
    selection[predicateOf(entity, field)] = true;
  }
  return selection;
}

/**
 * A local query is covered when some synced query is the same shape or a
 * wider one. Narrowing means: extra constraints, a subset of includes, a
 * `whereId` pin, or a smaller limit in the same order. Dropping a constraint
 * is not a narrowing. A later page (`.after`) is not covered by a window —
 * those rows were never shipped. A query rooted at an included entity is not
 * covered either; include only travels with the root.
 */
export function queryCovered(sync: SyncSchema, query: AnyQuery): boolean {
  return sync.queries.some((entry) => specCovers(entry.query, query));
}

function specCovers(spec: AnyQuery, query: AnyQuery): boolean {
  if (entityName(spec.entity) !== entityName(query.entity)) return false;
  if (spec.subject !== undefined && query.subject !== spec.subject) return false;
  for (const include of query.includes) {
    const found = spec.includes.some(
      (item) => entityName(item.entity) === entityName(include.entity) && item.ref === include.ref,
    );
    if (!found) return false;
  }
  for (const constraint of spec.constraints) {
    if (!constraintImplied(constraint, query.constraints)) return false;
  }
  // A window holds only its page. A later page, or a larger limit, is not local.
  if (query.window.after !== undefined && spec.window.limit !== undefined) return false;
  if (spec.window.limit === undefined) return true;
  const limit = query.window.limit;
  const order = query.window.order;
  const specOrder = spec.window.order;
  if (limit === undefined || specOrder === undefined || order === undefined) return false;
  if (specOrder.predicate !== order.predicate || specOrder.direction !== order.direction) return false;
  return limit <= spec.window.limit;
}

function constraintImplied(spec: Constraint, local: readonly Constraint[]): boolean {
  if ("either" in spec) {
    return local.some((constraint) => "either" in constraint && JSON.stringify(constraint) === JSON.stringify(spec));
  }
  if ("value" in spec) {
    return local.some((constraint) => {
      if (!("predicate" in constraint) || constraint.predicate !== spec.predicate) return false;
      if ("value" in constraint) return sameValue(constraint.value, spec.value);
      if ("anyOf" in constraint) {
        return constraint.anyOf.length === 1 && sameValue(constraint.anyOf[0], spec.value);
      }
      return false;
    });
  }
  if ("anyOf" in spec) {
    return local.some((constraint) => {
      if (!("predicate" in constraint) || constraint.predicate !== spec.predicate) return false;
      if ("value" in constraint) return spec.anyOf.some((value) => sameValue(value, constraint.value));
      if ("anyOf" in constraint) {
        return constraint.anyOf.every((value) => spec.anyOf.some((allowed) => sameValue(allowed, value)));
      }
      return false;
    });
  }
  return local.some((constraint) => JSON.stringify(constraint) === JSON.stringify(spec));
}

function sameValue(a: Value | undefined, b: Value | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Every triple the plans currently hold: the roots (access-filtered, windowed)
 * and the included rows that point at those roots.
 */
export function collectSyncTriples(
  store: Readable,
  plans: readonly SyncPlan[],
  canRead: ReadFilter = VISIBLE,
): Triple[] {
  const kept = new Map<string, Triple>();
  const keep = (triple: Triple) => kept.set(tripleKey(triple), triple);
  for (const plan of plans) {
    for (const triple of collectPayloadTriples(store, plan.payload, canRead)) keep(triple);
    if (plan.includes.length === 0) continue;
    const roots = payloadSubjects(store, plan.payload, canRead);
    for (const include of plan.includes) {
      for (const root of roots) {
        for (const refTriple of store.match([undefined, include.predicate, { id: root }])) {
          if (!canRead(refTriple)) continue;
          for (const triple of store.match([refTriple[0], undefined, undefined])) {
            if (canRead(triple)) keep(triple);
          }
        }
      }
    }
  }
  return [...kept.values()];
}

/** Triples gained and lost between two sync results. The window's backfill lives here. */
export function tripleDelta(before: readonly Triple[], after: readonly Triple[]): Delta {
  const prior = new Map(before.map((triple) => [tripleKey(triple), triple] as const));
  const next = new Map(after.map((triple) => [tripleKey(triple), triple] as const));
  const added: Triple[] = [];
  const removed: Triple[] = [];
  for (const [key, triple] of next) if (!prior.has(key)) added.push(triple);
  for (const [key, triple] of prior) if (!next.has(key)) removed.push(triple);
  return { added, removed };
}

/**
 * Turn a subscribe body into plans. Throws on a shape the schema cannot run;
 * the connection is refused rather than streaming a guess.
 */
export function compileSync(schema: Schema, message: SyncSubscribe): {
  plans: SyncPlan[];
  fingerprint: string;
} {
  if (!message || !Array.isArray(message.queries)) {
    throw new Error("A sync subscribe needs { queries: [...] }.");
  }
  if (message.queries.length === 0) throw new Error("A sync subscribe needs at least one query.");
  if (message.queries.length > SYNC_QUERY_CAP) {
    throw new Error(`A sync subscribe accepts at most ${SYNC_QUERY_CAP} queries.`);
  }
  const plans: SyncPlan[] = [];
  for (const query of message.queries) {
    if (!query.entity || !Object.keys(schema).some((predicate) => predicate.startsWith(`${query.entity}/`))) {
      throw new Error(`Unknown entity "${query.entity}".`);
    }
    if (!query.payload || !Array.isArray(query.payload.constraints)) {
      throw new Error(`Sync query "${query.name}" has no payload.`);
    }
    assertKnown(schema, query.payload);
    const includes = (query.include ?? []).map((include) => {
      const predicate = `${include.entity}/${include.ref}`;
      const field = schema[predicate];
      if (!field || !isRefField(field)) {
        throw new Error(`"${include.entity}.${include.ref}" is not a ref.`);
      }
      return { predicate };
    });
    if (includes.length > SYNC_INCLUDE_CAP) {
      throw new Error(`Sync query "${query.name}" has more than ${SYNC_INCLUDE_CAP} includes.`);
    }
    const selection: RuntimeSelection = {};
    const prefix = `${query.entity}/`;
    for (const predicate of Object.keys(schema)) {
      if (predicate.startsWith(prefix)) selection[predicate] = true;
    }
    plans.push({
      payload: {
        ...query.payload,
        selection,
        subqueries: undefined,
      },
      includes,
    });
  }
  const fingerprint = JSON.stringify(
    plans.map((plan) => ({
      constraints: plan.payload.constraints,
      all: plan.payload.all,
      subject: plan.payload.subject,
      order: plan.payload.order,
      limit: plan.payload.limit,
      includes: plan.includes,
    })),
  );
  return { plans, fingerprint };
}

function isRefField(field: Field): boolean {
  return field.type === "ref" || (Array.isArray(field.type) && field.type.includes("ref"));
}

function assertKnown(schema: Schema, payload: QueryPayload): void {
  const walk = (constraints: readonly Constraint[]): void => {
    for (const constraint of constraints) {
      if ("either" in constraint) {
        for (const branch of constraint.either) walk(branch);
        continue;
      }
      if ("parent" in constraint) {
        throw new Error("A sync query cannot carry a correlated constraint.");
      }
      if (!(constraint.predicate in schema)) {
        throw new Error(`Unknown predicate "${constraint.predicate}".`);
      }
    }
  };
  walk(payload.constraints);
  for (const predicate of payload.all ?? []) {
    if (!(predicate in schema)) throw new Error(`Unknown predicate "${predicate}".`);
  }
  if (payload.order && !(payload.order.predicate in schema)) {
    throw new Error(`Unknown predicate "${payload.order.predicate}".`);
  }
  if (payload.subqueries && payload.subqueries.length > 0) {
    throw new Error("A sync query cannot carry subqueries — use include().");
  }
}
