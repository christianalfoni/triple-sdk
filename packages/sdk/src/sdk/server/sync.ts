/**
 * SPEC §7.8 — snapshotless sync.
 *
 * A connection subscribes to the named queries in a `SyncSchema`. For each
 * one the server keeps the triple set it last sent and, on every commit,
 * evaluates the query again for that actor.
 *
 * Evaluation order: where → access → retention → freshness → order → limit →
 * includes. Access is the model's `me` / `via` rules. Freshness is the
 * query's own send-time filter, OR across its rules, on the same clock as
 * retention. A link row changing (a member joins), a state change, or
 * `sweepRetention` re-evaluates every query, so an issue can enter or leave
 * without a write of its own. A `.limit()` window emits removals when a
 * root falls out; included rows leave with it. A stale root does too.
 *
 * Catch-up replays nothing below the log floor. The cursor is a version in
 * the one global log. At or above the floor, the result at that version is
 * rebuilt by undoing the tail onto the current store, then diffed against
 * now. Below the floor, or an unknown cursor, the answer is a reset. There
 * is no snapshot blob and no shared key. A result over the soft threshold
 * is still sent; the server only reports it.
 */

import { materializeEntity, type RuntimeSelection } from "../shared/query.ts";
import {
  eachField,
  entityName,
  modelAccess,
  predicateOf,
  subjectEntityName,
  type AccessRule,
  type AccessWhen,
  type Entities,
  type EntityDef,
  type Schema,
} from "../shared/schema.ts";
import { Store, withDelta } from "../shared/store.ts";
import type { FreshRule, SyncQuerySpec, SyncRow, SyncSchema, WhereClause } from "../shared/sync.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import type { DiffMessage, QueryCursors, ResetMessage, StreamMessage } from "../shared/protocol.ts";
import type { Delta, Id, Readable, Triple, Value } from "../shared/types.ts";
import { isEmptyDelta } from "../shared/types.ts";
import { isRef, tripleKey } from "../shared/value.ts";
import { RetentionPass } from "./retention.ts";

export type HeldQuery = {
  version: number;
  triples: Map<string, Triple>;
};

export type SyncSubscription = {
  actor: Id;
  send: (message: StreamMessage) => void;
  held: Map<string, HeldQuery>;
};

type EvalResult = {
  triples: Map<string, Triple>;
  rows: number;
  bytes: number;
};

/** Soft size signal. The result is still sent. */
export type LargeResult = {
  query: string;
  actor: Id;
  rows: number;
  bytes: number;
  threshold: { rows?: number; bytes?: number };
};

export type SyncEngineOptions = {
  /** Warn when a result is larger than this. Never truncates. */
  largeResult?: { rows?: number; bytes?: number };
  /** Called instead of `console.warn` when a result crosses `largeResult`. */
  onLargeResult?: (event: LargeResult) => void;
};

const encoder = new TextEncoder();

export class SyncEngine {
  /** Clock for retention and `.freshFor`. `sweepRetention` moves it; writes do not. */
  #now = Date.now();
  readonly #largeResult: { rows?: number; bytes?: number } | undefined;
  readonly #onLargeResult: ((event: LargeResult) => void) | undefined;

  constructor(
    readonly definition: SyncSchema,
    readonly storage: StorageAdapter,
    readonly flat: Schema,
    readonly entities: Entities,
    options: SyncEngineOptions = {},
  ) {
    this.#largeResult = options.largeResult;
    this.#onLargeResult = options.onLargeResult;
  }

  get now(): number {
    return this.#now;
  }

  /** Move the retention clock. The caller re-evaluates live connections. */
  setNow(now: number): void {
    this.#now = now;
  }

