/**
 * SPEC §6.11 — Function queries.
 *
 * A query is an ordinary async function. The client and the server run the same
 * function. The client sends `{ hash, args }` only; the server looks the hash up
 * in a build-time registry and never evaluates client-sent code.
 *
 * While the function runs, `db` records a triple-native read set. The keys are
 * the prefixes of the store's indexes:
 *
 *   E        one entity — any attribute of it changed
 *   (E, A)   one attribute of one entity — a title write does not wake a reader
 *            that only touched status
 *   (A, V)   an equality scan (AVE point)
 *   (A, V, A2)  attribute A2 of the rows that match (A, V). A find by equality
 *            records this once, so a 500-row read does not become 500 keys
 *            and then widen into "every row of A2".
 *   (Model, A)  every value of one attribute — the full-scan key, and the
 *            safe widening of a read set that grew past its budget
 *   range on A  a sorted interval of one attribute, checked only against writes
 *            of that attribute
 *
 * A write of one triple `(e, a, v_old → v_new)` is a handful of hash lookups of
 * those keys, plus an interval test for ranges subscribed on `a`. Identical old
 * and new values are not a write.
 *
 * Rows are loaded with one EAV lookup per entity (every attribute in one call).
 * Which of those attributes enters the read set is decided by what the function
 * actually touches on the returned row.
 */

import { collabPlainText } from "./collab.ts";
import {
  FieldBuilder,
  ManyBuilder,
  collectionName,
  isMany,
  isNotCmp,
  manyTarget,
  type BuiltSchema,
  type AnyFieldBuilder,
  type Collection,
  type EntityDef,
  type FieldType,
  type ReadGuarded,
} from "./schema.ts";
import { fieldReadable, narrowAccess, noteMe, refId, uniformAccess, type CallerFacts } from "./access.ts";
import { callerActor } from "./actor.ts";
import { entityName, predicateOf, refTarget, subjectEntityName } from "./schema.ts";
import type { EntityResult, ValueOfField } from "./result.ts";
import type { Delta, Id, Pattern, Readable, Ref, Triple, Value } from "./types.ts";
import { compareEncoded, isRef, encodeValue, tripleKey } from "./value.ts";

// -----------------------------------------------------------------------------
// Errors, limits, hashing
// -----------------------------------------------------------------------------

export type FnErrorCode =
  | "unknown_query"
  | "read_limit"
  | "time_limit"
  | "invalid_args"
  | "invalid_result"
  | "failed";

export class FnQueryError extends Error {
  readonly code: FnErrorCode;
  constructor(code: FnErrorCode, message: string) {
    super(message);
    this.name = "FnQueryError";
    this.code = code;
  }
}

/** A nested ref resolving to at most this many rows scopes the find's field reads to them. */
const NEST_SCOPES = 4;

/** Per-run caps. `maxKeys` is the read-set budget; past it, fine keys widen. */
export type FnLimits = {
  maxReads: number;
  maxMs: number;
  maxKeys: number;
};

export const defaultFnLimits: FnLimits = {
  maxReads: 20_000,
  maxMs: 100,
  maxKeys: 256,
};

export function resolveFnLimits(partial?: Partial<FnLimits>): FnLimits {
  return { ...defaultFnLimits, ...partial };
}

/**
 * Wire identity: the function's AST hash plus the schema fingerprint it was
 * built against. A schema the server does not accept is `schema_mismatch`,
 * not a run against the wrong shape.
 */
export function wireHash(astHash: string, schemaHash: string): string {
  return `${astHash}@${schemaHash}`;
}

export function parseWireHash(hash: string): { ast: string; schema?: string } {
  const at = hash.lastIndexOf("@");
  if (at <= 0) return { ast: hash };
  const schema = hash.slice(at + 1);
  if (!/^[0-9a-f]{8}$/.test(schema)) return { ast: hash };
  return { ast: hash.slice(0, at), schema };
}

/**
 * 64-bit FNV-1a in two 32-bit lanes. For result payloads, which can be a whole
 * list: the bigint hash walks every character through a heap allocation.
 */
export function hashResult(text: string): string {
  let hi = 0x811c9dc5;
  let lo = 0x811c9dc5 ^ 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hi = Math.imul(hi ^ code, 0x01000193);
    lo = Math.imul(lo ^ code, 0x01000193);
  }
  return (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
}

/** 128-bit FNV-1a, 32 hex chars. Stable for source text and canonical JSON. */
export function hashText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const hi = fnv1a64(normalized, 0xcbf29ce484222325n);
  const lo = fnv1a64(normalized, 0x84222325cbf29ce4n);
  return hi.toString(16).padStart(16, "0") + lo.toString(16).padStart(16, "0");
}

function fnv1a64(text: string, seed: bigint): bigint {
  let hash = seed;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash;
}

/**
 * Key-sorted JSON. Object keys are sorted; `undefined` object fields are
 * dropped; `undefined` array holes become null. Throws on values JSON cannot
 * hold (functions, bigint, symbols, cycles via a seen-set is not attempted —
 * a cycle throws when the stack overflows, and the caller reports invalid_result).
 */
export function canonicalJson(value: unknown): string {
  const encoded = encodeCanonical(value, true);
  if (encoded === undefined) {
    throw new Error("undefined");
  }
  return encoded;
}

