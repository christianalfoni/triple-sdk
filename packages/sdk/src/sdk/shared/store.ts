/**
 * SPEC §2 — Store.
 *
 * A set of triples with two indexes. Both are nested Maps; there is no clever data
 * structure here. The point of an "index" is only this: a Map lets you jump straight
 * to the triples you want instead of scanning all of them.
 *
 *   SPO  Map<subject, Map<predicate, Set<encodedObject>>>   "all facts about X"     (EAV)
 *   POS  Map<predicate, Map<encodedObject, Set<subject>>>   "all entities where p = v" (AVE)
 *
 * There is no VAE (value → attribute → entity). Every read in this SDK names the
 * attribute, so a third index would only slow writes. Range reads need the AVE keys
 * in encoded order; that sorted view is built lazily from POS the first time a
 * range asks, and dropped on the next write to that attribute (§6.11).
 *
 * Every triple is stored in BOTH indexes. That is the trade: writes cost 2x, reads
 * get cheap.
 */

import type { Delta, Id, Pattern, Readable, Triple, Value } from "./types.ts";
import { compareEncoded, decodeValue, encodeValue, tripleKey } from "./value.ts";

export class Store {
  /** subject → predicate → set of encoded objects (EAV) */
  readonly #spo = new Map<Id, Map<Id, Set<string>>>();
  /** predicate → encoded object → set of subjects (AVE) */
  readonly #pos = new Map<Id, Map<string, Set<Id>>>();
  /**
   * Sorted AVE keys per predicate, for range reads. Absent or dirty means "rebuild
   * from POS". Writes only mark the predicate dirty — the sort is paid by the
   * range read, not by the write.
   */
  readonly #ordered = new Map<Id, string[]>();
  readonly #orderDirty = new Set<Id>();

  #size = 0;
  #revision = 0;

  /**
   * Bumped by every `apply` that changes something. A cache over this store's
   * contents keys on it, the way a server cache keys on the log version.
   */
  get revision(): number {
    return this.#revision;
  }