  /**
   * A client write is allowed when every surviving subject passes the
   * model's access rules before the write (if it existed) and after it
   * (if it still exists). `commit()` does not call this — the server may
   * write what no single actor could.
   */
  authorize(actor: Id, delta: Delta): string | null {
    const post = withDelta(this.storage, delta);
    const subjects = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) subjects.add(subject);
    for (const subject of subjects) {
      const entity = this.entities[subjectEntityName(subject)];
      if (!entity || !modelAccess(entity)?.length) continue;
      const before = this.storage.match([subject, undefined, undefined]).length > 0;
      const after = post.match([subject, undefined, undefined]).length > 0;
      if (before && !accessAllows(this.storage, this.flat, entity, actor, subject)) {
        return `Not allowed to write ${subject}.`;
      }
      if (after && !accessAllows(post, this.flat, entity, actor, subject)) {
        return `Not allowed to write ${subject}.`;
      }
    }
    return null;
  }

  /** Install current results, or the diff since `cursors`, then `synced`. */
  catchUp(sub: SyncSubscription, cursors: QueryCursors | undefined): void {
    const head = this.storage.version;
    for (const spec of this.definition.queries) {
      const cursor = cursors?.[spec.name];
      const past = this.#past(cursor);
      const now = this.#evaluate(spec, sub.actor, this.storage, true);
      if (past === null) {
        this.#install(sub, spec, head, now, true);
        continue;
      }
      const previous = this.#evaluate(spec, sub.actor, past, false);
      this.#emitDiff(sub, spec, head, previous.triples, now);
    }
    sub.send({ kind: "synced" });
  }

  /**
   * Re-evaluate every query for every live connection and send the diffs.
   * One evaluation per distinct actor. Freshness rules are what keep each
   * result small — the trade for having no shared snapshot.
   */
  fanout(subs: readonly SyncSubscription[]): void {
    if (subs.length === 0) return;
    const head = this.storage.version;
    const byActor = new Map<Id, Map<string, EvalResult>>();
    for (const sub of subs) {
      let results = byActor.get(sub.actor);
      if (!results) {
        results = new Map();
        for (const spec of this.definition.queries) {
          results.set(spec.name, this.#evaluate(spec, sub.actor, this.storage, true));
        }
        byActor.set(sub.actor, results);
      }
      for (const spec of this.definition.queries) {
        const now = results.get(spec.name)!;
        const held = sub.held.get(spec.name);
        if (!held) {
          this.#install(sub, spec, head, now, true);
          continue;
        }
        this.#emitDiff(sub, spec, head, held.triples, now);
      }
    }
  }

  /**
   * `null` when the cursor cannot be replayed: missing, not a version this
   * log has issued, or older than the compaction floor.
   */
  #past(cursor: number | null | undefined): Readable | null {
    if (cursor == null || typeof cursor !== "number" || !Number.isInteger(cursor)) return null;
    if (cursor < 0 || cursor > this.storage.version) return null;
    const entries = this.storage.entriesSince(cursor);
    if (entries === null) return null;
    if (entries.length === 0) return this.storage;
    const store = new Store();
    store.apply({ added: this.storage.snapshot().triples, removed: [] });
    for (let i = entries.length - 1; i >= 0; i--) {
      const delta = entries[i]!.delta;
      store.apply({ added: delta.removed, removed: delta.added });
    }
    return store;
  }

  #install(sub: SyncSubscription, spec: SyncQuerySpec, version: number, now: EvalResult, replace: boolean): void {
    const previous = sub.held.get(spec.name)?.triples ?? new Map<string, Triple>();
    sub.held.set(spec.name, { version, triples: now.triples });
    if (!replace && sameTriples(previous, now.triples)) return;
    if (!replace) {
      this.#emitDiff(sub, spec, version, previous, now);
      return;
    }
    sub.send({
      kind: "reset",
      query: spec.name,
      version,
      triples: [...now.triples.values()],
    } satisfies ResetMessage);
  }

  #emitDiff(
    sub: SyncSubscription,
    spec: SyncQuerySpec,
    version: number,
    previous: Map<string, Triple>,
    now: EvalResult,
  ): void {
    sub.held.set(spec.name, { version, triples: now.triples });
    const delta = diffTriples(previous, now.triples);
    if (isEmptyDelta(delta)) return;
    sub.send({
      kind: "diff",
      query: spec.name,
      version,
      added: delta.added,
      removed: delta.removed,
    } satisfies DiffMessage);
  }

  #evaluate(spec: SyncQuerySpec, actor: Id, store: Readable, report: boolean): EvalResult {
    const retained = new RetentionPass(store, this.flat, this.definition.retention, this.#now);
    const allowed = new Map<Id, boolean>();
    const can = (entity: EntityDef, subject: Id): boolean => {
      const hit = allowed.get(subject);
      if (hit !== undefined) return hit;
      const ok =
        accessAllows(store, this.flat, entity, actor, subject) && retained.isRetained(subject);
      allowed.set(subject, ok);
      return ok;
    };

    let roots = matchWhere(store, spec.entity, spec.wheres).filter((id) => can(spec.entity, id));
    if (spec.fresh.length > 0) {
      roots = roots.filter((id) =>
        isFresh(materializeRow(store, this.flat, spec.entity, id), spec.fresh, this.#now),
      );
    }
    roots = orderRoots(store, spec, roots);

    const triples = new Map<string, Triple>();
    const take = (subject: Id) => {
      for (const triple of store.match([subject, undefined, undefined])) {
        triples.set(tripleKey(triple), triple);
      }
    };
    for (const root of roots) take(root);
    for (const include of spec.includes) {
      const predicate = predicateOf(include.entity, include.ref);
      for (const root of roots) {
        for (const [subject] of store.match([undefined, predicate, { id: root }])) {
          if (subjectEntityName(subject) !== entityName(include.entity)) continue;
          if (!can(include.entity, subject)) continue;
          take(subject);
        }
      }
    }

    const subjects = new Set<Id>();
    for (const triple of triples.values()) subjects.add(triple[0]);
    const list = [...triples.values()].sort((a, b) => (tripleKey(a) < tripleKey(b) ? -1 : 1));
    const rows = subjects.size;
    const bytes = encoder.encode(JSON.stringify(list)).length;
    if (report) this.#reportSize(spec.name, actor, rows, bytes);
    return { triples, rows, bytes };
  }

  /** A size signal only. The triples are already the result that will be sent. */
  #reportSize(query: string, actor: Id, rows: number, bytes: number): void {
    const threshold = this.#largeResult;
    if (!threshold) return;
    const overRows = threshold.rows !== undefined && rows > threshold.rows;
    const overBytes = threshold.bytes !== undefined && bytes > threshold.bytes;
    if (!overRows && !overBytes) return;
    const event: LargeResult = { query, actor, rows, bytes, threshold };
    if (this.#onLargeResult) {
      this.#onLargeResult(event);
      return;
    }
    console.warn(
      `Sync query "${query}" for ${actor} is ${rows} rows / ${bytes} bytes, ` +
        `over the soft threshold (${threshold.rows ?? "∞"} rows, ${threshold.bytes ?? "∞"} bytes). ` +
        `The result was still sent.`,
    );
  }
}