function encodeCanonical(value: unknown, top: boolean): string | undefined {
  if (value === undefined) return top ? undefined : undefined;
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number");
    return JSON.stringify(value === 0 ? 0 : value);
  }
  // Built by appending to one string: a result of 500 rows ran through an
  // array, a map and a join per row, every re-run.
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ",";
      out += encodeCanonical(value[i], false) ?? "null";
    }
    return `${out}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    let out = "{";
    let first = true;
    for (const key of keys) {
      const encoded = encodeCanonical(record[key], false);
      if (encoded === undefined) continue;
      out += first ? quotedKey(key) : `,${quotedKey(key)}`;
      out += `:${encoded}`;
      first = false;
    }
    return `${out}}`;
  }
  throw new Error(`cannot encode ${typeof value}`);
}

const quotedKeys = new Map<string, string>();

/** A JSON-quoted object key. Result rows repeat the same few keys, so they are quoted once. */
function quotedKey(key: string): string {
  let quoted = quotedKeys.get(key);
  if (quoted === undefined) {
    quoted = JSON.stringify(key);
    if (quotedKeys.size < 10_000) quotedKeys.set(key, quoted);
  }
  return quoted;
}

export function assertJsonArgs(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new FnQueryError("invalid_args", "Function query args must be a JSON object.");
  }
  walkJson(value, "args");
  return value as Record<string, unknown>;
}

function walkJson(value: unknown, path: string): void {
  if (value === null) return;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return;
  if (kind === "number") {
    if (!Number.isFinite(value as number)) {
      throw new FnQueryError("invalid_args", `${path} is not a finite number.`);
    }
    return;
  }
  if (kind !== "object") {
    throw new FnQueryError("invalid_args", `${path} is not JSON (${kind}).`);
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      if (entry === undefined) {
        throw new FnQueryError("invalid_args", `${path}[${index}] is undefined.`);
      }
      walkJson(entry, `${path}[${index}]`);
    });
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) {
      throw new FnQueryError("invalid_args", `${path}.${key} is undefined.`);
    }
    walkJson(entry, `${path}.${key}`);
  }
}

export function argsKey(args: object): string {
  return canonicalJson(args);
}

// -----------------------------------------------------------------------------
// Read-set keys
// -----------------------------------------------------------------------------

/** Whole store. Only an unbounded scan (no entity, no attribute) records this. */
export const KEY_ALL = "*";

export function keyE(id: string): string {
  return `e\u0000${id}`;
}
export function keyEA(id: string, predicate: string): string {
  return `ea\u0000${id}\u0000${predicate}`;
}
export function keyAV(predicate: string, encoded: string): string {
  return `av\u0000${predicate}\u0000${encoded}`;
}
export function keyMA(predicate: string): string {
  return `ma\u0000${predicate}`;
}
/**
 * Attribute `read` of whatever currently matches `(filter, value)`.
 * A find by equality records this once, instead of one `(E, A)` per row.
 * A write of `read` on an entity wakes it only when that entity has the filter value.
 */
export function keyAVA(filter: string, encoded: string, read: string): string {
  return `ava\u0000${filter}\u0000${encoded}\u0000${read}`;
}

export type EncodedRange = { gt?: string; gte?: string; lt?: string; lte?: string };

/**
 * A range in a read set. With a `scope`, it only counts on rows that hold
 * that equality: `updatedAt >= t` on the rows with `team = team_7`, so a
 * recent write on another team's row does not wake the run.
 */
export type RangeKey = EncodedRange & { predicate: string; scope?: { filter: string; value: string } };

export type SealedReadSet = {
  keys: ReadonlySet<string>;
  ranges: readonly RangeKey[];
  widened: boolean;
  /**
   * When `widened`: the keys as read, before widening, if there are at most
   * `EXACT_KEYS` of them. The widened keys are for waking the run. These say
   * which triples the client actually holds, so a later local run can still
   * count as covered.
   */
  exact?: readonly string[];
};

/** Past this many keys a widened run does not ship its exact keys; the client asks the server. */
export const EXACT_KEYS = 2_048;

export type WriteChange = {
  entity: string;
  attribute: string;
  /** Encoded old and new values, deduped. Empty when the write was a no-op. */
  values: string[];
};

/**
 * One triple write, grouped by (entity, attribute). A replace whose removed
 * values and added values are the same multiset is dropped — old == new.
 */
/**
 * A write's changes, field by field. One write wakes thousands of runs at
 * 3000 simulated people, and each worked out the same changes again: kept
 * per write. Read only; callers iterate it.
 */
export function writeChanges(delta: Delta): readonly WriteChange[] {
  let changes = writeChangeCache.get(delta);
  if (!changes) writeChangeCache.set(delta, (changes = computeWriteChanges(delta)));
  return changes;
}

const writeChangeCache = new WeakMap<Delta, readonly WriteChange[]>();

function computeWriteChanges(delta: Delta): WriteChange[] {
  const grouped = new Map<string, { entity: string; attribute: string; removed: string[]; added: string[] }>();
  const slot = (entity: string, attribute: string) => {
    const id = `${entity}\u0000${attribute}`;
    let row = grouped.get(id);
    if (!row) {
      grouped.set(id, (row = { entity, attribute, removed: [], added: [] }));
    }
    return row;
  };
  for (const [entity, attribute, value] of delta.removed) {
    slot(entity, attribute).removed.push(encodeValue(value));
  }
  for (const [entity, attribute, value] of delta.added) {
    slot(entity, attribute).added.push(encodeValue(value));
  }
  const changes: WriteChange[] = [];
  for (const row of grouped.values()) {
    if (sameMultiset(row.removed, row.added)) continue;
    changes.push({
      entity: row.entity,
      attribute: row.attribute,
      values: [...new Set([...row.removed, ...row.added])],
    });
  }
  return changes;
}

function avaOverlaps(
  read: SealedReadSet,
  change: WriteChange,
  delta: Delta,
  lookup: (entity: string, predicate: string) => readonly string[],
): boolean {
  for (const key of read.keys) {
    if (!key.startsWith("ava\u0000")) continue;
    const parts = key.split("\u0000");
    const filter = parts[1];
    const encoded = parts[2];
    const attribute = parts[3];
    if (!filter || encoded === undefined || attribute !== change.attribute) continue;
    const values = new Set<string>(lookup(change.entity, filter));
    for (const triple of delta.added) {
      if (triple[0] === change.entity && triple[1] === filter) values.add(encodeValue(triple[2]));
    }
    for (const triple of delta.removed) {
      if (triple[0] === change.entity && triple[1] === filter) values.add(encodeValue(triple[2]));
    }
    if (values.has(encoded)) return true;
  }
  return false;
}

function holdsScope(
  scope: { filter: string; value: string },
  change: WriteChange,
  delta: Delta,
  lookup: (entity: string, predicate: string) => readonly string[],
): boolean {
  if (lookup(change.entity, scope.filter).includes(scope.value)) return true;
  return [...delta.added, ...delta.removed].some(
    (triple) => triple[0] === change.entity && triple[1] === scope.filter && encodeValue(triple[2]) === scope.value,
  );
}

function sameMultiset(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function encodedInRange(encoded: string, range: EncodedRange): boolean {
  if (range.gt !== undefined && !(compareEncoded(encoded, range.gt) > 0)) return false;
  if (range.gte !== undefined && !(compareEncoded(encoded, range.gte) >= 0)) return false;
  if (range.lt !== undefined && !(compareEncoded(encoded, range.lt) < 0)) return false;
  if (range.lte !== undefined && !(compareEncoded(encoded, range.lte) <= 0)) return false;
  return true;
}

/** Stable strings for the keys a run covered. Local runs compare against these. */
export function coveredKeys(read: SealedReadSet): string[] {
  const keys = [...read.keys];
  for (const range of read.ranges) {
    const bounds = [range.predicate, range.gt ?? "", range.gte ?? "", range.lt ?? "", range.lte ?? ""];
    keys.push((range.scope ? ["rs", range.scope.filter, range.scope.value, ...bounds] : ["rg", ...bounds]).join("\u0000"));
  }
  keys.sort();
  return keys;
}

/**
 * Inverse of `coveredKeys`. The first server payload carries these strings and
 * the result, so the client can index the watch without executing the query.
 * An empty bound was omitted. Point keys are everything that is not a range.
 */
export function readSetFromCovered(covered: readonly string[] | undefined, widened = false): SealedReadSet {
  const keys = new Set<string>();
  const ranges: RangeKey[] = [];
  for (const key of covered ?? []) {
    if (key.startsWith("rg\u0000") || key.startsWith("rs\u0000")) {
      const scoped = key.startsWith("rs\u0000");
      const all = key.split("\u0000");
      const parts = scoped ? ["rg", ...all.slice(3)] : all;
      const predicate = parts[1];
      if (!predicate) continue;
      const gt = parts[2] ?? "";
      const gte = parts[3] ?? "";
      const lt = parts[4] ?? "";
      const lte = parts[5] ?? "";
      ranges.push({
        predicate,
        ...(scoped ? { scope: { filter: all[1] ?? "", value: all[2] ?? "" } } : {}),
        ...(gt ? { gt } : {}),
        ...(gte ? { gte } : {}),
        ...(lt ? { lt } : {}),
        ...(lte ? { lte } : {}),
      });
      continue;
    }
    keys.add(key);
  }
  return { keys, ranges, widened };
}

/** Does this delta touch any key in the read set? No-op replaces do not. */
export function overlapsReadSet(
  read: SealedReadSet,
  delta: Delta,
  lookup?: (entity: string, predicate: string) => readonly string[],
): boolean {
  const changes = writeChanges(delta);
  if (changes.length === 0) return false;
  if (read.keys.has(KEY_ALL)) return true;
  for (const change of changes) {
    if (read.keys.has(keyE(change.entity))) return true;
    if (read.keys.has(keyEA(change.entity, change.attribute))) return true;
    if (read.keys.has(keyMA(change.attribute))) return true;
    for (const value of change.values) {
      if (read.keys.has(keyAV(change.attribute, value))) return true;
    }
    if (lookup && avaOverlaps(read, change, delta, lookup)) return true;
    for (const range of read.ranges) {
      if (range.predicate !== change.attribute) continue;
      if (!change.values.some((value) => encodedInRange(value, range))) continue;
      // A scoped range needs the written row to hold the scope; without a
      // way to look that up, count it as a hit.
      if (!range.scope || !lookup || holdsScope(range.scope, change, delta, lookup)) return true;
    }
  }
  return false;
}

type Point =
  | { kind: "e"; id: string }
  | { kind: "ea"; id: string; predicate: string }
  | { kind: "av"; predicate: string; value: string }
  | { kind: "ma"; predicate: string }
  | { kind: "ava"; filter: string; value: string; predicate: string }
  | { kind: "all" };

/**
 * What one run read. Policy checks and `db` calls share it, so a permission
 * read (owner, team membership) invalidates too — but only the attributes the
 * check actually loaded, not every field of the entity.
 */
export class ReadCapture {
  readonly points = new Map<string, Point>();
  ranges: RangeKey[] = [];
  readonly shipped = new Map<string, Triple>();
  /** Entities whose row was enumerated (`ownKeys`), so (E) covers every attribute. */
  readonly fullEntities = new Set<string>();
  /** Entities on which at least one attribute was touched. */
  readonly touched = new Set<string>();
  /** Point `get`s that returned a row. If no attribute was touched, record (E). */
  readonly pointReads = new Set<string>();
  readonly #loaded = new Map<string, Triple[]>();
  readonly #candidates = new Map<string, Triple[]>();
  widened = false;
  /** Rows reached by an equality find. Later field reads record one key per filter, not per row. */
  readonly scoped = new Map<string, { predicate: string; encoded: string }[]>();
  reads = 0;
  /** Time spent inside db calls. Time waiting for a turn on the event loop does not count. */
  #elapsed = 0;
  #slice = 0;
  #depth = 0;

  constructor(
    readonly hash: string,
    readonly limits: FnLimits,
    readonly startedAt: number,
  ) {}

  /** Bracket one synchronous db call. Queue time outside the bracket is ignored. */
  enter(): void {
    if (this.#depth++ === 0) this.#slice = performance.now();
  }

  leave(): void {
    if (this.#depth === 0) return;
    if (--this.#depth === 0) this.#closeSlice();
  }

  check(): void {
    if (this.#slice !== 0) {
      const now = performance.now();
      this.#elapsed += now - this.#slice;
      this.#slice = now;
    }
    if (this.#elapsed >= this.limits.maxMs) {
      throw new FnQueryError(
        "time_limit",
        `Function query "${this.hash}" exceeded ${this.limits.maxMs}ms of work. Time spent waiting behind other queries is not counted.`,
      );
    }
  }

  #closeSlice(): void {
    if (this.#slice === 0) return;
    this.#elapsed += performance.now() - this.#slice;
    this.#slice = 0;
    if (this.#elapsed >= this.limits.maxMs) {
      throw new FnQueryError(
        "time_limit",
        `Function query "${this.hash}" exceeded ${this.limits.maxMs}ms of work. Time spent waiting behind other queries is not counted.`,
      );
    }
  }

  charge(count: number): void {
    this.reads += count;
    triplesRead.count += count;
    if (this.reads > this.limits.maxReads) {
      throw new FnQueryError(
        "read_limit",
        `Function query "${this.hash}" read ${this.reads} triples, over the limit of ${this.limits.maxReads}.`,
      );
    }
  }

  /** A pattern the policy (or any recording store) actually matched. */
  record(pattern: Pattern): void {
    const [subject, predicate, object] = pattern;
    if (subject !== undefined && predicate !== undefined) {
      // A row a scoped find reached (`team` of an issue in my list, read by a
      // rule): one key per field for the find, like a field read. Per row,
      // they piled up past the key budget and widened to every row.
      // Decided when the run is sealed: a row its caller may not see keeps
      // its own key, since what it reads (the row's team) decides whether it
      // shows, and a write to a hidden row wakes a run only that way.
      if (object === undefined && this.scoped.has(subject)) {
        let predicates = this.#rowReads.get(subject);
        if (!predicates) this.#rowReads.set(subject, (predicates = new Set()));
        predicates.add(predicate);
        return;
      }
      this.#ea(subject, predicate);
      if (object !== undefined) this.#av(predicate, encodeValue(object));
      return;
    }
    if (subject !== undefined) {
      this.#e(subject);
      return;
    }
    if (predicate !== undefined && object !== undefined) {
      this.#av(predicate, encodeValue(object));
      return;
    }
    if (predicate !== undefined) {
      this.#ma(predicate);
      return;
    }
    this.points.set(KEY_ALL, { kind: "all" });
  }

  recordRange(predicate: string, range: EncodedRange, scope?: { filter: string; value: string }): void {
    if (this.#covered(predicate)) return;
    this.ranges.push({ predicate, ...range, ...(scope ? { scope } : {}) });
  }

  /** One key per field for a find's scope: `title` on the rows of team_7. */
  #scopedField(scope: { predicate: string; encoded: string }[], predicate: string): boolean {
    let noted = this.#noted.get(scope);
    if (!noted) this.#noted.set(scope, (noted = new Set()));
    if (noted.has(predicate)) return false;
    noted.add(predicate);
    for (const equality of scope) {
      this.points.set(keyAVA(equality.predicate, equality.encoded, predicate), {
        kind: "ava",
        filter: equality.predicate,
        value: equality.encoded,
        predicate,
      });
    }
    return true;
  }

  noteField(id: string, predicate: string, triples: Triple[]): void {
    this.touched.add(id);
    const scope = this.scoped.get(id);
    if (scope && scope.length > 0) {
      // Every row of one find shares its scope list: record each field once
      // for it, not once per row.
      if (!this.#scopedField(scope, predicate)) {
        for (const triple of triples) this.#ship(triple);
        return;
      }
    } else if (!this.fullEntities.has(id) && !this.#covered(predicate)) {
      this.#ea(id, predicate);
    }
    for (const triple of triples) this.#ship(triple);
  }

  readonly #noted = new WeakMap<object, Set<string>>();

  noteEntity(id: string, triples: Triple[]): void {
    this.fullEntities.add(id);
    this.#e(id);
    for (const [key, point] of this.points) {
      if (point.kind === "ea" && point.id === id) this.points.delete(key);
    }
    for (const triple of triples) this.#ship(triple);
  }

  noteEquality(predicate: string, encoded: string): void {
    this.#av(predicate, encoded);
  }

  /**
   * One condition checked on the rows another one found: `status` on the rows
   * with `team = team_7`. It wakes on a `status` write to a row that has
   * `team = team_7`, not on every status write in the store.
   */
  noteScoped(filter: string, encoded: string, predicate: string): void {
    if (this.#covered(predicate)) return;
    this.points.set(keyAVA(filter, encoded, predicate), { kind: "ava", filter, value: encoded, predicate });
  }

  noteAttribute(predicate: string): void {
    this.#ma(predicate);
  }

  rememberCandidate(triple: Triple): void {
    const list = this.#candidates.get(triple[0]) ?? [];
    list.push(triple);
    this.#candidates.set(triple[0], list);
  }

  rememberLoaded(id: string, triples: Triple[]): void {
    this.#loaded.set(id, triples);
  }

  shipCandidates(ids: readonly string[]): void {
    for (const id of ids) {
      for (const triple of this.#candidates.get(id) ?? []) this.#ship(triple);
    }
  }

  /** Rows a find reached and their callers may not see; set by the run. */
  readonly hidden = new Set<string>();
  /** Reads of rows a scoped find reached, kept until `seal` knows which were hidden. */
  readonly #rowReads = new Map<string, Set<string>>();

  seal(schema: BuiltSchema, widen: boolean): SealedReadSet {
    for (const [subject, predicates] of this.#rowReads) {
      const scope = this.hidden.has(subject) ? undefined : this.scoped.get(subject);
      for (const predicate of predicates) {
        if (scope && scope.length > 0) this.#scopedField(scope, predicate);
        else this.#ea(subject, predicate);
      }
    }
    this.#rowReads.clear();
    for (const id of this.pointReads) {
      if (!this.touched.has(id) && !this.fullEntities.has(id)) {
        this.#e(id);
        for (const triple of this.#loaded.get(id) ?? []) this.#ship(triple);
      }
    }
    this.#compact();
    const before = this.points.size + this.ranges.length;
    const exact =
      widen && before > this.limits.maxKeys && before <= EXACT_KEYS
        ? coveredKeys({ keys: new Set(this.points.keys()), ranges: this.ranges, widened: false })
        : undefined;
    if (widen) this.#widen(schema);
    return {
      keys: new Set(this.points.keys()),
      ranges: this.ranges.map((range) => ({ ...range })),
      widened: this.widened,
      ...(exact && this.widened ? { exact } : {}),
    };
  }

  #ship(triple: Triple): void {
    this.shipped.set(tripleKey(triple), triple);
  }

  #covered(predicate: string): boolean {
    return this.points.has(keyMA(predicate));
  }

  #e(id: string): void {
    this.points.set(keyE(id), { kind: "e", id });
  }

  #ea(id: string, predicate: string): void {
    if (this.fullEntities.has(id) || this.#covered(predicate)) return;
    this.points.set(keyEA(id, predicate), { kind: "ea", id, predicate });
  }

  #av(predicate: string, encoded: string): void {
    if (this.#covered(predicate)) return;
    this.points.set(keyAV(predicate, encoded), { kind: "av", predicate, value: encoded });
  }

  #ma(predicate: string): void {
    this.points.set(keyMA(predicate), { kind: "ma", predicate });
    for (const [key, point] of this.points) {
      if ((point.kind === "ea" || point.kind === "av" || point.kind === "ava") && point.predicate === predicate) {
        this.points.delete(key);
      }
    }
    this.ranges = this.ranges.filter((range) => range.predicate !== predicate);
  }

  #compact(): void {
    const covered = new Set<string>();
    const entities = new Set<string>();
    for (const point of this.points.values()) {
      if (point.kind === "ma") covered.add(point.predicate);
      if (point.kind === "e") entities.add(point.id);
    }
    for (const [key, point] of this.points) {
      if ((point.kind === "ea" || point.kind === "av" || point.kind === "ava") && covered.has(point.predicate)) {
        this.points.delete(key);
      } else if (point.kind === "ea" && entities.has(point.id)) {
        this.points.delete(key);
      }
    }
    if (covered.size > 0) {
      this.ranges = this.ranges.filter((range) => !covered.has(range.predicate));
    }
  }

  /**
   * Past the key budget, collapse the noisiest attribute to one (Model, A) key.
   * That wakes on any write of the attribute — a false positive, never a miss.
   * (E) keys of one model collapse to that model's attributes the same way.
   */
  #widen(schema: BuiltSchema): void {
    const size = () => this.points.size + this.ranges.length;
    if (size() <= this.limits.maxKeys) return;
    this.widened = true;
    while (size() > this.limits.maxKeys) {
      const scores = new Map<string, number>();
      for (const point of this.points.values()) {
        if (point.kind === "ea" || point.kind === "av" || point.kind === "ava") {
          scores.set(point.predicate, (scores.get(point.predicate) ?? 0) + 1);
        }
      }
      for (const range of this.ranges) {
        scores.set(range.predicate, (scores.get(range.predicate) ?? 0) + 1);
      }
      let bestPredicate: string | undefined;
      let best = 1;
      for (const [predicate, count] of scores) {
        if (count > best) {
          best = count;
          bestPredicate = predicate;
        }
      }
      if (bestPredicate !== undefined) {
        this.#ma(bestPredicate);
        continue;
      }
      let collapsed = false;
      const byModel = new Map<string, string[]>();
      for (const point of this.points.values()) {
        if (point.kind !== "e") continue;
        const model = subjectEntityName(point.id);
        const list = byModel.get(model) ?? [];
        list.push(point.id);
        byModel.set(model, list);
      }
      for (const [model, ids] of byModel) {
        const entity = schema.entities[model];
        if (!entity) continue;
        const fields = fieldNames(entity);
        if (ids.length <= fields.length) continue;
        for (const id of ids) this.points.delete(keyE(id));
        for (const field of fields) this.#ma(predicateOf(entity, field));
        collapsed = true;
      }
      if (!collapsed) break;
    }
  }
}

/** A store view that records every pattern it is asked for. Policy reads go through this. */
export function recordingReadable(base: Readable, log: ReadCapture): Readable {
  const view: Readable & { version: number; base: Readable; note(pattern: Pattern): void } = {
    // For caches keyed by the underlying store: a hit is recorded here as the
    // read it stands for, so the read set is the same either way.
    base,
    note(pattern: Pattern): void {
      log.record(pattern);
    },
    get version(): number {
      const version = (base as { version?: number }).version;
      return typeof version === "number" ? version : 0;
    },
    match(pattern: Pattern): Triple[] {
      log.check();
      const triples = base.match(pattern);
      log.charge(triples.length);
      log.record(pattern);
      return triples;
    },
    matchRange(predicate, range) {
      log.check();
      const triples = readRange(base, predicate, range);
      log.charge(triples.length);
      log.recordRange(predicate, range);
      return triples;
    },
    matchSubjects(subjects, predicate) {
      log.check();
      const triples = base.matchSubjects
        ? base.matchSubjects(subjects, predicate)
        : subjects.flatMap((subject) => base.match([subject, predicate, undefined]));
      log.charge(triples.length);
      for (const subject of subjects) log.record([subject, predicate, undefined]);
      return triples;
    },
  };
  return view;
}

export function readRange(store: Readable, predicate: string, range: EncodedRange): Triple[] {
  if (store.matchRange) return store.matchRange(predicate, range);
  return store
    .match([undefined, predicate, undefined])
    .filter((triple) => encodedInRange(encodeValue(triple[2]), range));
}

// -----------------------------------------------------------------------------
// db
// -----------------------------------------------------------------------------

type SelectAll<E extends EntityDef> = { [K in keyof E]: true };

type WithGuards<E, Row> = {
  [K in keyof Row]: K extends keyof E ? (ReadGuarded<E, K> extends true ? Row[K] | undefined : Row[K]) : Row[K];
};

/** One entity, every stored field. A field with its own read rule is `T | undefined`. */
export type EntityRow<E extends EntityDef> = WithGuards<E, EntityResult<E, SelectAll<E>>>;

type Bound<V> = { gt?: V; gte?: V; lt?: V; lte?: V };
type WhereValue<V> = V | readonly V[] | Bound<V>;

export type Where<E extends EntityDef> = {
  [K in keyof E]?: WhereValue<ValueOfField<E[K]>>;
};

export type RefKeys<E extends EntityDef> = {
  [K in keyof E]: E[K] extends FieldBuilderRef<EntityDef> ? K : never;
}[keyof E] &
  string;

type FieldBuilderRef<R> = FieldBuilder<"ref", boolean, boolean, R>;

type RefTargetOf<B> = B extends FieldBuilderRef<infer R> ? (R extends EntityDef ? R : never) : never;

export type FollowOne<E extends EntityDef, K extends RefKeys<E>> = E[K] extends FieldBuilderRef<
  infer R
>
  ? R extends EntityDef
    ? E[K] extends { field: { multiple: true } }
      ? EntityRow<R>[]
      : EntityRow<R> | null
    : never
  : never;

/**
 * The caller, supplied by the server from the connection (and by the client
 * for a local run). It is not a query argument. Reading `actor` puts the
 * caller in the sharing key, so two people do not share that execution.
 * With `Schema.configure({ actor })`, `actor` is the actor row, or null when it has not
 * been upserted. Without one, it is `{ _id }` of the connection.
 * `_id` is assigned by the system and is not writable.
 */
export type QueryCtx = {
  readonly actor: { readonly _id: string; readonly [field: string]: unknown } | null;
};

type NotOf<V> = { readonly not: V | readonly V[] };

type ManyOf<B> = B extends ManyBuilder<infer R, any> ? (R extends EntityDef ? R : never) : never;

type RefModel<B> = B extends FieldBuilder<"ref", boolean, boolean, infer R>
  ? R extends EntityDef
    ? R
    : never
  : never;

type QueryCmp<B> = B extends AnyFieldBuilder
  ? ValueOfField<B> | readonly ValueOfField<B>[] | Bound<ValueOfField<B>> | NotOf<ValueOfField<B>> | (B extends FieldBuilder<"ref", boolean, boolean, unknown> ? Id | { readonly _id: string } | null : never) | (RefModel<B> extends never ? never : QueryWhere<RefModel<B>>)
  : ManyOf<B> extends never
    ? never
    : QueryWhere<ManyOf<B>>;

/**
 * Equalities, `Query.not`, an indexed range, a many-relation used as a
 * semi-join (`where({ members: { user: me } })`), or a ref followed by a
 * where on the target (`where({ owner: { actor } })`). An object with `_id`
 * compares as that ref.
 */
export type QueryWhere<E extends EntityDef> = {
  [K in keyof E]?: QueryCmp<E[K]>;
};

type SelectSpec<E> = {
  [K in keyof E]?: ManyOf<E[K]> extends never
    ? E[K] extends FieldBuilder<"ref", boolean, boolean, infer R>
      ? R extends EntityDef
        ? boolean | SelectSpec<R>
        : boolean
      : boolean
    : boolean | SelectSpec<ManyOf<E[K]>>;
};

type SelectedValue<E, K extends keyof E, Spec> = ManyOf<E[K]> extends never
  ? E[K] extends FieldBuilder<"ref", boolean, boolean, infer R>
    ? Spec extends true
      ? ReadGuarded<E, K> extends true
        ? Ref | undefined
        : Ref
      : Spec extends object
        ? R extends EntityDef
          ? (ReadGuarded<E, K> extends true ? Selected<R, Spec> | null | undefined : Selected<R, Spec> | null)
          : never
        : never
    : Spec extends true
      ? Guarded<E, K, StoredValue<E[K]>>
      : never
  : Spec extends true
    ? EntityRow<ManyOf<E[K]>>[]
    : Spec extends object
      ? Selected<ManyOf<E[K]>, Spec>[]
      : never;

type StoredValue<B> = B extends FieldBuilder<FieldType, true, boolean, unknown>
  ? ValueOfField<B>[]
  : B extends FieldBuilder<FieldType, false, true, unknown>
    ? ValueOfField<B> | undefined
    : ValueOfField<B>;

type Guarded<E, K, T> = ReadGuarded<E, K> extends true ? T | undefined : T;

/** The result of `.select`. Only the keys you named, with field read rules as `| undefined`. */
/** The fields a `select` names, and `_id`, which every row carries. */
export type Selected<E, S> = { readonly _id: string } & {
  [K in keyof S & keyof E as S[K] extends false | undefined ? never : K]: SelectedValue<E, K, S[K]>;
};

/**
 * One model's rows inside a function query. `where` is an indexed read.
 * A many-relation in `where` is a semi-join. `select` reads only the fields
 * it names, including through refs and many-relations.
 */
/** A scalar, single-valued field a find can be ordered by. */
export type OrderKeys<E> = {
  [K in keyof E]: E[K] extends FieldBuilder<"string" | "number" | "boolean", false, boolean, unknown, unknown> ? K & string : never;
}[keyof E];

/**
 * The rows a `where` finds, as a promise you can refine in the same tick:
 * `.orderBy("updatedAt", "desc").limit(10).select({ title: true })`. Only the
 * rows that make the cut are loaded and sent.
 */
export type Found<E extends EntityDef> = Promise<EntityRow<E>[]> & {
  select<const S extends SelectSpec<E>>(shape: S): Promise<Selected<E, S>[]>;
  orderBy(field: OrderKeys<E>, direction?: "asc" | "desc"): Found<E>;
  limit(count: number): Found<E>;
};

export type QueryModel<E extends EntityDef> = {
  where(where: QueryWhere<E>): Found<E>;
  get(id: Id | Ref): Promise<EntityRow<E> | null> & {
    select<const S extends SelectSpec<E>>(shape: S): Promise<Selected<E, S> | null>;
  };
  follow<K extends RefKeys<E>>(row: EntityRow<E>, field: K): Promise<FollowOne<E, K>>;
  follow<K extends RefKeys<E>>(rows: readonly EntityRow<E>[], field: K): Promise<EntityRow<RefTargetOf<E[K]>>[]>;
};

type ModelsOf<Es> = {
  [K in keyof Es as string extends K ? never : number extends K ? never : K & string]: Es[K] extends EntityDef
    ? Es[K]
    : never;
};

export type QuerySets<Es> = {
  [K in keyof ModelsOf<Es> as Collection<K & string>]: QueryModel<ModelsOf<Es>[K]>;
};

/**
 * The handle a function query receives. `get` / `find` load a whole entity in
 * one EAV read; the read set records the attributes the function then touches.
 */
export interface Db {
  get<E extends EntityDef>(entity: E, id: Id | Ref): Promise<EntityRow<E> | null>;
  find<E extends EntityDef>(entity: E, where?: Where<E>): Promise<EntityRow<E>[]>;
  follow<E extends EntityDef, K extends RefKeys<E>>(
    entity: E,
    row: EntityRow<E>,
    field: K,
  ): Promise<FollowOne<E, K>>;
  follow<E extends EntityDef, K extends RefKeys<E>>(
    entity: E,
    rows: readonly EntityRow<E>[],
    field: K,
  ): Promise<EntityRow<RefTargetOf<E[K]>>[]>;
}

export type FnAccess = {
  canSee?(subject: Id): boolean;
  /** Every question the rules ask about the caller in this run, recorded (`CallerFacts`). */
  facts?: CallerFacts;
  allow?(triple: Triple): boolean;
  /** Set on the server, where the store still holds every row. */
  actorId?: Id;
};

const fullScans = new Set<string>();

/** Rows the prefetch loaded for some fields only, and which predicates those were. */
const PARTIAL = new WeakMap<Map<string, Triple[]>, Set<string>>();
/**
 * The rows one find prefetched together: a field first read on one of them
 * loads for all of them in one batch, as the prefetch would have.
 */
const BATCH = new WeakMap<Map<string, Triple[]>, { ids: string[]; rows: Map<string, Map<string, Triple[]>>; loaded: Set<string> }>();

/** A find with no equality reads every row of the model. Say so, once. */
function warnFullScan(entity: EntityDef): void {
  let name = "model";
  try {
    name = entityName(entity);
  } catch {
    // The entity is not registered yet. The warning still fires once.
  }
  if (fullScans.has(name)) return;
  fullScans.add(name);
  console.warn(
    `${name}.where() with no equality reads every ${name}. Pass an equality so the read stays on an index. A policy cannot scan: where() and pick() are its only forms.`,
  );
}

class QueryDb {
  readonly #visible = new Map<string, boolean>();
  /** Equality triples from this run, so a reused find can still ship them. */
  readonly #probed = new Map<string, Triple[]>();

  constructor(
    private readonly base: Readable,
    private readonly log: ReadCapture,
    private readonly access: FnAccess,
    private readonly cache?: FindCache,
    private readonly written?: ReadonlyMap<string, ReadonlySet<string>>,
    private readonly knows?: (key: string) => boolean,
  ) {}

  /** The store as access checks see it: every read lands in this run's read set. */
  get #recording(): Readable {
    return (this.#recordingView ??= recordingReadable(this.base, this.log));
  }

  #recordingView: Readable | undefined;

  async get<E extends EntityDef>(entity: E, id: Id | Ref): Promise<EntityRow<E> | null> {
    return this.#timed(() => this.#get(entity, typeof id === "string" ? id : id._id, true));
  }

  /**
   * `fields`, when the caller knows them (`.where(…).select({ title: true })`),
   * are the only fields loaded up front. Any other field a row is asked for
   * still loads, on first read.
   */
  async find<E extends EntityDef>(
    entity: E,
    where?: Where<E> | Record<string, unknown>,
    fields?: readonly string[],
    order?: FindOrder,
  ): Promise<EntityRow<E>[]> {
    return this.#timed(() => this.#find(entity, where, fields, order));
  }

  #timed<T>(body: () => T): T {
    this.log.enter();
    try {
      this.log.check();
      return body();
    } finally {
      this.log.leave();
    }
  }

  async follow<E extends EntityDef, K extends RefKeys<E>>(
    entity: E,
    rowOrRows: EntityRow<E> | readonly EntityRow<E>[],
    field: K,
  ): Promise<FollowOne<E, K> | EntityRow<RefTargetOf<E[K]>>[]> {
    return this.#timed(() => this.#follow(entity, rowOrRows, field));
  }

  #follow<E extends EntityDef, K extends RefKeys<E>>(
    entity: E,
    rowOrRows: EntityRow<E> | readonly EntityRow<E>[],
    field: K,
  ): FollowOne<E, K> | EntityRow<RefTargetOf<E[K]>>[] {
    const builder = entity[field] as AnyFieldBuilder;
    const target = refTarget(builder);
    if (!target || builder.field.type !== "ref") {
      throw new FnQueryError(
        "invalid_args",
        `follow: "${String(field)}" on ${entityName(entity)} is not a ref.`,
      );
    }
    const many = Array.isArray(rowOrRows);
    const rows = many ? (rowOrRows as readonly EntityRow<E>[]) : [rowOrRows as EntityRow<E>];
    const out: EntityRow<EntityDef>[] = [];
    for (const row of rows) {
      const value = (row as Record<string, unknown>)[field as string];
      const refs = builder.field.multiple
        ? ((value as Ref[] | undefined) ?? [])
        : value
          ? [value as Ref]
          : [];
      for (const ref of refs) {
        if (!isRef(ref)) continue;
        const loaded = this.#get(target, ref._id, true);
        if (loaded) out.push(loaded as EntityRow<EntityDef>);
      }
    }
    if (many || builder.field.multiple) return out as EntityRow<RefTargetOf<E[K]>>[];
    return (out[0] ?? null) as FollowOne<E, K>;
  }

  #visibleTo(subject: string): boolean {
    const hit = this.#visible.get(subject);
    if (hit !== undefined) return hit;
    const ok = this.access.canSee ? this.access.canSee(subject) : true;
    this.#visible.set(subject, ok);
    return ok;
  }

  #get<E extends EntityDef>(entity: E, subject: string, point: boolean): EntityRow<E> | null {
    if (subjectEntityName(subject) !== entityName(entity)) {
      throw new FnQueryError(
        "invalid_args",
        `Expected a ${entityName(entity)} id, got "${subject}".`,
      );
    }
    if (!this.#visibleTo(subject)) {
      if (point) this.log.noteEntity(subject, []);
      // A hidden or missing point read must wake when a fact about this id appears.
      // noteEntity on an empty triple list still records (E). For a hidden entity,
      // policy reads are already recorded; (E) covers a later write to this id
      // that the policy fields did not name. Keep it — a point get named the id.
      return null;
    }
    const grouped = this.#load(subject);
    let count = 0;
    for (const list of grouped.values()) count += list.length;
    if (count === 0) {
      if (point) this.log.noteEntity(subject, []);
      return null;
    }
    if (point) this.log.pointReads.add(subject);
    const flat: Triple[] = [];
    for (const list of grouped.values()) flat.push(...list);
    this.log.rememberLoaded(subject, flat);
    return this.#proxy(entity, subject, grouped);
  }

  /** Rows a find reached that the caller may not see (`ExecutedQuery.hidden`). */
  readonly hiddenRows = new Set<string>();

  /**
   * Rows loaded in this run, by id. A run reads one version of the store (the
   * host runs it again if a write lands meanwhile), so a row read twice is
   * the same row: a board of 1,300 issues read each one's owner, the same few
   * hundred people, one SQLite read per issue.
   */
  readonly #loaded = new Map<string, Map<string, Triple[]>>();

  #load(subject: string): Map<string, Triple[]> {
    const known = this.#loaded.get(subject);
    if (known) return known;
    const grouped = this.#loadFresh(subject);
    this.#loaded.set(subject, grouped);
    return grouped;
  }

  #loadFresh(subject: string): Map<string, Triple[]> {
    const triples = this.base.match([subject, undefined, undefined]);
    this.log.charge(triples.length);
    const grouped = new Map<string, Triple[]>();
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      const list = grouped.get(triple[1]) ?? [];
      list.push(triple);
      grouped.set(triple[1], list);
    }
    return grouped;
  }

  #find<E extends EntityDef>(
    entity: E,
    where: Where<E> | Record<string, unknown> | undefined,
    fields?: readonly string[],
    order?: FindOrder,
  ): EntityRow<E>[] {
    // A `Query.not` beside a key equality is checked before rows load, like a
    // sort: one batched read of the excluded field, scoped to the equality.
    // Without a key equality it stays a per-row check after loading.
    const deferred = order ?? (this.#notFirst(where) ? {} : undefined);
    const selected = this.#selectIds(entity, where, fields, deferred !== undefined);
    let { idList, prefetched } = selected;
    if (deferred && !order && selected.keyEqualities.length === 0) {
      if (!selected.fromCache) {
        prefetched = this.#prefetch(entity, idList, selected.wanted);
        if (prefetched && this.cache) for (const [id, grouped] of prefetched) this.cache.rows.set(id, grouped);
      }
    } else if (deferred) {
      order = deferred;
      idList = this.#ordered(entity, idList, selected.keyEqualities, selected.negative, order, selected.equalities);
      if (!selected.fromCache) {
        // Only the rows that made the cut are loaded.
        prefetched = this.#prefetch(entity, idList, selected.wanted);
        if (prefetched && this.cache) for (const [id, grouped] of prefetched) this.cache.rows.set(id, grouped);
      }
    }
    return this.#filterNot(
      this.#materialize(entity, idList, selected.keyEqualities, selected.equalities, selected.fromCache, prefetched),
      selected.negative,
    );
  }

  /** Does this where have a `Query.not`? Whether it can be checked first depends on the key equalities the find records. */
  #notFirst(where: Record<string, unknown> | undefined): boolean {
    return Object.values(where ?? {}).some((value) => isNotCmp(value));
  }

  /**
   * The ids in `order`, cut to `order.limit`. The sort field and any
   * `Query.not` field are read in one batch for every candidate, and recorded
   * scoped to the find's key equalities, so a row moving into or out of the
   * cut wakes the run. A row without the field sorts last either way.
   */
  #ordered<E extends EntityDef>(
    entity: E,
    ids: string[],
    keyEqualities: { predicate: string; encoded: string }[],
    negative: [string, unknown][],
    order: FindOrder,
    equalities: { predicate: string; encoded: string }[] = keyEqualities,
  ): string[] {
    const record = (predicate: string) => {
      if (keyEqualities.length === 0) this.log.noteAttribute(predicate);
      else for (const equality of keyEqualities) this.log.noteScoped(equality.predicate, equality.encoded, predicate);
    };
    const triplesOf = (predicate: string): Triple[] => {
      record(predicate);
      const triples = this.base.matchSubjects
        ? this.base.matchSubjects(ids, predicate)
        : ids.flatMap((id) => this.base.match([id, predicate, undefined]));
      this.log.charge(triples.length);
      return triples;
    };
    const read = (predicate: string): Map<string, Value> => {
      record(predicate);
      const triples = this.base.matchSubjects
        ? this.base.matchSubjects(ids, predicate)
        : ids.flatMap((id) => this.base.match([id, predicate, undefined]));
      this.log.charge(triples.length);
      const values = new Map<string, Value>();
      for (const triple of triples) {
        if (this.access.allow && !this.access.allow(triple)) continue;
        values.set(triple[0], triple[2]);
      }
      return values;
    };
    let kept = ids;
    for (const [field, excluded] of negative) {
      // Only the ids to drop are kept, not every row's value.
      const dropped = new Set<string>();
      for (const triple of triplesOf(predicateOf(entity, field))) {
        if (this.access.allow && !this.access.allow(triple)) continue;
        if (holds(triple[2], excluded)) dropped.add(triple[0]);
      }
      if (dropped.size > 0) kept = kept.filter((id) => !dropped.has(id));
    }
    if (order.field) {
      const values = read(predicateOf(entity, order.field));
      const sign = order.direction === "desc" ? -1 : 1;
      // Two numbers, or two strings, order as their encodings do: compared
      // as they are, not encoded again for every row of every re-run. The
      // encoding's own order is kept exactly: -0 before 0, NaN where it
      // sorts, strings by code point (`compareEncoded`), not UTF-16 unit.
      const compareValues = (left: Value, right: Value): number => {
        if (typeof left === "number" && typeof right === "number" && !Number.isNaN(left) && !Number.isNaN(right) && !(left === 0 && right === 0)) {
          return left < right ? -1 : left > right ? 1 : 0;
        }
        if (typeof left === "string" && typeof right === "string") return compareEncoded(left, right);
        return compareEncoded(encodeValue(left), encodeValue(right));
      };
      kept = [...kept].sort((a, b) => {
        const left = values.get(a);
        const right = values.get(b);
        if (left === undefined || right === undefined) {
          if (left !== right) return left === undefined ? 1 : -1;
          return a < b ? -1 : a > b ? 1 : 0;
        }
        const compared = compareValues(left, right);
        if (compared !== 0) return compared * sign;
        return a < b ? -1 : a > b ? 1 : 0;
      });
    }
    if (order.limit === undefined) return kept;
    // Rows the caller may not see must not use up the limit: `limit(1)` is the
    // first row they can see, not the first row there is. A team-scoped find
    // has one answer for every row; otherwise each row is asked, in order,
    // until the limit is filled.
    const uniform = this.#uniformGrant(entity, equalities, kept);
    if (uniform === false) return [];
    if (uniform === true || !this.access.canSee) return kept.slice(0, order.limit);
    const granted = this.#narrowGrant(entity, equalities, keyEqualities, kept);
    if (granted) return kept.filter((id) => granted.has(id)).slice(0, order.limit);
    const cut: string[] = [];
    for (const id of kept) {
      if (cut.length >= order.limit) break;
      if (this.#visibleTo(id)) cut.push(id);
    }
    return cut;
  }

  /**
   * The ids a where matches, without loading the rows. A nested ref where uses
   * this so the target contributes its equality keys and not the whole entity.
   */
  #selectIds<E extends EntityDef>(
    entity: E,
    where: Where<E> | Record<string, unknown> | undefined,
    fields?: readonly string[],
    deferLoad = false,
  ): {
    idList: string[];
    /** Every plain equality: the access shortcut and the cache key read these. */
    equalities: { predicate: string; encoded: string }[];
    /** The equalities the read set records as their own keys. The rest are scoped by the first. */
    keyEqualities: { predicate: string; encoded: string }[];
    negative: [string, unknown][];
    fromCache: boolean;
    prefetched?: Map<string, Map<string, Triple[]>>;
    /** The fields to load for each row, when the find names them. */
    wanted?: string[];
  } {
    const entries = Object.entries(where ?? {});
    const positive: [string, unknown][] = [];
    const negative: [string, unknown][] = [];
    const semis: [string, Record<string, unknown>][] = [];
    const nests: [string, Record<string, unknown>][] = [];
    for (const [field, expected] of entries) {
      const builder = entity[field];
      if (!isMany(builder) && !(builder instanceof FieldBuilder)) {
        throw new FnQueryError("invalid_args", `${entityName(entity)} has no field "${field}".`);
      }
      if (isMany(builder)) {
        if (!isPlainRecord(expected)) {
          throw new FnQueryError("invalid_args", `${entityName(entity)}.${field} is a relation. Filter it with a where, for example { user: me }.`);
        }
        semis.push([field, expected]);
        continue;
      }
      if (builder instanceof FieldBuilder && builder.field.type === "ref") {
        const identity = identityOf(expected);
        if (identity !== undefined) {
          positive.push([field, { _id: identity }]);
          continue;
        }
      }
      if (isRefNest(builder, expected)) {
        nests.push([field, expected]);
        continue;
      }
      if (isNotCmp(expected)) negative.push([field, expected.not]);
      else positive.push([field, expected]);
    }
    if (positive.length === 0 && semis.length === 0 && nests.length === 0) warnFullScan(entity);

    const equalities: { predicate: string; encoded: string }[] = [];
    for (const [field, expected] of positive) {
      if (!Array.isArray(expected) && !isBound(expected)) {
        equalities.push({ predicate: predicateOf(entity, field), encoded: encodeValue(expected as Value) });
      }
    }
    const cacheKey = `${entityName(entity)}\u0000${canonicalJson(plainWhere(where ?? {}))}`;
    // Every field the where tests decides whether a row is in the list: a
    // write to any of them (a range or an IN list too, not only an equality)
    // means the cached list cannot be reused as it is.
    const reuseAlso = [...negative, ...positive].map(([field]) => predicateOf(entity, field));
    for (const [field, nested] of nests) reuseAlso.push(...refNestPredicates(entity, field, nested));
    // With two or more plain equalities, look up the one with the fewest rows
    // and check the others on those rows. The read set follows the same shape:
    // the driving equality is a key, the others are scoped to it.
    const plan = this.#plan(entity, positive);
    let keyEqualities = plan
      ? equalities.filter((equality) => equality.predicate === plan.drive.predicate && equality.encoded === plan.drive.encoded)
      : equalities;
    // A nested ref beside an equality may be resolved first and the equality
    // checked on its rows (`#nestFirst`). That choice needs the nest's rows, so
    // a cached id list cannot tell which keys to record: these finds run fresh.
    const nestCandidate = !plan && nests.length > 0 && equalities.length > 0;
    // A where that only tests the row's own fields decides each row alone, so
    // a write can only move the written rows in or out of the list.
    const patch =
      semis.length === 0 && nests.length === 0 ? (id: string) => this.#rowPasses(entity, id, positive, negative) : undefined;
    // A cached list is reused only for a where on the row's own fields: a
    // relation filter or a nested ref records its keys while it looks rows up,
    // and a reused list never looks them up.
    const selfContained = semis.length === 0 && nests.length === 0;
    const reused = nestCandidate || !selfContained ? undefined : this.#reuse(cacheKey, equalities, reuseAlso, patch);
    if (reused) {
      // The keys a fresh lookup records, recorded here too: without them the
      // next write to an IN list or a range field would not wake this run.
      for (const [field, expected] of positive) {
        if (plan?.fields.has(field)) continue;
        const predicate = predicateOf(entity, field);
        if (Array.isArray(expected)) {
          for (const value of expected) {
            if (value !== undefined && value !== null) this.log.noteEquality(predicate, encodeValue(value as Value));
          }
        } else if (isBound(expected)) {
          this.log.recordRange(predicate, encodeBound(expected));
        }
      }
      if (plan) {
        for (const check of plan.checks) this.log.noteScoped(plan.drive.predicate, plan.drive.encoded, check.predicate);
        for (const [field, bound] of plan.ranges) {
          this.log.recordRange(predicateOf(entity, field), encodeBound(bound), { filter: plan.drive.predicate, value: plan.drive.encoded });
        }
      }
      return { idList: reused, equalities, keyEqualities, negative, fromCache: true };
    }

    let ids: Set<string> | undefined;
    if (positive.length === 0 && semis.length === 0 && nests.length === 0) {
      ids = this.#scanAll(entity);
    } else {
      let rest = positive;
      let nestsLeft = nests;
      if (plan) {
        ids = this.#equality(plan.drive.predicate, plan.drive.value);
        for (const check of plan.checks) ids = this.#check(ids, plan.drive, check);
        for (const [field, bound] of plan.ranges) ids = this.#checkRange(ids, plan.drive, predicateOf(entity, field), bound);
        rest = positive.filter(([field]) => !plan.fields.has(field));
      } else if (nestCandidate) {
        // The nested refs resolve first; equalities they make cheaper are checked on their rows.
        const first = this.#nestFirst(entity, nests, positive, equalities);
        ids = first.ids;
        rest = positive.filter(([field]) => !first.checked.has(field));
        nestsLeft = [];
        if (first.scopes.length > 0) {
          keyEqualities = [...equalities.filter((equality) => !first.checkedPredicates.has(equality.predicate)), ...first.scopes];
        }
      }
      for (const [field, expected] of rest) {
        const matched = this.#constrain(predicateOf(entity, field), expected);
        ids = ids === undefined ? matched : intersect(ids, matched);
      }
      for (const [field, nested] of semis) {
        const matched = this.#semi(entity, field, nested);
        ids = ids === undefined ? matched : intersect(ids, matched);
      }
      const nestScopes: { predicate: string; encoded: string }[] = [];
      for (const [field, nested] of nestsLeft) {
        const targets: string[] = [];
        const matched = this.#refNest(entity, field, nested, targets);
        ids = ids === undefined ? matched : intersect(ids, matched);
        for (const id of targets) nestScopes.push({ predicate: predicateOf(entity, field), encoded: encodeValue({ _id: id }) });
      }
      // `where({ owner: { actor } })` alone: the rows are those whose owner is
      // the one user it resolved to, so field reads are scoped to that, like a
      // plain equality. Unscoped, each row's fields were their own keys, and
      // past the key budget they widened to every row's title, which woke
      // every person's list on any rename anywhere.
      if (keyEqualities.length === 0 && nestScopes.length > 0 && nestScopes.length <= NEST_SCOPES) keyEqualities = nestScopes;
    }
    const idList = [...(ids ?? [])].sort();
    // The fields the where matched on prove each row exists, so they load
    // even when the selection does not name them.
    // No selection: only what the where tests, which proves each row is
    // there; any other field loads for every row of the find when first read
    // (`#complete`). Counting a big team's open issues loaded every field of
    // each, over the read budget. With nothing plain to test, everything.
    const wanted = fields
      ? [...new Set([...fields, ...positive.map(([field]) => field)])]
      : positive.length > 0
        ? [...new Set(positive.map(([field]) => field))]
        : undefined;
    // An ordered or limited find loads its rows after the cut, not here.
    const prefetched = deferLoad ? undefined : this.#prefetch(entity, idList, wanted);
    if (this.cache && equalities.length > 0) {
      this.cache.lists.set(cacheKey, idList);
      if (prefetched) {
        for (const [id, grouped] of prefetched) this.cache.rows.set(id, grouped);
      } else {
        // A probe of a list field returns only the values that matched, not
        // the field: `tags = "api"` does not say which other tags the row has.
        const lists = new Set(
          Object.entries(entity)
            .filter(([, builder]) => builder instanceof FieldBuilder && builder.field.multiple)
            .map(([field]) => predicateOf(entity, field)),
        );
        for (const equality of equalities) {
          if (lists.has(equality.predicate)) continue;
          const triples = this.#probed.get(`${equality.predicate}\u0000${equality.encoded}`) ?? [];
          const byId = new Map<string, Triple[]>();
          for (const triple of triples) {
            const list = byId.get(triple[0]) ?? [];
            list.push(triple);
            byId.set(triple[0], list);
          }
          for (const [id, list] of byId) {
            let row = this.cache.rows.get(id);
            if (!row) {
              // Only the probed field is known: mark the row partial, so a read
              // of any other field loads it instead of finding nothing.
              this.cache.rows.set(id, (row = new Map()));
              PARTIAL.set(row, new Set());
            }
            // A field the row already holds stays as it is.
            const loaded = PARTIAL.get(row);
            if (!loaded || loaded.has(equality.predicate)) continue;
            row.set(equality.predicate, list);
            loaded.add(equality.predicate);
          }
        }
      }
    }
    return { idList, equalities, keyEqualities, negative, fromCache: false, prefetched, wanted };
  }

  /**
   * The order to look up a find's plain equalities: fewest rows first, from
   * the store's counts. Undefined with fewer than two, or a store that cannot
   * count (the client's view with pending writes), which keeps one lookup per
   * equality, intersected. The counts only choose the order, so a stale one
   * costs speed, never a wrong row.
   */
  #plan<E extends EntityDef>(
    entity: E,
    positive: [string, unknown][],
  ): { drive: PlanStep; checks: PlanStep[]; ranges: [string, Bound<unknown>][]; fields: Set<string> } | undefined {
    const plain = positive.filter(
      ([, expected]) => !Array.isArray(expected) && !isBound(expected) && expected !== undefined && expected !== null,
    );
    // A range beside an equality is checked on the equality's rows.
    const ranges = positive.filter(([, expected]) => isBound(expected)) as [string, Bound<unknown>][];
    if (plain.length === 0 || plain.length + ranges.length < 2) return undefined;
    const steps = plain.map(([field, expected]) => {
      const predicate = predicateOf(entity, field);
      return { field, predicate, encoded: encodeValue(expected as Value), value: expected as Value, rows: 0 };
    });
    const fields = new Set([...steps.map((step) => step.field), ...ranges.map(([field]) => field)]);
    if (this.knows) {
      // The client follows the server's choice, which its covered keys show.
      const drive = steps.find((step) => this.knows!(keyAV(step.predicate, step.encoded)));
      if (!drive) return undefined;
      return { drive, checks: steps.filter((step) => step !== drive), ranges, fields };
    }
    if (!this.base.count) return undefined;
    const cap = this.log.limits.maxReads + 1;
    for (const step of steps) step.rows = this.base.count(step.predicate, step.encoded, cap);
    steps.sort((a, b) => a.rows - b.rows);
    return { drive: steps[0]!, checks: steps.slice(1), ranges, fields };
  }

  /**
   * `where({ team: { name: "Web" }, status: "open" })`: resolve the nested
   * ref first (one team, its 1,000 issues). Then each plain equality is either
   * checked on those rows, scoped to the team in the read set, when that is
   * fewer rows than the equality matches, or looked up and intersected as
   * before. The client follows the choice the server's keys show.
   */
  #nestFirst<E extends EntityDef>(
    entity: E,
    nests: [string, Record<string, unknown>][],
    positive: [string, unknown][],
    equalities: { predicate: string; encoded: string }[],
  ): { ids: Set<string>; checked: Set<string>; checkedPredicates: Set<string>; scopes: { predicate: string; encoded: string }[] } {
    let ids: Set<string> | undefined;
    const scopes: { predicate: string; encoded: string }[] = [];
    for (const [field, nested] of nests) {
      const targets: string[] = [];
      const matched = this.#refNest(entity, field, nested, targets);
      ids = ids === undefined ? matched : intersect(ids, matched);
      const predicate = predicateOf(entity, field);
      for (const id of targets) scopes.push({ predicate, encoded: encodeValue({ _id: id }) });
    }
    let found = ids ?? new Set<string>();
    const checked = new Set<string>();
    const checkedPredicates = new Set<string>();
    if (scopes.length === 0) return { ids: found, checked, checkedPredicates, scopes };
    const cap = this.log.limits.maxReads + 1;
    for (const [field, expected] of positive) {
      if (Array.isArray(expected) || isBound(expected) || expected === undefined || expected === null) continue;
      const predicate = predicateOf(entity, field);
      const encoded = encodeValue(expected as Value);
      if (!equalities.some((equality) => equality.predicate === predicate && equality.encoded === encoded)) continue;
      const scoped = scopes.some((scope) => this.knows?.(keyAVA(scope.predicate, scope.encoded, predicate)));
      const checkHere = this.knows
        ? scoped && !this.knows(keyAV(predicate, encoded))
        : this.base.count !== undefined && found.size <= this.base.count(predicate, encoded, cap);
      if (!checkHere) continue;
      for (const scope of scopes) this.log.noteScoped(scope.predicate, scope.encoded, predicate);
      const list = [...found];
      const triples =
        list.length === 0
          ? []
          : this.base.matchValueIn
            ? this.base.matchValueIn(list, predicate, encoded)
            : list.flatMap((id) => this.base.match([id, predicate, expected as Value]));
      this.log.charge(triples.length);
      const next = new Set<string>();
      const kept: Triple[] = [];
      for (const triple of triples) {
        if (this.access.allow && !this.access.allow(triple)) continue;
        next.add(triple[0]);
        kept.push(triple);
        this.log.rememberCandidate(triple);
      }
      this.#probed.set(`${predicate}\u0000${encoded}`, kept);
      found = next;
      checked.add(field);
      checkedPredicates.add(predicate);
    }
    return { ids: found, checked, checkedPredicates, scopes: checked.size > 0 ? scopes : [] };
  }

  /** Keep the ids whose field is in the range: one batched read of that field for the ids. */
  #checkRange(ids: Set<string>, drive: PlanStep, predicate: string, bound: Bound<unknown>): Set<string> {
    const range = encodeBound(bound);
    this.log.recordRange(predicate, range, { filter: drive.predicate, value: drive.encoded });
    const list = [...ids];
    const triples =
      list.length === 0
        ? []
        : this.base.matchSubjects
          ? this.base.matchSubjects(list, predicate)
          : list.flatMap((id) => this.base.match([id, predicate, undefined]));
    this.log.charge(triples.length);
    const next = new Set<string>();
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      if (!encodedInRange(encodeValue(triple[2]), range)) continue;
      next.add(triple[0]);
      this.log.rememberCandidate(triple);
    }
    return next;
  }

  /** Keep the ids that also hold `check`: one point lookup per row, batched where the store can. */
  #check(ids: Set<string>, drive: PlanStep, check: PlanStep): Set<string> {
    this.log.noteScoped(drive.predicate, drive.encoded, check.predicate);
    const list = [...ids];
    const triples =
      list.length === 0
        ? []
        : this.base.matchValueIn
          ? this.base.matchValueIn(list, check.predicate, check.encoded)
          : list.flatMap((id) => this.base.match([id, check.predicate, check.value]));
    this.log.charge(triples.length);
    const next = new Set<string>();
    const kept: Triple[] = [];
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      next.add(triple[0]);
      kept.push(triple);
      this.log.rememberCandidate(triple);
    }
    this.#probed.set(`${check.predicate}\u0000${check.encoded}`, kept);
    return next;
  }

  /**
   * A `not` is applied to the rows the equalities already selected. Reading the
   * field through the row records one key for that equality, not one per row.
   */
  #filterNot<E extends EntityDef>(rows: EntityRow<E>[], negative: [string, unknown][]): EntityRow<E>[] {
    if (negative.length === 0) return rows;
    return rows.filter((row) =>
      negative.every(([field, excluded]) => {
        // A list field excludes the row when any of its values matches.
        const value = (row as Record<string, unknown>)[field];
        const values = Array.isArray(value) ? (value as Value[]) : [value as Value];
        return !values.some((item) => holds(item, excluded));
      }),
    );
  }

  /**
   * `where({ owner: { actor: me } })` — ids whose ref points at a target row
   * matching the nested where. The target where is an index lookup, then the
   * ref predicate is an index lookup on those ids.
   */
  #refNest<E extends EntityDef>(
    entity: E,
    field: string,
    nested: Record<string, unknown>,
    targets?: string[],
  ): Set<string> {
    const builder = entity[field];
    if (!(builder instanceof FieldBuilder)) return new Set();
    const target = refTarget(builder);
    if (!target) return new Set();
    if (Object.values(nested).some((value) => isNotCmp(value))) {
      const rows = this.#find(target, nested);
      if (rows.length === 0) return new Set();
      targets?.push(...rows.map((row) => row._id));
      return this.#constrain(
        predicateOf(entity, field),
        rows.map((row) => ({ _id: row._id })),
      );
    }
    const selected = this.#selectIds(target, nested);
    for (const equality of selected.keyEqualities) this.log.noteEquality(equality.predicate, equality.encoded);
    if (selected.fromCache) {
      for (const id of selected.idList) {
        const stored = this.cache?.rows.get(id);
        for (const equality of selected.equalities) {
          for (const triple of stored?.get(equality.predicate) ?? []) this.log.rememberCandidate(triple);
        }
      }
    }
    this.log.shipCandidates(selected.idList);
    if (selected.idList.length === 0) return new Set();
    targets?.push(...selected.idList);
    return this.#constrain(
      predicateOf(entity, field),
      selected.idList.map((id) => ({ _id: id })),
    );
  }

  /**
   * `where({ members: { user: me } })` — the parent ids that have a related
   * row matching the nested where. The nested where is an index lookup.
   */
  #semi<E extends EntityDef>(entity: E, field: string, nested: Record<string, unknown>): Set<string> {
    const many = entity[field];
    if (!isMany(many)) return new Set();
    const target = manyTarget(many);
    const rows = this.#find(target, nested);
    const ids = new Set<string>();
    for (const row of rows) {
      const value = (row as Record<string, unknown>)[many.field];
      if (isRef(value as Value)) ids.add((value as Ref)._id);
      else if (typeof value === "string") ids.add(value);
    }
    return ids;
  }

  /** True when the write cannot change which rows match the equalities. */
  #reuse(
    cacheKey: string,
    equalities: { predicate: string; encoded: string }[],
    also: string[] = [],
    patch?: (id: string) => boolean,
  ): string[] | undefined {
    if (!this.cache || !this.written || equalities.length === 0) return undefined;
    let idList = this.cache.lists.get(cacheKey);
    if (!idList) return undefined;
    const filters = new Set([...equalities.map((equality) => equality.predicate), ...also]);
    const moved: string[] = [];
    for (const [id, predicates] of this.written) {
      for (const predicate of predicates) {
        if (!filters.has(predicate)) continue;
        moved.push(id);
        break;
      }
    }
    if (moved.length > 0) {
      // A tested field changed. Without a per-row test the list is rebuilt;
      // with one, only the written rows are checked and moved in or out.
      if (!patch) return undefined;
      const members = new Set(idList);
      for (const id of moved) {
        if (patch(id)) members.add(id);
        else members.delete(id);
      }
      idList = [...members].sort();
      this.cache.lists.set(cacheKey, idList);
    }
    const inList = new Set(idList);
    for (const id of this.written.keys()) {
      if (!inList.has(id)) continue;
      this.cache.rows.set(id, this.#load(id));
    }
    return idList;
  }

  /** Does this one row pass the where's own-field conditions? Read from the store, not the cache. */
  #rowPasses<E extends EntityDef>(entity: E, id: string, positive: [string, unknown][], negative: [string, unknown][]): boolean {
    const values = (field: string): Value[] => {
      const triples = this.base.match([id, predicateOf(entity, field), undefined]);
      this.log.charge(triples.length);
      return triples.filter((triple) => !this.access.allow || this.access.allow(triple)).map((triple) => triple[2]);
    };
    for (const [field, expected] of positive) {
      const found = values(field);
      if (isBound(expected)) {
        const range = encodeBound(expected);
        if (!found.some((value) => encodedInRange(encodeValue(value), range))) return false;
      } else if (!found.some((value) => holds(value, expected))) return false;
    }
    for (const [field, excluded] of negative) {
      if (values(field).some((value) => holds(value, excluded))) return false;
    }
    return true;
  }

  #materialize<E extends EntityDef>(
    entity: E,
    idList: string[],
    keyEqualities: { predicate: string; encoded: string }[],
    equalities: { predicate: string; encoded: string }[],
    fromCache: boolean,
    prefetched?: Map<string, Map<string, Triple[]>>,
  ): EntityRow<E>[] {
    for (const equality of keyEqualities) this.log.noteEquality(equality.predicate, equality.encoded);
    const rows: EntityRow<E>[] = [];
    const returned: string[] = [];
    // A nested ref resolved to its row (`owner: { actor }` → user_7) is an
    // equality for this too.
    const known = new Set(equalities.map((equality) => `${equality.predicate}\u0000${equality.encoded}`));
    const allEqualities = [...equalities, ...keyEqualities.filter((equality) => !known.has(`${equality.predicate}\u0000${equality.encoded}`))];
    const uniform = this.#uniformGrant(entity, allEqualities, idList);
    if (uniform === false) return [];
    // Not one answer for every row, but one field that decides each.
    const granted = uniform === undefined ? this.#narrowGrant(entity, allEqualities, keyEqualities, idList) : undefined;
    // A row field read is scoped by the keys: `title` on the rows of team_7.
    for (const id of idList) this.log.scoped.set(id, keyEqualities);
    let hidden = false;
    for (const id of idList) {
      // Narrowed: a row whose field is not the caller's is not in the find,
      // as if a where left it out. Not hidden: a hidden row's writes do not
      // wake the run, and the field that decides is read here, so a row
      // that becomes the caller's must.
      if (granted && !granted.has(id)) continue;
      const grouped = fromCache ? this.cache?.rows.get(id) : prefetched?.get(id);
      // A team-scoped find has one grant answer for every row. Otherwise each
      // row is asked — a cached one too: the write that caused this re-run may
      // have changed what the rule reads (an issue turned into a draft) without
      // touching the fields that found it.
      const row = granted
        ? grouped
          ? this.#proxy(entity, id, grouped)
          : this.#get(entity, id, false)
        : grouped
          ? uniform === true
            ? this.#proxy(entity, id, grouped)
            : this.#fromGrouped(entity, id, grouped)
          : this.#get(entity, id, false);
      if (!row) {
        hidden = true;
        this.hiddenRows.add(id);
        this.log.hidden.add(id);
        continue;
      }
      rows.push(row);
      if (fromCache && this.cache) {
        const stored = this.cache.rows.get(id);
        for (const equality of equalities) {
          for (const triple of stored?.get(equality.predicate) ?? []) this.log.rememberCandidate(triple);
        }
      }
      returned.push(id);
    }
    // Some rows of this find are not the caller's to see. One key for the
    // whole find (`title` on every row with priority 4) would wake this run
    // for rows it never read: per-row keys for the rows it shows instead.
    // Rows entering the find still wake it through the find's own keys.
    if (hidden) for (const id of idList) this.log.scoped.delete(id);
    this.log.shipCandidates(returned);
    return rows;
  }

  /**
   * True when every row of this equality find is visible, false when none are,
   * and undefined when each row still has to be asked. A team membership
   * policy with `find({ team })` is one answer, not one per row.
   */
  /**
   * The rows of an equality find this caller may see, decided by one field
   * when the rule narrows to it (`narrowAccess`): the ids whose field points
   * at one of the caller's users. Undefined when it does not narrow, or off
   * the server. The field's reads are recorded as the find's, scoped like
   * its other fields: a row coming to be the caller's wakes the run.
   */
  #narrowGrant<E extends EntityDef>(
    entity: E,
    equalities: { predicate: string; encoded: string }[],
    keyEqualities: { predicate: string; encoded: string }[],
    ids: string[],
  ): Set<string> | undefined {
    const actorId = this.access.actorId;
    if (!this.access.canSee || !actorId || ids.length === 0 || equalities.length === 0) return undefined;
    const narrow = narrowAccess(this.base, entity, actorId, equalities, this.access.facts);
    if (!narrow) return undefined;
    this.log.noteEquality(narrow.actorPredicate, encodeValue({ _id: narrow.actorId }));
    if (keyEqualities.length === 0) this.log.noteAttribute(narrow.predicate);
    else for (const equality of keyEqualities) this.log.noteScoped(equality.predicate, equality.encoded, narrow.predicate);
    const triples = this.base.matchSubjects ? this.base.matchSubjects(ids, narrow.predicate) : ids.flatMap((id) => this.base.match([id, narrow.predicate, undefined]));
    this.log.charge(triples.length);
    const granted = new Set<string>();
    for (const [id, , value] of triples) {
      const target = refId(value);
      if (target !== undefined && narrow.targets.has(target)) granted.add(id);
    }
    return granted;
  }

  #uniformGrant<E extends EntityDef>(
    entity: E,
    equalities: { predicate: string; encoded: string }[],
    ids: string[],
  ): boolean | undefined {
    if (!this.access.canSee) return ids.length > 0 && equalities.length > 0 ? true : undefined;
    const actorId = this.access.actorId;
    if (!actorId || ids.length === 0 || equalities.length === 0) return undefined;
    return uniformAccess(this.base, entity, actorId, equalities, this.access.facts);
  }

  /** One query per attribute for the whole id list, instead of one query per row. */
  #prefetch<E extends EntityDef>(
    entity: E,
    ids: string[],
    fields?: readonly string[],
  ): Map<string, Map<string, Triple[]>> | undefined {
    if (!this.base.matchSubjects || ids.length < 2) return undefined;
    const grouped = new Map<string, Map<string, Triple[]>>();
    const all = fieldNames(entity);
    const names = fields ? all.filter((field) => fields.includes(field)) : all;
    const loaded = fields ? new Set(names.map((field) => predicateOf(entity, field))) : undefined;
    for (const field of names) {
      const predicate = predicateOf(entity, field);
      const triples = this.base.matchSubjects(ids, predicate);
      this.log.charge(triples.length);
      for (const triple of triples) {
        if (this.access.allow && !this.access.allow(triple)) continue;
        let row = grouped.get(triple[0]);
        if (!row) grouped.set(triple[0], (row = new Map()));
        const list = row.get(predicate) ?? [];
        list.push(triple);
        row.set(predicate, list);
      }
    }
    // A row loaded for some fields only remembers which, so a read of any
    // other loads it then, for every row of this find (see `#complete`).
    if (loaded) {
      const batch = { ids, rows: grouped, loaded: new Set(loaded) };
      for (const row of grouped.values()) {
        PARTIAL.set(row, new Set(loaded));
        BATCH.set(row, batch);
      }
    }
    return grouped;
  }

  #fromGrouped<E extends EntityDef>(
    entity: E,
    subject: string,
    grouped: Map<string, Triple[]> | undefined,
  ): EntityRow<E> | null {
    if (!this.#visibleTo(subject)) return null;
    if (!grouped || grouped.size === 0) return null;
    return this.#proxy(entity, subject, grouped);
  }

  #scanAll(entity: EntityDef): Set<string> {
    const fields = Object.entries(entity).filter(
      (entry): entry is [string, FieldBuilder<never, boolean, boolean>] => entry[1] instanceof FieldBuilder,
    );
    const seed =
      fields.find(([, builder]) => !builder.field.optional && !builder.field.multiple) ?? fields[0];
    if (!seed) return new Set();
    const predicate = predicateOf(entity, seed[0]);
    this.log.noteAttribute(predicate);
    const triples = this.base.match([undefined, predicate, undefined]);
    this.log.charge(triples.length);
    const ids = new Set<string>();
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      ids.add(triple[0]);
      this.log.rememberCandidate(triple);
    }
    return ids;
  }

  #constrain(predicate: string, expected: unknown): Set<string> {
    if (Array.isArray(expected)) {
      const ids = new Set<string>();
      for (const value of expected) {
        for (const id of this.#equality(predicate, value as Value)) ids.add(id);
      }
      return ids;
    }
    if (isBound(expected)) return this.#range(predicate, expected);
    return this.#equality(predicate, expected as Value);
  }

  #equality(predicate: string, value: Value): Set<string> {
    if (value === undefined || value === null) return new Set();
    const encoded = encodeValue(value);
    this.log.noteEquality(predicate, encoded);
    const triples = this.base.match([undefined, predicate, value]);
    this.log.charge(triples.length);
    const ids = new Set<string>();
    const kept: Triple[] = [];
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      ids.add(triple[0]);
      kept.push(triple);
      this.log.rememberCandidate(triple);
    }
    this.#probed.set(`${predicate}\u0000${encoded}`, kept);
    return ids;
  }

  #range(predicate: string, bound: Bound<unknown>): Set<string> {
    const range = encodeBound(bound);
    this.log.recordRange(predicate, range);
    const triples = readRange(this.base, predicate, range);
    this.log.charge(triples.length);
    const ids = new Set<string>();
    for (const triple of triples) {
      if (this.access.allow && !this.access.allow(triple)) continue;
      ids.add(triple[0]);
      this.log.rememberCandidate(triple);
    }
    return ids;
  }

  /** Load one predicate into a row the prefetch only partly loaded. */
  #complete(subject: string, grouped: Map<string, Triple[]>, predicate: string): void {
    const loaded = PARTIAL.get(grouped);
    if (!loaded || loaded.has(predicate)) return;
    const batch = BATCH.get(grouped);
    if (batch && !batch.loaded.has(predicate) && this.base.matchSubjects) {
      batch.loaded.add(predicate);
      const triples = this.base.matchSubjects(batch.ids, predicate);
      this.log.charge(triples.length);
      const allow = this.access.allow;
      const found = new Map<string, Triple[]>();
      for (const triple of triples) {
        if (allow && !allow(triple)) continue;
        const list = found.get(triple[0]);
        if (list) list.push(triple);
        else found.set(triple[0], [triple]);
      }
      for (const [id, row] of batch.rows) {
        const marks = PARTIAL.get(row);
        if (!marks || marks.has(predicate)) continue;
        marks.add(predicate);
        const kept = found.get(id);
        if (kept) row.set(predicate, kept);
      }
      return;
    }
    loaded.add(predicate);
    const triples = this.base.match([subject, predicate, undefined]);
    this.log.charge(triples.length);
    const allow = this.access.allow;
    const kept = allow ? triples.filter((triple) => allow(triple)) : triples;
    if (kept.length > 0) grouped.set(predicate, kept);
  }

  #proxy<E extends EntityDef>(
    entity: E,
    subject: string,
    grouped: Map<string, Triple[]>,
  ): EntityRow<E> {
    // One handler object per row, with its methods on a shared prototype: a
    // closure per trap per row was most of what a re-run allocated.
    return new Proxy({ _id: subject }, new RowHandler(this.#rowAccess, entity, subject, grouped)) as unknown as EntityRow<E>;
  }

  /** What a row handler needs from this run, made once per run. */
  readonly #rowAccess: RowAccess = {
    read: (entity, subject, grouped, field) => {
      const builder = entity[field];
      if (!(builder instanceof FieldBuilder)) return undefined;
      const actorId = this.access.actorId;
      // Through the recording view: what a field rule reads (the owner, for
      // an owner-only field) is part of what this answer depends on. Read
      // through the plain store, a change of owner left the field as it was.
      if (actorId && !fieldReadable(this.#recording, entity, actorId, subject, field, this.access.facts)) return undefined;
      const predicate = predicateOf(entity, field);
      this.#complete(subject, grouped, predicate);
      const triples = grouped.get(predicate) ?? [];
      this.log.noteField(subject, predicate, triples);
      return shapeField(builder, triples);
    },
    all: (entity, subject, grouped) => {
      for (const field of fieldNames(entity)) this.#complete(subject, grouped, predicateOf(entity, field));
      const triples: Triple[] = [];
      for (const list of grouped.values()) triples.push(...list);
      this.log.noteEntity(subject, triples);
    },
  };
}

function shapeField(builder: AnyFieldBuilder, triples: Triple[]): unknown {
  if (builder.field.type === "collab") {
    const stored = triples[0]?.[2];
    return collabPlainText(typeof stored === "string" ? stored : undefined);
  }
  const values = [...triples]
    .sort((a, b) => {
      return compareEncoded(encodeValue(a[2]), encodeValue(b[2]));
    })
    .map((triple) => cloneOut(triple[2]));
  if (builder.field.multiple) return values;
  return values[0];
}

function cloneOut(value: Value): unknown {
  if (isRef(value)) return { _id: value._id };
  if (typeof value === "object") return JSON.parse(canonicalJson(value)) as unknown;
  return value;
}

function holds(actual: Value | undefined, expected: unknown): boolean {
  if (Array.isArray(expected)) return expected.some((item) => holds(actual, item));
  if (actual === undefined || expected === undefined) return false;
  if (isRef(actual) && isRef(expected as Value)) return actual._id === (expected as Ref)._id;
  return actual === expected;
}

function plainWhere(where: object): unknown {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where)) out[key] = plainValue(value);
  return out;
}

