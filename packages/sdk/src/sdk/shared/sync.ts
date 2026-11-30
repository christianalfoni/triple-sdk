/**
 * SPEC §7.8 — sync queries.
 *
 * The database stays facts plus one append-only log. What a connection
 * receives is a set of named queries, written like `Query.from().where()`:
 *
 *   const teamIssues = Sync.from(Issue)
 *     .include(Comment, "issue")
 *     .freshWhile("status", ["open", "in_progress"])
 *     .freshFor("updatedAt", "30d");
 *
 *   const latest = Sync.from(Issue)
 *     .orderBy("rank", "desc")
 *     .limit(50);
 *
 *   const sync = Sync.build({ teamIssues, latest });
 *
 * There is no snapshot and no key. Each query has a version cursor. The
 * server answers with a diff since that cursor, or a reset of the current
 * result when the cursor is unknown or older than the log floor. `.limit()`
 * is a window: rows that fall out are removals. Freshness rules are how a
 * query stays small — a row is on the stream while ANY rule holds, and a
 * stale row leaves as a removal. The facts stay in the store, so
 * `client.query` can still read them. Access rules live on the model
 * (`Schema.from().access()`), and the server applies them as a filter on
 * these results.
 */

import type { ValueOfField } from "./query.ts";
import {
  entityName,
  FieldBuilder,
  type EntityDef,
  type FieldKey,
  type RefTo,
  type SyncContract,
} from "./schema.ts";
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
  | { field: string; anyOf: readonly Value[] };

export type IncludeClause = { entity: EntityDef; ref: string };

export type SyncOrder = { field: string; direction: "asc" | "desc" };

/** `"30d"`, `"12h"`, `"45m"`, `"10s"`. A positive integer and one unit. */
export type Duration = `${number}d` | `${number}h` | `${number}m` | `${number}s`;

/**
 * Send-time freshness for one sync query. Several rules are OR: a row stays
 * on the stream while any of them holds. This is the query-scoped form of
 * retention — same clock, same "hidden, not deleted" answer.
 */
export type FreshRule =
  | { kind: "while"; field: string; values: readonly Value[] }
  | { kind: "for"; field: string; ms: number };

export type SyncQuerySpec = {
  name: string;
  entity: EntityDef;
  wheres: readonly WhereClause[];
  includes: readonly IncludeClause[];
  fresh: readonly FreshRule[];
  order?: SyncOrder;
  /** Window size, in root rows. Requires `order`. Rows that fall out are removals. */
  limit?: number;
};

type OrderKey<E> = {
  [K in keyof E]-?: E[K] extends FieldBuilder<
    "string" | "number" | "boolean",
    false,
    boolean,
    unknown
  >
    ? K
    : never;
}[keyof E] &
  string;

/** A single number: the shape that can hold a timestamp. */
type TimeKey<E> = {
  [K in keyof E]-?: E[K] extends FieldBuilder<"number", false, boolean, unknown> ? K : never;
}[keyof E] &
  string;

/** What `Sync.build` accepts. Methods stay on the class; this is only the shape. */
export interface SyncQuery {
  toSpec(name: string): SyncQuerySpec;
}

type BuilderState<E extends EntityDef> = {
  entity: E;
  wheres: readonly WhereClause[];
  includes: readonly IncludeClause[];
  fresh: readonly FreshRule[];
  order?: SyncOrder;
  limit?: number;
};

/**
 * One sync query in progress. Immutable: each call returns a new builder.
 * Freshness rules are optional. With none, every row that passes `where`,
 * access, and retention is synced.
 */
export class SyncBuilder<E extends EntityDef, I extends readonly EntityDef[] = []> implements SyncQuery {
  private readonly state: BuilderState<E>;

  constructor(state: BuilderState<E>) {
    this.state = state;
  }

  /**
   * Keep roots whose field equals this value, or — given an array — any of
   * them. Chained wheres are ANDs. A literal filter, not a partition.
   */
  where<K extends FieldKey<E>>(
    field: K,
    value: ValueOfField<E[K]> | readonly ValueOfField<E[K]>[],
  ): SyncBuilder<E, I> {
    const clause: WhereClause = Array.isArray(value)
      ? { field, anyOf: value as readonly Value[] }
      : { field, value: value as Value };
    return new SyncBuilder({ ...this.state, wheres: [...this.state.wheres, clause] });
  }

  /**
   * Rows that travel with each root. `ref` is a single ref on `entity`
   * pointing at this query's root — `include(Comment, "issue")`.
   */
  include<F extends EntityDef>(entity: F, ref: RefTo<F, E>): SyncBuilder<E, [...I, F]> {
    const builder = (entity as EntityDef)[ref as string];
    if (!(builder instanceof FieldBuilder)) {
      throw new Error(`include() ref "${String(ref)}" is not a field.`);
    }
    return new SyncBuilder<E, [...I, F]>({
      ...this.state,
      includes: [...this.state.includes, { entity, ref: ref as string }],
    });
  }

  /**
   * Total order for `.limit()`. Missing values sort last. Ties break on id,
   * so a row that falls out of the window is a determined removal.
   */
  orderBy<K extends OrderKey<E>>(field: K, direction: "asc" | "desc" = "asc"): SyncBuilder<E, I> {
    return new SyncBuilder({ ...this.state, order: { field, direction } });
  }