function sameTriples(a: Map<string, Triple>, b: Map<string, Triple>): boolean {
  if (a.size !== b.size) return false;
  for (const key of a.keys()) if (!b.has(key)) return false;
  return true;
}

function diffTriples(prev: Map<string, Triple>, next: Map<string, Triple>): Delta {
  const removed: Triple[] = [];
  const added: Triple[] = [];
  for (const [key, triple] of prev) if (!next.has(key)) removed.push(triple);
  for (const [key, triple] of next) if (!prev.has(key)) added.push(triple);
  return { added, removed };
}

/**
 * True when `actor` may see this subject. No rules means the entity is
 * public — a `User`, a `Team`. Several rules are OR. `via` is one index
 * lookup on the link entity, so a new member shows up on the next evaluation
 * without the target row changing.
 */
export function accessAllows(
  store: Readable,
  flat: Schema,
  entity: EntityDef,
  actor: Id,
  subject: Id,
): boolean {
  const rules = modelAccess(entity);
  if (!rules || rules.length === 0) return true;
  if (store.match([subject, undefined, undefined]).length === 0) return false;
  const row = materializeRow(store, flat, entity, subject);
  return rules.some((rule) => ruleMatches(store, actor, row, rule));
}

function materializeRow(store: Readable, flat: Schema, entity: EntityDef, subject: Id): SyncRow {
  const selection: RuntimeSelection = {};
  for (const [field] of eachField(entity)) selection[predicateOf(entity, field)] = true;
  return materializeEntity(store, flat, subject, selection) as SyncRow;
}