function plainValue(value: unknown): unknown {
  if (isNotCmp(value)) return { not: plainValue(value.not) };
  if (Array.isArray(value)) return value.map((item) => plainValue(item));
  return value;
}

function querySets(db: QueryDb, schema: BuiltSchema, me: Id): QuerySets<Record<string, EntityDef>> {
  const sets: Record<string, QueryModel<EntityDef>> = {};
  for (const [name, entity] of Object.entries(schema.entities)) {
    sets[collectionName(name)] = queryModel(db, entity, me);
  }
  return sets;
}

function queryModel<E extends EntityDef>(db: QueryDb, entity: E, me: Id): QueryModel<E> {
  return {
    where(where: QueryWhere<E>) {
      const spec = coerceWhere(entity, where as Record<string, unknown>, me);
      // `.select()`, `.orderBy()` and `.limit()` are called in the same tick,
      // before this find runs, so the find knows which fields to load, in what
      // order, and how many rows.
      let fields: string[] | undefined;
      const order: FindOrder = {};
      const promise = Promise.resolve().then(() => db.find(entity, spec, fields, order.field || order.limit !== undefined ? order : undefined));
      // The chain returns itself, so it is declared before it is built.
      let found: unknown;
      found = Object.assign(promise, {
        select(shape: Record<string, unknown>) {
          fields = Object.keys(shape).filter((key) => shape[key] !== false && entity[key] instanceof FieldBuilder);
          return promise.then((rows) => Promise.all(rows.map((row) => projectRow(db, entity, row as { _id: string }, shape))));
        },
        orderBy(field: string, direction: "asc" | "desc" = "asc") {
          const builder = entity[field];
          if (!(builder instanceof FieldBuilder) || builder.field.multiple) {
            throw new FnQueryError("invalid_args", `${entityName(entity)} cannot be ordered by "${field}": order by a single-valued field.`);
          }
          order.field = field;
          order.direction = direction;
          return found;
        },
        limit(count: number) {
          if (!Number.isInteger(count) || count < 0) throw new FnQueryError("invalid_args", "limit takes a whole number of rows.");
          order.limit = count;
          return found;
        },
      });
      return found;
    },
    get(id: Id | Ref) {
      const promise = Promise.resolve().then(() => db.get(entity, id));
      return Object.assign(promise, {
        select(shape: Record<string, unknown>) {
          return promise.then((row) => (row ? projectRow(db, entity, row as { _id: string }, shape) : null));
        },
      });
    },
    follow(row: EntityRow<E> | readonly EntityRow<E>[], field: string) {
      return Promise.resolve(db.follow(entity, row as EntityRow<E>, field as never));
    },
  } as unknown as QueryModel<E>;
}

