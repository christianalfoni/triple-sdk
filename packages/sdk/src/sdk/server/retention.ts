/**
 * SPEC §7.9 — which entities are on the sync stream, and which stay stored.
 *
 * A rule returns true when the entity is *active* and false when it is *stale*.
 * No rule means always active. Rules may consult another entity through
 * `ctx.isRetained` — a comment follows its issue. `ctx.daysAgo` is how a rule
 * reads the clock; `sweepRetention(now)` re-evaluates those.
 *
 * Retention is not a piece and not a route. A route has to be a pure projection
 * of an entity's own fields, and a time-based answer changes with no write, so
 * it cannot be an instance key and must not be baked into an immutable snapshot.
 * Pieces choose which entities belong to an instance. Retention is a send-time
 * filter over that set: one rule per entity type, shared by every piece.
 *
 * Retention never grants access. A stale entity is only *less* visible.
 */

import { materializeEntity, type RuntimeSelection } from "../shared/query.ts";
import { subjectEntityName, type Schema } from "../shared/schema.ts";
import type { Id, Readable } from "../shared/types.ts";

export type RetentionRow = { id: Id; [field: string]: unknown };

export type RetentionCtx = {
  /** The clock `sweepRetention` last set, or the server's current clock. */
  now: number;
  /** `now` minus `days` × 86_400_000. Calling it marks the entity type as time-based. */
  daysAgo(days: number): number;
  /**
   * Whether that subject is active. A ref (`comment.issue`) or a bare id.
   * Undefined is not active. A cycle is treated as active so evaluation ends.
   */
  isRetained(subject: { id: Id } | Id | null | undefined): boolean;
};

export type RetentionRule = (row: RetentionRow, ctx: RetentionCtx) => boolean;

export type Retention = {
  /** Entity registry name → rule. Absent names are always retained. */
  rules: ReadonlyMap<string, RetentionRule>;
};

/** Keys are the schema's entity names (`issue`, not a class). */
export function defineRetention<E extends Record<string, unknown>>(
  rules: { [K in keyof E]?: RetentionRule },
): Retention {
  const map = new Map<string, RetentionRule>();
  for (const [name, rule] of Object.entries(rules)) {
    if (rule) map.set(name, rule);
  }
  return { rules: map };
}

const DAY = 86_400_000;

/**
 * One pass over a store. Memoized, so a comment and its issue agree, and a
 * cycle cannot recurse. `clockTypes` collects entity names whose rule called
 * `daysAgo` — the sweep's later passes only revisit those.
 */
export class RetentionPass {
  readonly #memo = new Map<Id, boolean>();
  readonly #stack = new Set<Id>();
  readonly #selection = new Map<string, RuntimeSelection>();

  constructor(
    readonly store: Readable,
    readonly schema: Schema,
    readonly retention: Retention | undefined,
    readonly now: number,
    readonly clockTypes: Set<string>,
  ) {}

  isRetained(subject: Id | undefined): boolean {
    if (!subject) return false;
    const name = subjectEntityName(subject);
    const rule = this.retention?.rules.get(name);
    if (!rule) return true;
    const cached = this.#memo.get(subject);
    if (cached !== undefined) return cached;
    if (this.#stack.has(subject)) return true;
    if (this.store.match([subject, undefined, undefined]).length === 0) {
      this.#memo.set(subject, false);
      return false;
    }
    this.#stack.add(subject);
    let sawClock = false;
    const row = materializeEntity(this.store, this.schema, subject, this.#fields(name)) as RetentionRow;
    const answer =
      rule(row, {
        now: this.now,
        daysAgo: (days) => {
          sawClock = true;
          return this.now - days * DAY;
        },
        isRetained: (ref) => this.isRetained(typeof ref === "string" ? ref : ref?.id),
      }) === true;
    this.#stack.delete(subject);
    this.#memo.set(subject, answer);
    if (sawClock) this.clockTypes.add(name);
    return answer;
  }

  #fields(entity: string): RuntimeSelection {
    let selection = this.#selection.get(entity);
    if (selection) return selection;
    selection = {};
    const prefix = `${entity}/`;
    for (const predicate of Object.keys(this.schema)) {
      if (predicate.startsWith(prefix)) selection[predicate] = true;
    }
    this.#selection.set(entity, selection);
    return selection;
  }
}

/** Subjects of ruled entities that hold a ref to `target`, in this store. */
export function subjectsPointingAt(store: Readable, schema: Schema, ruled: ReadonlySet<string>, target: Id): Id[] {
  const out: Id[] = [];
  for (const [predicate, field] of Object.entries(schema)) {
    const types = Array.isArray(field.type) ? field.type : [field.type];
    if (!types.includes("ref")) continue;
    for (const [subject] of store.match([undefined, predicate, { id: target }])) {
      if (ruled.has(subjectEntityName(subject))) out.push(subject);
    }
  }
  return out;
}
