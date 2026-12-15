/**
 * SPEC §1.1 (triple equality) and §2.2 (object keys).
 *
 * Triples are compared by VALUE, not reference. But a Set<Value> compares object
 * identity, so two separate `{ _id: "user_1" }` objects would be two distinct members.
 *
 * Fix: every Value gets a unique, reversible string encoding, and the store's Sets
 * hold those strings instead of the raw values.
 */

import type { Ref, Triple, Value } from "./types.ts";

/**
 * Narrow a Value to the Ref SHAPE. Shape only: with object values in the model
 * (§4.7), true ref-ness comes from the schema — callers on ref-typed predicates
 * may use this safely; generic callers must consult the field's declared type.
 */
export function isRef(value: Value): value is Ref {
  return (
    typeof value === "object" &&
    value !== null &&
    "_id" in value &&
    typeof (value as Ref)._id === "string" &&
    Object.keys(value).length === 1
  );
}

/**
 * Value → unique string.
 *
 *   "hello"        → 's:hello'
 *   42             → 'n:42'
 *   true           → 'b:true'
 *   { _id: "u_1" }  → 'r:u_1'
 *
 * The one-character tag keeps the string "42" and the number 42 distinct, which
 * matters because they are genuinely different triples.
 */
export function encodeValue(value: Value): string {
  if (typeof value === "object") {
    if (isRef(value)) return `r:${value._id}`;
    // §4.7 — CANONICAL: keys sorted recursively, so two spellings of the same
    // object are the same value (set identity, POS bucket, wire dedupe).
    return `o:${canonicalJson(value)}`;
  }
  switch (typeof value) {
    case "string":
      return `s:${value}`;
    case "number":
      return `n:${encodeNumber(value)}`;
    case "boolean":
      return `b:${value}`;
  }
}

function canonicalJson(value: unknown): string {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  const body = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",");
  return `{${body}}`;
}

const NUMBER_BITS = new DataView(new ArrayBuffer(8));

/**
 * Order-preserving float encoding (§6.6): 16 hex chars whose LEXICOGRAPHIC order
 * equals numeric order, negatives included. The IEEE-754 trick: flip every bit of
 * a negative, flip only the sign bit of a positive. This is what lets a SQL
 * `ORDER BY object` rank numbers correctly with no JS in the loop.
 */
function encodeNumber(value: number): string {
  // Two 32-bit halves, not a BigInt: this runs for every number a key or a
  // sorted read is built from.
  NUMBER_BITS.setFloat64(0, value);
  let high = NUMBER_BITS.getUint32(0);
  let low = NUMBER_BITS.getUint32(4);
  if (high & 0x80000000) {
    high = ~high >>> 0;
    low = ~low >>> 0;
  } else {
    high = (high | 0x80000000) >>> 0;
  }
  return high.toString(16).padStart(8, "0") + low.toString(16).padStart(8, "0");
}

/** 16 lowercase hex digits: the sortable form, not the legacy plain one. */
function isSortableHex(body: string): boolean {
  if (body.length !== 16) return false;
  for (let index = 0; index < 16; index++) {
    const code = body.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function decodeNumber(body: string): number {
  // Legacy plain form ("n:42") from files written before the sortable encoding.
  if (!isSortableHex(body)) return Number(body);
  let high = parseInt(body.slice(0, 8), 16);
  let low = parseInt(body.slice(8), 16);
  if (high & 0x80000000) {
    high = (high & 0x7fffffff) >>> 0;
  } else {
    high = ~high >>> 0;
    low = ~low >>> 0;
  }
  NUMBER_BITS.setUint32(0, high);
  NUMBER_BITS.setUint32(4, low);
  return NUMBER_BITS.getFloat64(0);
}

/** The inverse of `encodeValue`. */
export function decodeValue(encoded: string): Value {
  const tag = encoded[0];
  const body = encoded.slice(2);
  switch (tag) {
    case "s":
      return body;
    case "n":
      return decodeNumber(body);
    case "b":
      return body === "true";
    case "r":
      return { _id: body };
    case "o":
      return JSON.parse(body) as Value;
    default:
      throw new Error(`Cannot decode value: ${encoded}`);
  }
}

/** A stable string key for a whole triple. Used for deduping. */
export function tripleKey(triple: Triple): string {
  return `${triple[0]}|${triple[1]}|${encodeValue(triple[2])}`;
}

/**
 * Compare two strings in code point order, which is the order SQLite's
 * default (byte-wise UTF-8) collation uses. JavaScript's `<` compares UTF-16
 * code units, which disagrees for characters beyond U+FFFF (emoji) against
 * U+E000–U+FFFF (full-width forms): memory and SQLite would then return
 * different rows for the same string range or sort. Every comparison of
 * encoded values goes through this.
 */
export function compareEncoded(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    if (x < 0xd800 && y < 0xd800) return x - y;
    // Surrogates (a code point past U+FFFF) sort after U+E000–U+FFFF.
    const fix = (c: number) => (c >= 0xe000 ? c - 0x800 : c >= 0xd800 ? c + 0x2000 : c);
    return fix(x) - fix(y);
  }
  return a.length - b.length;
}
