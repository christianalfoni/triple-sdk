/**
 * SPEC §7.8 — sync queries.
 *
 * The database stays facts plus one append-only log. What a connection
 * receives is a set of named queries, written like `Query.from().where()`:
 *
 *   const teamIssues = Sync.from(Issue)
 *     .include(Comment, "issue")
 *     .where("team", { id: teamId });
 *
 *   const latest = Sync.from(Issue).orderBy("updatedAt", "desc").limit(50);
 *
 *   const sync = Sync.build({ teamIssues, latest });
 *   const client = new TripleClient({ schema, transport, sync });
 *
 * The client sends these queries on connect. The server has no copy of them.
 * It intersects each one with the model's access and relevance, so a client
 * can only narrow. There is no snapshot and no key. Each query has a version
 * cursor. The server answers with a diff since that cursor, or a reset when
 * the cursor is unknown or older than the log floor. `.limit()` is a window:
 * rows that fall out are removals.
 */

import { Query, QueryBuilder } from "./query.ts";
import {
  entityName,
  predicateOf,
  type EntityDef,
  type SyncContract,
} from "./schema.ts";
import type { SyncSubscribe, SyncWireQuery } from "./protocol.ts";
import type { Value } from "./types.ts";

export type SyncRow = { id: string; [field: string]: unknown };

export type RetentionCtx = {
  /** The clock `sweepRetention` last set. */
  now: number;
  /** `now` minus `days` × 86_400_000. Calling it marks the rule as time-based. */
  daysAgo(days: number): number;
  /**
   * Whether that subject is still on the stream. A ref (`comment.issue`) or
   * a bare id. Undefined is not retained. A cycle is treated as retained.
   */
  isRetained(subject: { id: string } | string | null | undefined): boolean;
};

export type RetentionRule = (row: SyncRow, ctx: RetentionCtx) => boolean;

export type Retention = {
  rules: ReadonlyMap<string, RetentionRule>;
};

export type WhereClause =
  | { field: string; value: Value }
  | { field: string; anyOf: readonly Value[] }
  | { field: string; withinMs: number };

export type IncludeClause = { entity: EntityDef; ref: string };

export type SyncOrder = { field: string; direction: "asc" | "desc" };

export type SyncQuerySpec = {
  name: string;
  entity: EntityDef;
  wheres: readonly WhereClause[];
  includes: readonly IncludeClause[];
  order?: SyncOrder;
  /** Window size, in root rows. Requires `order`. Rows that fall out are removals. */
  limit?: number;
};

/** What `Sync.build` accepts: a `Query.from` chain, checked by its one method. */
export interface SyncQuery {
  toSyncSpec(name: string): SyncQuerySpec;
}

type ModelsOf<F> = F extends QueryBuilder<infer E, any, any, infer I> ? E | I[number] : never;

/** The fields coverage reads. A method-bearing builder is not used as a constraint. */
type CoverQuery = {
  entity: EntityDef;
  constraints: readonly any[];
  window: { order?: { predicate: string; direction: "asc" | "desc" }; limit?: number };
  syncIncludes: readonly { entity: EntityDef; ref: string }[];
};

/**
 * The client's sync definition. Pass it to `new TripleClient({ sync })`.
 * The server does not take one — the client sends these queries on connect.
 */
export class SyncSchema<M extends EntityDef = EntityDef> implements SyncContract<M> {
  /** Type-level brand. The client store reads this to infer entity types. */
  declare readonly __syncModels?: M;

  constructor(readonly queries: readonly SyncQuerySpec[]) {}
}

/**
 * The subscribe payload: every query, its cursor, and the client's schema
 * hash. Field names are strings. The server checks them against its schema.
 */
export function toSyncSubscribe(
  sync: SyncSchema,
  schemaHash: string,
  cursors: Readonly<Record<string, number | null>> = {},
  stamps: Readonly<Record<string, number>> = {},
): SyncSubscribe {
  return {
    schema: schemaHash,
    queries: sync.queries.map((spec): SyncWireQuery => ({
      name: spec.name,
      entity: entityName(spec.entity),
      where: spec.wheres.map((clause) =>
        "withinMs" in clause
          ? { field: clause.field, withinMs: clause.withinMs }
          : "anyOf" in clause
            ? { field: clause.field, anyOf: [...clause.anyOf] }
            : { field: clause.field, value: clause.value },
      ),
      include: spec.includes.map((include) => ({
        entity: entityName(include.entity),
        ref: include.ref,
      })),
      ...(spec.order ? { order: spec.order } : {}),
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
      cursor: cursors[spec.name] ?? null,
      ...(stamps[spec.name] !== undefined ? { stamp: stamps[spec.name] } : {}),
    })),
  };
}