function coerceWhere(entity: EntityDef, where: Record<string, unknown>, me: Id): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(where)) {
    const builder = entity[field];
    if (isMany(builder) && isPlainRecord(value)) {
      spec[field] = coerceWhere(manyTarget(builder), value, me);
      continue;
    }
    if (builder instanceof FieldBuilder && builder.field.type === "ref") {
      const identity = identityOf(value);
      if (identity !== undefined) {
        spec[field] = { _id: identity };
        continue;
      }
    }
    if (isRefNest(builder, value)) {
      const target = refTarget(builder as AnyFieldBuilder);
      if (!target) {
        throw new FnQueryError("invalid_args", `${entityName(entity)}.${field} is a ref without a target.`);
      }
      spec[field] = coerceWhere(target, value, me);
      continue;
    }
    spec[field] = coerceCmp(entity, field, value, me);
  }
  return spec;
}

/**
 * Build the select shape. Reading a field on the row records that triple.
 * A nested object follows a ref or a many-relation, and only those fields.
 */
async function projectRow(
  db: QueryDb,
  entity: EntityDef,
  row: { _id: string },
  shape: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // Every row carries its id, selected or not.
  const out: Record<string, unknown> = { _id: row._id };
  const record = row as Record<string, unknown>;
  for (const [key, spec] of Object.entries(shape)) {
    if (spec === false || spec === undefined) continue;
    const builder = entity[key];
    if (isMany(builder)) {
      const target = manyTarget(builder);
      const related = await db.find(target, { [builder.field]: { _id: record._id } });
      out[key] =
        spec === true
          ? related
          : await Promise.all(related.map((child) => projectRow(db, target, child, spec as Record<string, unknown>)));
      continue;
    }
    if (builder instanceof FieldBuilder && builder.field.type === "ref" && isPlainRecord(spec)) {
      const value = record[key];
      if (!isRef(value as Value)) {
        out[key] = null;
        continue;
      }
      const target = refTarget(builder);
      if (!target) {
        out[key] = null;
        continue;
      }
      const child = await db.get(target, value as Ref);
      out[key] = child ? await projectRow(db, target, child, spec) : null;
      continue;
    }
    out[key] = record[key];
  }
  return out;
}