  /** How many triples the store holds. */
  get size(): number {
    return this.#size;
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /**
   * Find every triple matching a pattern. `undefined` in a position = wildcard.
   *
   * The eight cases below are the entire reason the indexes exist. Read them as a
   * table: which index can answer this shape of question without scanning?
   */
  /** How many subjects hold this encoded value for this predicate: the AVE set's size. */
  count(predicate: Id, encoded: string): number {
    return this.#pos.get(predicate)?.get(encoded)?.size ?? 0;
  }

  match([s, p, o]: Pattern): Triple[] {
    const results: Triple[] = [];

    // --- subject is known: the SPO index takes us straight there -----------------
    if (s !== undefined) {
      const byPredicate = this.#spo.get(s);
      if (!byPredicate) return results;

      if (p !== undefined) {
        const objects = byPredicate.get(p);
        if (!objects) return results;

        if (o !== undefined) {
          // (s, p, o) — fully bound. This is just an existence check.
          if (objects.has(encodeValue(o))) results.push([s, p, o]);
        } else {
          // (s, p, ?)
          for (const encoded of objects) results.push([s, p, decodeValue(encoded)]);
        }
        return results;
      }

      // (s, ?, o) and (s, ?, ?) — walk this subject's predicates.
      const wanted = o === undefined ? undefined : encodeValue(o);
      for (const [predicate, objects] of byPredicate) {
        for (const encoded of objects) {
          if (wanted !== undefined && encoded !== wanted) continue;
          results.push([s, predicate, decodeValue(encoded)]);
        }
      }
      return results;
    }

    // --- subject unknown, predicate known: the POS index takes over --------------
    if (p !== undefined) {
      const byObject = this.#pos.get(p);
      if (!byObject) return results;

      if (o !== undefined) {
        // (?, p, o) — the classic lookup: "who has this value for this field?"
        const subjects = byObject.get(encodeValue(o));
        if (subjects) for (const subject of subjects) results.push([subject, p, o]);
        return results;
      }

      // (?, p, ?) — every triple using this predicate.
      for (const [encoded, subjects] of byObject) {
        const value = decodeValue(encoded);
        for (const subject of subjects) results.push([subject, p, value]);
      }
      return results;
    }

    // --- neither subject nor predicate known ------------------------------------
    // (?, ?, o) and (?, ?, ?) require a full scan: we have no OPS index (SPEC §2).
    // In practice queries always bind at least a predicate, so this stays cold.
    const wanted = o === undefined ? undefined : encodeValue(o);
    for (const [subject, byPredicate] of this.#spo) {
      for (const [predicate, objects] of byPredicate) {
        for (const encoded of objects) {
          if (wanted !== undefined && encoded !== wanted) continue;
          results.push([subject, predicate, decodeValue(encoded)]);
        }
      }
    }
    return results;
  }

  /**
   * Every triple of `predicate` whose encoded object falls in `range`. Bounds are
   * encoded strings (the encoding is order-preserving, §6.6). Binary search on the
   * sorted AVE keys, then a POS lookup per value — the subjects themselves are not
   * re-sorted.
   */
  matchRange(
    predicate: Id,
    range: { gt?: string; gte?: string; lt?: string; lte?: string },
  ): Triple[] {
    const values = this.#sortedValues(predicate);
    if (values.length === 0) return [];
    const byObject = this.#pos.get(predicate);
    if (!byObject) return [];
    const start =
      range.gte !== undefined
        ? lowerBound(values, range.gte, true)
        : range.gt !== undefined
          ? lowerBound(values, range.gt, false)
          : 0;
    const end =
      range.lte !== undefined
        ? upperBound(values, range.lte, true)
        : range.lt !== undefined
          ? upperBound(values, range.lt, false)
          : values.length;
    const results: Triple[] = [];
    for (let i = start; i < end; i++) {
      const encoded = values[i]!;
      const subjects = byObject.get(encoded);
      if (!subjects) continue;
      const value = decodeValue(encoded);
      for (const subject of subjects) results.push([subject, predicate, value]);
    }
    return results;
  }

  #sortedValues(predicate: Id): string[] {
    if (!this.#orderDirty.has(predicate)) {
      const cached = this.#ordered.get(predicate);
      if (cached) return cached;
    }
    const byObject = this.#pos.get(predicate);
    const values = byObject ? [...byObject.keys()].sort(compareEncoded) : [];
    this.#ordered.set(predicate, values);
    this.#orderDirty.delete(predicate);
    return values;
  }

  /** Every triple in the store. */
  snapshot(): Triple[] {
    return this.match([undefined, undefined, undefined]);
  }

  // ---------------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------------