  /**
   * Window of this many root rows, after access, retention, and freshness.
   * The row that falls off the end is removed from the connection. A window
   * is truncation by design. Requires `.orderBy()`.
   */
  limit(count: number): SyncBuilder<E, I> {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error("limit() wants a positive integer — the window size.");
    }
    return new SyncBuilder({ ...this.state, limit: count });
  }

  /**
   * Fresh while this field holds one of these values. Several freshness
   * rules are OR — `.freshWhile("status", ["open", "in_progress"])` together
   * with `.freshFor(...)` keeps a row when either holds. A state change that
   * fails every rule removes the row and its included rows.
   */
  freshWhile<K extends FieldKey<E>>(
    field: K,
    value: ValueOfField<E[K]> | readonly ValueOfField<E[K]>[],
  ): SyncBuilder<E, I> {
    const values = (Array.isArray(value) ? value : [value]) as readonly Value[];
    if (values.length === 0) {
      throw new Error("freshWhile() needs at least one value.");
    }
    return new SyncBuilder({
      ...this.state,
      fresh: [...this.state.fresh, { kind: "while", field, values }],
    });
  }

  /**
   * Fresh while this timestamp is within the duration of the retention
   * clock. `"30d"`, `"12h"`, `"45m"`, `"10s"`. The field is a number of
   * milliseconds, the same unit as `sweepRetention(now)`. Time passing with
   * no write is enough: the sweep removes the row, and a later timestamp
   * brings it back.
   */
  freshFor<K extends TimeKey<E>>(field: K, duration: Duration): SyncBuilder<E, I> {
    return new SyncBuilder({
      ...this.state,
      fresh: [...this.state.fresh, { kind: "for", field, ms: durationMs(duration) }],
    });
  }

  /** @internal */
  toSpec(name: string): SyncQuerySpec {
    if (this.state.limit !== undefined && !this.state.order) {
      throw new Error(
        `Sync query "${name}" uses .limit() without .orderBy(). ` +
          `A window needs an order so the row that falls out is well-defined.`,
      );
    }
    return {
      name,
      entity: this.state.entity,
      wheres: this.state.wheres,
      includes: this.state.includes,
      fresh: this.state.fresh,
      ...(this.state.order ? { order: this.state.order } : {}),
      ...(this.state.limit !== undefined ? { limit: this.state.limit } : {}),
    };
  }
}

const DURATION_UNIT: Record<"d" | "h" | "m" | "s", number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1000,
};

/** `"30d"` → milliseconds. Rejects zero, bare numbers, and unknown units. */
export function durationMs(duration: string): number {
  const match = /^(\d+)(d|h|m|s)$/.exec(duration);
  if (!match) {
    throw new Error(
      `A duration looks like "30d", "12h", "45m", or "10s". Got ${JSON.stringify(duration)}.`,
    );
  }
  const count = Number(match[1]);
  const unit = match[2] as "d" | "h" | "m" | "s";
  if (count < 1) throw new Error(`A duration must be at least 1. Got ${JSON.stringify(duration)}.`);
  return count * DURATION_UNIT[unit];
}

type ModelsOf<F> = F extends SyncBuilder<infer E, infer I> ? E | I[number] : never;

/**
 * The assembled sync definition. Pass it to `new TripleServer({ sync })` and
 * to `new TripleClient({ sync })`. `.retain()` is a send-time filter: it does
 * not delete facts, and the clock can change the answer without a write.
 */
export class SyncSchema<M extends EntityDef = EntityDef> implements SyncContract<M> {
  /** Type-level brand. The client store reads this to infer entity types. */
  declare readonly __syncModels?: M;

  constructor(
    readonly queries: readonly SyncQuerySpec[],
    readonly retention: Retention | undefined,
  ) {}

  /**
   * Drop entities from the stream when the rule returns false. Keys are
   * entity names (`issue`, not a class). A comment can follow its issue with
   * `ctx.isRetained`. Applied before the window, so `.limit(50)` is the
   * latest 50 that are still retained, and a sweep can pull the next row in.
   */
  retain(rules: { [entity: string]: RetentionRule | undefined }): SyncSchema<M> {
    const map = new Map<string, RetentionRule>();
    for (const [name, rule] of Object.entries(rules)) if (rule) map.set(name, rule);
    return new SyncSchema<M>(this.queries, { rules: map });
  }
}

export const Sync = {
  /** Start one sync query, the way `Query.from` starts one read. */
  from<E extends EntityDef>(entity: E): SyncBuilder<E, []> {
    return new SyncBuilder({
      entity,
      wheres: [],
      includes: [],
      fresh: [],
    });
  },

  /**
   * Name the queries. The key is the query's name, stated once — the same
   * rule as `Schema.build`. Register entities with `Schema.build` first, so
   * each has its name.
   */
  build<S extends Record<string, SyncQuery>>(
    queries: S,
  ): SyncSchema<ModelsOf<S[keyof S]>> {
    const specs: SyncQuerySpec[] = [];
    for (const [name, builder] of Object.entries(queries)) {
      if (!(builder instanceof SyncBuilder)) {
        throw new Error(`"${name}" is not a Sync query. Start it with Sync.from(...).`);
      }
      const spec = builder.toSpec(name);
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
    return new SyncSchema<ModelsOf<S[keyof S]>>(specs, undefined);
  },
};