function coerceCmp(entity: EntityDef, field: string, value: unknown, me: Id): unknown {
  if (isNotCmp(value)) return { not: coerceCmp(entity, field, value.not, me) };
  const builder = entity[field];
  const isRefField = builder instanceof FieldBuilder && builder.field.type === "ref";
  // A ref is stored as `{ _id }`. The types accept a plain id for it, so a
  // string means that id, alone or in a list; compared as a string it matched
  // nothing.
  if (Array.isArray(value)) return isRefField ? value.map((item) => coerceCmp(entity, field, item, me)) : value;
  if (isBound(value)) return value;
  if (isRefField && typeof value === "string") return { _id: value };
  const identity = identityOf(value);
  if (builder instanceof FieldBuilder && builder.field.type === "ref" && identity !== undefined) {
    return { _id: identity };
  }
  return value;
}

/** An entity or a ref compares by `_id`. A where-object has no `_id`. */
function identityOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (!("_id" in value)) return undefined;
  const id = (value as { _id?: unknown })._id;
  return typeof id === "string" ? id : undefined;
}

/** A ref filtered by the target's fields. `{ _id }` stays a ref equality. */
function isRefNest(builder: unknown, expected: unknown): expected is Record<string, unknown> {
  return (
    builder instanceof FieldBuilder &&
    builder.field.type === "ref" &&
    isPlainRecord(expected) &&
    !isRef(expected as Value)
  );
}

