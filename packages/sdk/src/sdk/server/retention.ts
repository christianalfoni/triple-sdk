/**
 * SPEC §7.8 — which entities are on the sync stream, and which stay stored.
 *
 * A rule returns true when the entity is sent and false when it is hidden.
 * No rule means always sent. Rules may consult another entity through
 * `ctx.isRetained`. `ctx.daysAgo` is how a rule reads the clock;
 * `sweepRetention(now)` re-evaluates those.
 *
 * Retention is not part of the query's `where`. It runs before the window,
 * so a limited query stays full of rows that are still retained, and a sweep
 * can pull the next row in when one ages out. It never grants access. A
 * hidden entity is only less visible. The facts stay in the store.
 */

import { materializeEntity, type RuntimeSelection } from "../shared/query.ts";
import { subjectEntityName, type Schema } from "../shared/schema.ts";
import type { Retention, RetentionCtx, SyncRow } from "../shared/sync.ts";
import type { Id, Readable } from "../shared/types.ts";

const DAY = 86_400_000;

/**
 * One pass over a store. Memoized, so a comment and its issue agree, and a
 * cycle cannot recurse.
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
    const row = materializeEntity(this.store, this.schema, subject, this.#fields(name)) as SyncRow;
    const answer = rule(row, this.#ctx()) === true;
    this.#stack.delete(subject);
    this.#memo.set(subject, answer);
    return answer;
  }

  #ctx(): RetentionCtx {
    return {
      now: this.now,
      daysAgo: (days) => this.now - days * DAY,
      isRetained: (ref) => this.isRetained(typeof ref === "string" ? ref : ref?.id),
    };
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