export const Sync = {
  /**
   * @deprecated Use `Query.from`. A sync is a set of queries, not a second builder.
   */
  from: Query.from,

  /**
   * Name the queries this client keeps up to date. Each value is a
   * `Query.from(...)` chain. The key is the query's name, stated once.
   * Register entities with `Schema.build` first, so each has its name.
   */
  build<S extends Record<string, SyncQuery>>(
    queries: S,
  ): SyncSchema<ModelsOf<S[keyof S]>> {
    const specs: SyncQuerySpec[] = [];
    for (const [name, builder] of Object.entries(queries)) {
      if (!builder || typeof builder.toSyncSpec !== "function") {
        throw new Error(`"${name}" is not a query. Start it with Query.from(...).`);
      }
      const spec = builder.toSyncSpec(name);
      try {
        entityName(spec.entity);
      } catch {
        throw new Error(
          `Sync query "${name}" uses an entity with no name. ` +
            `Schema.build({ ... }) must register it before Sync.build.`,
        );
      }
      for (const include of spec.includes) {
        try {
          entityName(include.entity);
        } catch {
          throw new Error(
            `Sync query "${name}" includes an entity with no name. Register it in Schema.build.`,
          );
        }
      }
      specs.push(spec);
    }
    return new SyncSchema<ModelsOf<S[keyof S]>>(specs);
  },
};

/**
 * A local query is covered when some synced query is the same shape, or a
 * wider one: the local query adds where clauses, uses a shorter rolling
 * window, asks for fewer included entities, or a smaller limit in the same
 * order. `whereEither` cannot be proved to be a narrowing.
 */
export function queryCovered(specs: readonly SyncQuerySpec[], query: CoverQuery): boolean {
  return specs.some((spec) => specCovers(spec, query));
}

function specCovers(spec: SyncQuerySpec, query: CoverQuery): boolean {
  if (entityName(spec.entity) !== entityName(query.entity)) return false;
  for (const included of query.syncIncludes) {
    const found = spec.includes.some(
      (item) => entityName(item.entity) === entityName(included.entity) && item.ref === included.ref,
    );
    if (!found) return false;
  }
  for (const clause of spec.wheres) {
    if (!clauseImplied(spec, clause, query)) return false;
  }
  for (const constraint of query.constraints) {
    if ("either" in constraint || "parent" in constraint) return false;
  }
  if (spec.limit === undefined) return true;
  const limit = query.window.limit;
  const order = query.window.order;
  if (limit === undefined || !spec.order || !order) return false;
  if (predicateOf(spec.entity, spec.order.field) !== order.predicate) return false;
  if (spec.order.direction !== order.direction) return false;
  return limit <= spec.limit;
}

function clauseImplied(spec: SyncQuerySpec, clause: WhereClause, query: CoverQuery): boolean {
  const predicate = predicateOf(spec.entity, clause.field);
  if ("withinMs" in clause) {
    const match = query.constraints.find(
      (constraint) => "withinMs" in constraint && constraint.predicate === predicate,
    );
    return match !== undefined && "withinMs" in match && match.withinMs <= clause.withinMs;
  }
  const allowed = "anyOf" in clause ? clause.anyOf : [clause.value];
  const match = query.constraints.find(
    (constraint) =>
      "predicate" in constraint &&
      constraint.predicate === predicate &&
      ("value" in constraint || "anyOf" in constraint) &&
      !("withinMs" in constraint) &&
      !("not" in constraint) &&
      !("range" in constraint) &&
      !("absent" in constraint) &&
      !("parent" in constraint),
  );
  if (!match || !("predicate" in match)) return false;
  const asked = "anyOf" in match ? match.anyOf : "value" in match ? [match.value] : [];
  return asked.every((value: unknown) => allowed.some((item) => JSON.stringify(item) === JSON.stringify(value)));
}