/** Predicates a nested ref where reads, so a later write of one of them misses the cache. */
function refNestPredicates(entity: EntityDef, field: string, nested: Record<string, unknown>): string[] {
  const out = [predicateOf(entity, field)];
  const builder = entity[field];
  if (!(builder instanceof FieldBuilder)) return out;
  const target = refTarget(builder);
  if (!target) return out;
  for (const [key, value] of Object.entries(nested)) {
    const child = target[key];
    if (isMany(child) && isPlainRecord(value)) {
      out.push(predicateOf(manyTarget(child), child.field));
      continue;
    }
    if (isRefNest(child, value)) out.push(...refNestPredicates(target, key, value));
    else if (child instanceof FieldBuilder) out.push(predicateOf(target, key));
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isNotCmp(value) && !isBound(value);
}

function isBound(value: unknown): value is Bound<unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 && keys.every((key) => key === "gt" || key === "gte" || key === "lt" || key === "lte")
  );
}

function fieldNames(entity: EntityDef): string[] {
  return Object.entries(entity)
    .filter((entry) => entry[1] instanceof FieldBuilder)
    .map(([name]) => name);
}

function intersect(left: Set<string>, right: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const id of left) if (right.has(id)) out.add(id);
  return out;
}

// -----------------------------------------------------------------------------
// query()
// -----------------------------------------------------------------------------

