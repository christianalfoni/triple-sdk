/**
 * SPEC §1 — Data model.
 *
 * This is the entire vocabulary of the system. Everything else in the SDK is a
 * function that produces or consumes one of these five types.
 */

/** An entity id. Globally meaningful, minted by whoever creates the entity (§0.4, §8.4). */
export type Id = string;

/**
 * A pointer from one subject to another. `E` is a type-level brand so
 * `db.get(issueId)` can return that entity's row. It is not stored.
 */
declare const refEntity: unique symbol;
export type Ref<E = unknown> = { readonly _id: Id; readonly [refEntity]?: E };

/**
 * §4.7 — a structured value WITHOUT identity: replaced whole, never addressed,
 * pointed at, or partially protected. Members are scalars or nested objects —
 * never refs (that is the identity rule) and never arrays (that is `.multiple()`).
 */
export type ObjectValue = { [member: string]: string | number | boolean | ObjectValue };

/** The object position of a triple: a scalar, a pointer, or an object value.
 * NOTE: ref-ness is decided by the SCHEMA (the field's declared type), never by
 * a value's shape — an object value may legitimately contain an `id` member.
 * A ref's own identity is `_id`, and it is the only key stored. */
export type Value = string | number | boolean | Ref | ObjectValue;

/**
 * The atom of the system.
 *
 *   ["user_1", "user/name", "Christian"]
 *   ["todo_9", "todo/owner", { _id: "user_1" }]
 *
 * A predicate is a namespaced string. There is no IRI resolution (§11).
 */
export type Triple = [subject: Id, predicate: Id, object: Value];

/**
 * The only thing that ever moves through the system — client to server, server to
 * client, into storage, out of the log.
 *
 * SPEC §1.2: removes are applied before adds, so that a replace is order-independent.
 */
export type Delta = {
  added: Triple[];
  removed: Triple[];
};

/**
 * A Triple with holes. `undefined` in a position means "match anything".
 *
 *   [undefined, "user/name", undefined]  → every name triple
 *   ["user_1",  undefined,   undefined]  → every fact about user_1
 */
export type Pattern = [
  subject: Id | undefined,
  predicate: Id | undefined,
  object: Value | undefined,
];

/**
 * Anything that can be read by pattern: a Store, or a StorageAdapter wrapping one.
 * Both the query executor (§6) and Transaction (§9) only ever need this much.
 */
export interface Readable {
  match(pattern: Pattern): Triple[];
  /**
   * Batch form: every triple with this predicate for ANY of these subjects. In
   * memory it is sugar; against SQL it is the difference between one query and one
   * per subject (§11.4). Callers fall back to looping `match` when absent.
   */
  matchSubjects?(subjects: Id[], predicate: Id): Triple[];
  /**
   * How many triples have this predicate and encoded value, counting at most
   * `cap`. A query uses it only to choose which condition to look up first, so
   * an approximate answer never changes a result. Absent: no reordering.
   */
  count?(predicate: Id, encoded: string, cap: number): number;
  /**
   * Batch form of `match([subject, predicate, value])` for many subjects: the
   * triples among these subjects that hold exactly this encoded value.
   * Callers fall back to one `match` per subject when absent.
   */
  matchValueIn?(subjects: Id[], predicate: Id, encoded: string): Triple[];
  /**
   * §6.6 fast path: among these subjects, the `take` best-ranked triples of this
   * predicate — the encoded object's lexicographic order IS value order, so a SQL
   * adapter answers with `ORDER BY object LIMIT ?` and never materializes the rest.
   * `after` is the keyset cursor as an (encodedValue, id) pair.
   */
  topSubjects?(
    subjects: Id[],
    predicate: Id,
    direction: "asc" | "desc",
    take: number,
    after?: { key: string; id: Id },
  ): Triple[];
  /**
   * §6.9 fast path: every triple of this predicate whose ENCODED object falls in
   * the range — bounds are encoded strings, because the encoding is
   * order-preserving (§6.6): a SQL adapter answers with an index range read on
   * (predicate, object) and never materializes the rest. Callers fall back to a
   * predicate scan when absent.
   */
  matchRange?(
    predicate: Id,
    range: { gt?: string; gte?: string; lt?: string; lte?: string },
  ): Triple[];
}

/**
 * SPEC §3 — one entry in the append-only log.
 *
 * `version` is the sync cursor and is assigned by the server only (§3.2).
 *
 * `actorId` is whoever made the change — any id you choose. It is the reason a triple
 * can stay a 3-tuple instead of carrying a fourth "named graph" position (§3.1).
 * Nothing reads it yet; §7 needs it so a client can recognise the echo of its own
 * write, and §10 needs it for audit.
 *
 * `at` is for display; never order by it (clock skew).
 */
export type LogEntry = {
  version: number;
  delta: Delta;
  actorId: Id;
  at: number;
};

/** True if the delta would change nothing. */
export function isEmptyDelta(delta: Delta): boolean {
  return delta.added.length === 0 && delta.removed.length === 0;
}