function ruleMatches(store: Readable, actor: Id, row: SyncRow, rule: AccessRule): boolean {
  if (!matchesWhen(row, rule.when)) return false;
  if (rule.kind === "me") return actorHolds(row[rule.field], actor);
  const key = row[rule.field];
  if (key === undefined || !rule.link || !rule.keyField || !rule.userField) return false;
  const values = Array.isArray(key) ? key : [key];
  const keyPredicate = predicateOf(rule.link, rule.keyField);
  const userPredicate = predicateOf(rule.link, rule.userField);
  for (const value of values) {
    if (!isValue(value)) continue;
    for (const [link] of store.match([undefined, keyPredicate, value])) {
      for (const triple of store.match([link, userPredicate, undefined])) {
        if (actorHolds(triple[2], actor)) return true;
      }
    }
  }
  return false;
}

function matchesWhen(row: SyncRow, when: readonly AccessWhen[]): boolean {
  for (const cond of when) {
    if ("not" in cond) {
      const banned = Array.isArray(cond.not) ? cond.not : [cond.not];
      if (banned.some((value) => holds(row[cond.field], value))) return false;
    } else {
      const allowed = Array.isArray(cond.equals) ? cond.equals : [cond.equals];
      if (!allowed.some((value) => holds(row[cond.field], value))) return false;
    }
  }
  return true;
}

/** True when any freshness rule holds. No rules means every row is fresh. */
function isFresh(row: SyncRow, rules: readonly FreshRule[], now: number): boolean {
  return rules.some((rule) => {
    if (rule.kind === "while") return rule.values.some((value) => holds(row[rule.field], value));
    const at = row[rule.field];
    return typeof at === "number" && at >= now - rule.ms;
  });
}

function holds(actual: unknown, expected: Value): boolean {
  if (Array.isArray(actual)) return actual.some((value) => holds(value, expected));
  if (isRef(expected)) return isRefValue(actual) && actual.id === expected.id;
  return actual === expected;
}

function actorHolds(actual: unknown, actor: Id): boolean {
  if (typeof actual === "string") return actual === actor;
  if (Array.isArray(actual)) return actual.some((value) => actorHolds(value, actor));
  if (isRefValue(actual)) return actual.id === actor;
  return false;
}

function isRefValue(value: unknown): value is { id: string } {
  return isValue(value) && isRef(value);
}

function isValue(value: unknown): value is Value {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (typeof value === "object" && value !== null)
  );
}

function matchWhere(store: Readable, entity: EntityDef, wheres: readonly WhereClause[]): Id[] {
  const name = entityName(entity);
  if (wheres.length === 0) {
    const ids = new Set<Id>();
    const fields = eachField(entity);
    const required = fields.filter(([, builder]) => !builder.field.multiple && !builder.field.optional);
    const seeds = required.length > 0 ? [required[0]!] : fields;
    for (const [field] of seeds) {
      for (const [subject] of store.match([undefined, predicateOf(entity, field), undefined])) {
        if (subjectEntityName(subject) === name) ids.add(subject);
      }
    }
    return [...ids];
  }
  let ids: Set<Id> | undefined;
  for (const where of wheres) {
    const predicate = predicateOf(entity, where.field);
    const values = "anyOf" in where ? where.anyOf : [where.value];
    const found = new Set<Id>();
    for (const value of values) {
      for (const [subject] of store.match([undefined, predicate, value])) {
        if (subjectEntityName(subject) === name) found.add(subject);
      }
    }
    if (!ids) ids = found;
    else for (const id of [...ids]) if (!found.has(id)) ids.delete(id);
  }
  return [...(ids ?? [])];
}

function orderRoots(store: Readable, spec: SyncQuerySpec, roots: Id[]): Id[] {
  const sorted = [...roots];
  if (spec.order) {
    const predicate = predicateOf(spec.entity, spec.order.field);
    const sign = spec.order.direction === "desc" ? -1 : 1;
    const values = new Map<Id, Value | undefined>();
    for (const id of sorted) values.set(id, store.match([id, predicate, undefined])[0]?.[2]);
    sorted.sort((a, b) => {
      const va = values.get(a);
      const vb = values.get(b);
      const base =
        va !== undefined && vb !== undefined ? sign * compareValues(va, vb) : compareValues(va, vb);
      if (base !== 0) return base;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  } else {
    sorted.sort();
  }
  return spec.limit !== undefined ? sorted.slice(0, spec.limit) : sorted;
}

function compareValues(a: Value | undefined, b: Value | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isRef(a) && isRef(b)) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return 0;
}