// `any` so a registry can hold queries whose args differ. The function
// parameter is checked at each call site, not through the registry.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function encodeBound(bound: Bound<unknown>): EncodedRange {
  const range: EncodedRange = {};
  if (bound.gt !== undefined) range.gt = encodeValue(bound.gt as Value);
  if (bound.gte !== undefined) range.gte = encodeValue(bound.gte as Value);
  if (bound.lt !== undefined) range.lt = encodeValue(bound.lt as Value);
  if (bound.lte !== undefined) range.lte = encodeValue(bound.lte as Value);
  return range;
}

/** How a find is ordered and cut, from `.orderBy()` and `.limit()`. */
type FindOrder = { field?: string; direction?: "asc" | "desc"; limit?: number };

type RowAccess = {
  read(entity: EntityDef, subject: string, grouped: Map<string, Triple[]>, field: string): unknown;
  all(entity: EntityDef, subject: string, grouped: Map<string, Triple[]>): void;
};

/** The traps of a row proxy. Each field is read and recorded once per row. */
class RowHandler implements ProxyHandler<{ _id: string }> {
  #values?: Map<string, unknown>;
  constructor(
    private readonly access: RowAccess,
    private readonly entity: EntityDef,
    private readonly subject: string,
    private readonly grouped: Map<string, Triple[]>,
  ) {}