  /**
   * Apply a delta and return the EFFECTIVE delta — what actually changed.
   *
   * SPEC §1.1: the store is a set, so adding a triple that is already present is a
   * no-op and must not be reported. Callers (the log, the subscription router) react
   * to what changed, not to what was requested.
   *
   * SPEC §1.2: removes run before adds, so a replace is safe in any array order.
   */
  apply(delta: Delta): Delta {
    const removed: Triple[] = [];
    const added: Triple[] = [];

    for (const triple of delta.removed) {
      if (this.#remove(triple)) removed.push(triple);
    }
    for (const triple of delta.added) {
      if (this.#add(triple)) added.push(triple);
    }
    if (added.length > 0 || removed.length > 0) this.#revision++;

    return { added, removed };
  }

  /** Insert into both indexes. Returns false if it was already there. */
  #add([subject, predicate, object]: Triple): boolean {
    const encoded = encodeValue(object);

    let byPredicate = this.#spo.get(subject);
    if (!byPredicate) this.#spo.set(subject, (byPredicate = new Map()));
    let objects = byPredicate.get(predicate);
    if (!objects) byPredicate.set(predicate, (objects = new Set()));
    if (objects.has(encoded)) return false;
    objects.add(encoded);

    let byObject = this.#pos.get(predicate);
    if (!byObject) this.#pos.set(predicate, (byObject = new Map()));
    let subjects = byObject.get(encoded);
    const freshValue = subjects === undefined;
    if (!subjects) byObject.set(encoded, (subjects = new Set()));
    subjects.add(subject);
    if (freshValue) this.#orderDirty.add(predicate);

    this.#size++;
    return true;
  }

  /** Delete from both indexes. Returns false if it wasn't there. */
  #remove([subject, predicate, object]: Triple): boolean {
    const encoded = encodeValue(object);

    const byPredicate = this.#spo.get(subject);
    const objects = byPredicate?.get(predicate);
    if (!objects?.delete(encoded)) return false;
    if (objects.size === 0) byPredicate!.delete(predicate);
    if (byPredicate!.size === 0) this.#spo.delete(subject);

    const byObject = this.#pos.get(predicate);
    const subjects = byObject?.get(encoded);
    subjects?.delete(subject);
    if (subjects?.size === 0) {
      byObject!.delete(encoded);
      this.#orderDirty.add(predicate);
    }
    if (byObject?.size === 0) this.#pos.delete(predicate);

    this.#size--;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Convenience
  // ---------------------------------------------------------------------------

  /** Read a single value, or undefined. For `multiple: false` fields. */
  value(subject: Id, predicate: Id): Value | undefined {
    return this.match([subject, predicate, undefined])[0]?.[2];
  }

  /** Read all values. For `multiple: true` fields. */
  values(subject: Id, predicate: Id): Value[] {
    return this.match([subject, predicate, undefined]).map((t) => t[2]);
  }
}

/**
 * A read-only view of `base` as it would look AFTER `delta` is applied, without
 * applying it. Removes are hidden, adds appear — §1.2 order, so a triple in both
 * halves ends up present.
 *
 * Used by the write-side policy check (§10.4), which must see the post-state before
 * committing. It is also exactly the shape of the optimistic overlay (§8.1): the
 * pending layer is `withDelta(confirmed, pending)`.
 */
export function withDelta(base: Readable, delta: Delta): Readable {
  return {
    match(pattern: Pattern): Triple[] {
      const removed = new Set(delta.removed.map(tripleKey));
      const results = base.match(pattern).filter((t) => !removed.has(tripleKey(t)));
      const present = new Set(results.map(tripleKey));
      for (const triple of delta.added) {
        if (!matchesPattern(triple, pattern)) continue;
        const key = tripleKey(triple);
        if (present.has(key)) continue;
        present.add(key);
        results.push(triple);
      }
      return results;
    },
    matchRange(predicate, range) {
      const removed = new Set(delta.removed.map(tripleKey));
      const baseTriples = base.matchRange
        ? base.matchRange(predicate, range)
        : base
            .match([undefined, predicate, undefined])
            .filter((triple) => encodedInRange(encodeValue(triple[2]), range));
      const results = baseTriples.filter((t) => !removed.has(tripleKey(t)));
      const present = new Set(results.map(tripleKey));
      for (const triple of delta.added) {
        if (triple[1] !== predicate) continue;
        if (!encodedInRange(encodeValue(triple[2]), range)) continue;
        const key = tripleKey(triple);
        if (present.has(key)) continue;
        present.add(key);
        results.push(triple);
      }
      return results;
    },
  };
}

function encodedInRange(
  encoded: string,
  range: { gt?: string; gte?: string; lt?: string; lte?: string },
): boolean {
  if (range.gt !== undefined && !(compareEncoded(encoded, range.gt) > 0)) return false;
  if (range.gte !== undefined && !(compareEncoded(encoded, range.gte) >= 0)) return false;
  if (range.lt !== undefined && !(compareEncoded(encoded, range.lt) < 0)) return false;
  if (range.lte !== undefined && !(compareEncoded(encoded, range.lte) <= 0)) return false;
  return true;
}

/** First index whose value is >= target, or > target when `inclusive` is false. */
function lowerBound(values: string[], target: string, inclusive: boolean): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const value = values[mid]!;
    const order = compareEncoded(value, target);
    if (order < 0 || (order === 0 && !inclusive)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index AFTER the values included by the upper bound. */
function upperBound(values: string[], target: string, inclusive: boolean): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const value = values[mid]!;
    const order = compareEncoded(value, target);
    if (order < 0 || (order === 0 && inclusive)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function matchesPattern([s, p, o]: Triple, [ps, pp, po]: Pattern): boolean {
  if (ps !== undefined && ps !== s) return false;
  if (pp !== undefined && pp !== p) return false;
  if (po !== undefined && encodeValue(po) !== encodeValue(o)) return false;
  return true;
}
