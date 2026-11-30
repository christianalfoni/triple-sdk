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

import type { ValueOfField } from "./query.ts";
import {
  entityName,
  FieldBuilder,
  type EntityDef,
  type FieldKey,
  type RefTo,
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
  | { field: string; anyOf: readonly Value[] };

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

/** What `Sync.build` accepts. Methods stay on the class; this is only the shape. */
export interface SyncQuery {
  toSpec(name: string): SyncQuerySpec;
}

type BuilderState<E extends EntityDef> = {
  entity: E;
  wheres: readonly WhereClause[];
  includes: readonly IncludeClause[];
  order?: SyncOrder;
  limit?: number;
};

/**
 * One sync query in progress. Immutable: each call returns a new builder.
 * This says what the client wants to see. Access and relevance on the model
 * still apply — a where can narrow them and cannot turn them off.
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
   * Window of this many root rows, after access, retention, and relevance.
   * The row that falls off the end is removed from the connection. A window
   * is truncation by design. Requires `.orderBy()`.
   */
  limit(count: number): SyncBuilder<E, I> {
    if (!Number.isInteger(count) || count < 1) {
      throw new Error("limit() wants a positive integer — the window size.");
    }
    return new SyncBuilder({ ...this.state, limit: count });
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
      ...(this.state.order ? { order: this.state.order } : {}),
      ...(this.state.limit !== undefined ? { limit: this.state.limit } : {}),
    };
  }
}

type ModelsOf<F> = F extends SyncBuilder<infer E, infer I> ? E | I[number] : never;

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
        "anyOf" in clause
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
  /** Start one sync query, the way `Query.from` starts one read. */
  from<E extends EntityDef>(entity: E): SyncBuilder<E, []> {
    return new SyncBuilder({
      entity,
      wheres: [],
      includes: [],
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
    return new SyncSchema<ModelsOf<S[keyof S]>>(specs);
  },
};