  #read(field: string): unknown {
    const values = (this.#values ??= new Map());
    if (values.has(field)) return values.get(field);
    const value = this.access.read(this.entity, this.subject, this.grouped, field);
    values.set(field, value);
    return value;
  }

  get(_target: { _id: string }, prop: string | symbol): unknown {
    if (prop === "_id") return this.subject;
    if (typeof prop !== "string") return undefined;
    return this.#read(prop);
  }

  has(_target: { _id: string }, prop: string | symbol): boolean {
    if (prop === "_id") return true;
    if (typeof prop !== "string" || !(prop in this.entity)) return false;
    this.#read(prop);
    return true;
  }

  ownKeys(): string[] {
    this.access.all(this.entity, this.subject, this.grouped);
    return ["_id", ...fieldNames(this.entity)];
  }

  getOwnPropertyDescriptor(_target: { _id: string }, prop: string | symbol): PropertyDescriptor | undefined {
    if (prop === "_id") return { configurable: true, enumerable: true, writable: false, value: this.subject };
    if (typeof prop !== "string" || !(prop in this.entity)) return undefined;
    return { configurable: true, enumerable: true, writable: true, value: this.#read(prop) };
  }
}

/** One plain equality of a find, with the store's row count for it. */
type PlanStep = { field: string; predicate: string; encoded: string; value: Value; rows: number };

export type AnyFunctionQuery = FunctionQuery<any, any>;

export type FunctionQueryResult<Q> = Q extends FunctionQuery<any, infer R> ? R : never;

export class FunctionQuery<Args extends object, Result> {
  readonly kind = "function-query" as const;
  readonly fn: (sets: QuerySets<Record<string, EntityDef>>, ctx: QueryCtx, args: Args) => Result | Promise<Result>;
  /** True when the function reads `actor`. Those executions are not shared across callers. */
  readonly readsMe: boolean;
  hash: string;

  constructor(
    fn: (sets: QuerySets<Record<string, EntityDef>>, ctx: QueryCtx, args: Args) => Result | Promise<Result>,
    hash?: string,
  ) {
    this.fn = fn;
    this.readsMe = readsCaller(fn);
    this.hash = hash ?? hashText(fn.toString());
  }

  /** The build stamps the source hash so client and server agree after bundling. */
  stamp(hash: string): void {
    this.hash = hash;
  }
}

/**
 * `Query.not("done")` keeps the literal, so a `oneOf` rejects `Query.not("dne")`.
 * A function query is `app.query`, on the value `Schema.configure(...).build` returns.
 */
export const Query = {
  not<const T extends string | number | boolean>(value: T | readonly T[]): { readonly not: T | readonly T[] } {
    return { not: value };
  },
};

/**
 * May this function read the caller? This decides, before any run, whether
 * callers can share an execution, so it errs toward "yes": a query is shared
 * only when its source shows it cannot reach `actor` — no second parameter, a
 * destructured one that does not name `actor`, or a named one the body never
 * mentions (`_ctx`). A rest parameter, `arguments`, or anything this reader
 * does not understand counts as reading it. The run itself enforces the
 * answer: see `executeFunctionQuery`'s `shared`.
 */
export function readsCaller(fn: Function): boolean {
  const source = fn.toString();
  const parsed = parameters(source);
  if (!parsed) return true;
  const { params, body } = parsed;
  if (params.slice(0, 2).some((param) => param.startsWith("..."))) return true;
  if (/\barguments\b/.test(body)) return true;
  const ctx = params[1]?.replace(/=[\s\S]*$/, "").trim();
  if (!ctx) return false;
  if (ctx.startsWith("{")) return ctx.includes("...") || /\bactor\b/.test(ctx);
  if (!/^[A-Za-z_$][\w$]*$/.test(ctx)) return true;
  return new RegExp(`(?<![\\w$.])${ctx.replace(/\$/g, "\\$")}(?![\\w$])`).test(body);
}

/** The parameter list and the rest of a function's source, or undefined when it does not parse. */
function parameters(source: string): { params: string[]; body: string } | undefined {
  let text = source.trim().replace(/^async(?=[\s(])\s*/, "");
  const single = /^([A-Za-z_$][\w$]*)\s*=>/.exec(text);
  if (single) return { params: [single[1]!], body: text.slice(single[0].length) };
  text = text.replace(/^function\s*\*?\s*[\w$]*\s*/, "");
  if (!text.startsWith("(")) return undefined;
  let depth = 0;
  let quote: string | undefined;
  const params: string[] = [];
  let current = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      current += char;
      if (char === "\\") current += text[++index] ?? "";
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(" || char === "{" || char === "[") {
      depth++;
      if (depth === 1 && char === "(") continue;
    } else if (char === ")" || char === "}" || char === "]") {
      depth--;
      if (depth === 0 && char === ")") {
        if (current.trim()) params.push(current.trim());
        return { params, body: text.slice(index + 1) };
      }
    } else if (char === "," && depth === 1) {
      params.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  return undefined;
}

export function isFunctionQuery(value: unknown): value is FunctionQuery<object, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: string }).kind === "function-query"
  );
}

export type QueryRegistry = {
  get(hash: string): AnyFunctionQuery | undefined;
};

/**
 * The server registry: hash → the function this build compiled. Stamps each
 * current hash. `previous` keeps last deploy's hashes runnable for one grace
 * period; they are not stamped onto the function, so new callers still send
 * the current hash.
 */
export function defineRegistry(
  entries: Record<string, AnyFunctionQuery>,
  options?: { previous?: Record<string, AnyFunctionQuery> },
): QueryRegistry {
  const map = new Map<string, AnyFunctionQuery>();
  const add = (hash: string, fn: AnyFunctionQuery, stamp: boolean) => {
    if (!isFunctionQuery(fn)) {
      throw new Error(`Registry entry "${hash}" is not an app.query() function.`);
    }
    if (stamp) fn.stamp(hash);
    if (map.has(hash)) throw new Error(`Duplicate function query hash "${hash}".`);
    map.set(hash, fn);
  };
  for (const [hash, fn] of Object.entries(entries)) add(hash, fn, true);
  for (const [hash, fn] of Object.entries(options?.previous ?? {})) {
    if (!map.has(hash)) add(hash, fn, false);
  }
  return {
    get(hash: string) {
      return map.get(hash);
    },
  };
}

/** Triples every function-query run in this process has read, for benches. */
export const triplesRead = { count: 0 };

export type ExecutedQuery = {
  /**
   * Rows a find reached that the caller may not see. A write to one wakes
   * this run only through what decides its visibility (recorded as its own
   * keys), not through the find's keys: hidden, it cannot change the result.
   */
  hidden?: ReadonlySet<string>;
  result: unknown;
  resultJson: string;
  /** When the result is an array: each element's canonical JSON, so a re-run can send only the rows that changed. */
  elements?: string[];
  triples: Triple[];
  read: SealedReadSet;
};

/**
 * Ids and rows from the last equality `find` in this execution.
 * A later write that does not change who matches reloads only the entities it touched.
 */
export type FindCache = {
  lists: Map<string, string[]>;
  rows: Map<string, Map<string, Triple[]>>;
};

/**
 * Run one function against `store`. `access` is how the server installs the
 * caller's policy: the hooks see a recording view of the store, so permission
 * reads join the read set. The client passes no access — its store is already
 * filtered to what it was allowed to hold.
 */
export async function executeFunctionQuery(options: {
  query: AnyFunctionQuery;
  args: object;
  store: Readable;
  schema: BuiltSchema;
  limits?: Partial<FnLimits>;
  /** When false, keep every fine key. The client does; the server widens. */
  widen?: boolean;
  access?: (log: ReadCapture) => FnAccess;
  /** The connection's caller. Local runs pass the client's actor. Not a query argument. */
  actorId?: Id;
  /** Reused across re-runs of the same execution. */
  cache?: FindCache;
  /** Predicates this re-run's write changed, per entity. Absent on the first run. */
  written?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The read-set keys the server recorded for this query, on the client. A
   * find with several equalities then starts from the one the server started
   * from, so the local run records the same keys and counts as covered. The
   * client's counts come from a partial cache and could choose differently.
   * Absent on the server, which chooses from its own counts.
   */
  knows?: (key: string) => boolean;
}): Promise<ExecutedQuery> {
  const limits = resolveFnLimits(options.limits);
  const log = new ReadCapture(options.query.hash, limits, performance.now());
  const access = options.access?.(log) ?? {};
  const db = new QueryDb(options.store, log, access, options.cache, options.written, options.knows);
  const sets = querySets(db, options.schema, options.actorId ?? "");
  let returned: unknown;
  try {
    const actor = callerActor(options.store, options.schema.entities, options.actorId);
    // A run that records what it asks about its caller records reading `actor`
    // as "who I am": nobody else gives that answer, so the run is theirs alone.
    const facts = access.facts;
    const actorId = options.actorId ?? "";
    const ctx = facts
      ? {
          get actor() {
            noteMe(facts, actorId);
            return actor;
          },
        }
      : { actor };
    returned = await options.query.fn(sets, ctx, options.args as never);
  } catch (cause) {
    if (cause instanceof FnQueryError) throw cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new FnQueryError("failed", `Function query "${options.query.hash}" threw: ${detail}`);
  }
  log.check();
  let resultJson: string;
  let elements: string[] | undefined;
  try {
    if (Array.isArray(returned)) {
      elements = returned.map((entry) => encodeCanonical(entry, false) ?? "null");
      resultJson = `[${elements.join(",")}]`;
    } else {
      resultJson = canonicalJson(returned);
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new FnQueryError(
      "invalid_result",
      `Function query "${options.query.hash}" must return JSON (${detail}).`,
    );
  }
  const read = log.seal(options.schema, options.widen !== false);
  return {
    result: JSON.parse(resultJson) as unknown,
    resultJson,
    ...(elements ? { elements } : {}),
    triples: [...log.shipped.values()],
    read,
    ...(db.hiddenRows.size > 0 ? { hidden: db.hiddenRows } : {}),
  };
}

/** One change to a list result: at `at` in the previous list, `remove` rows go and `insert` come in. */
export type ResultSplice = { at: number; remove: number; insert: number };

/** Past this many rows added or removed, a list result is sent whole. */
const MAX_EDITS = 16;

/**
 * The changes between two list results, from each element's canonical JSON,
 * as splices on the previous list in order (Myers' diff). One splice covering
 * everything from the first change to the last made a board whose row left at
 * the top while another came in at the bottom resend nearly every row.
 * Undefined past `MAX_EDITS` rows added or removed.
 */
export function resultSplices(prev: readonly string[], next: readonly string[]): ResultSplice[] | undefined {
  const n = prev.length;
  const m = next.length;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && prev[x] === next[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return undefined;
  // Walk back: each step removed a previous row or inserted a next one.
  const removed: boolean[] = new Array(n).fill(false);
  const inserted: boolean[] = new Array(m).fill(false);
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const before = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && before[offset + k - 1]! < before[offset + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = before[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    if (down) inserted[prevY] = true;
    else removed[prevX] = true;
    x = prevX;
    y = prevY;
  }
  // Runs of removed and inserted rows between kept ones become splices.
  const splices: ResultSplice[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if ((i < n && removed[i]) || (j < m && inserted[j])) {
      const at = i;
      let remove = 0;
      let insert = 0;
      while (i < n && removed[i]) {
        i++;
        remove++;
      }
      while (j < m && inserted[j]) {
        j++;
        insert++;
      }
      while (i < n && removed[i]) {
        i++;
        remove++;
      }
      const last = splices[splices.length - 1];
      if (last && last.at + last.remove === at) {
        last.remove += remove;
        last.insert += insert;
      } else {
        splices.push({ at, remove, insert });
      }
      continue;
    }
    i++;
    j++;
  }
  return splices;
}

/**
 * Apply a row patch to the previous result. The caller checks the hash of
 * what comes out against the message's `resultHash`.
 */
export function applyResultPatch(prev: unknown, splices: readonly { at: number; remove: number; insert: unknown[] }[]): unknown[] | undefined {
  if (!Array.isArray(prev)) return undefined;
  const next = prev.slice();
  // From the last: each splice's `at` is a position in the previous list.
  for (let index = splices.length - 1; index >= 0; index--) {
    const splice = splices[index]!;
    if (splice.at > prev.length || splice.at + splice.remove > prev.length) return undefined;
    next.splice(splice.at, splice.remove, ...splice.insert);
  }
  return next;
}

import { FunctionMutation } from "./fnmutate.ts";
import { registerFunctionBuilders } from "./schema.ts";

registerFunctionBuilders({
  query: (fn, hash) => new FunctionQuery(fn as never, hash),
  mutation: (fn, hash) => new FunctionMutation(fn as never, hash),
});

export {
  MutationRejected,
  defineMutations,
  executeMutation,
  isFunctionMutation,
  type AnyFunctionMutation,
  type FunctionMutation,
  type MutDb,
  type MutationRegistry,
  type MutationRow,
  type MutationSeed,
} from "./fnmutate.ts";
