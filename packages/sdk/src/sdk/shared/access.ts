/**
 * SPEC §6.11 — query policies.
 *
 * A `.query()` / `.mutate()` policy is a row set: equality `where`, a `pick`
 * semi-join, or a union of those. A per-row check is an index lookup against
 * that set. It never loads the set. The sharing key is what the policy reads
 * that varies by caller: their id where a row field is `me`, and the picked
 * ids (the teams they belong to) for a subquery. Callers with the same inputs
 * share one execution. A closure `Policy` is the escape hatch and is not shared.
 */

import {
  FieldBuilder,
  isActor,
  isNotCmp,
  isPickCmp,
  modelAccess,
  modelWrite,
  predicateOf,
  type AppSchema,
  type EntityDef,
  type PickCmp,
  type RowSet,
} from "./schema.ts";
import type { Id, Readable, Value } from "./types.ts";
import { decodeValue, encodeValue, isRef } from "./value.ts";
import { keyAV, keyEA, type SealedReadSet } from "./fnquery.ts";

const emptyDeps = (): SealedReadSet => ({ keys: new Set(), ranges: [], widened: false });

/** Inputs that decide whether two actors see the same rows. */
export function accessGrants(
  store: Readable,
  schema: AppSchema,
  actor: Id,
): { key: string; deps: SealedReadSet } {
  const parts: string[] = [];
  const keys = new Set<string>();
  for (const [name, entity] of Object.entries(schema.entities)) {
    const sets = modelAccess(entity);
    if (!sets) continue;
    for (const set of sets) parts.push(...sharingParts(store, name, set, actor, keys));
  }
  parts.sort();
  if (parts.length === 0) return { key: "*", deps: emptyDeps() };
  return { key: parts.join("|"), deps: { keys, ranges: [], widened: false } };
}

/**
 * May this actor see this subject? No policy means the entity is public.
 * An explicit empty policy means nobody. Several row sets are a union.
 * Only the fields the set names are read.
 */
export function accessAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const sets = modelAccess(entity);
  if (!sets) return true;
  if (sets.length === 0) return false;
  return sets.some((set) => rowInSet(store, set, actor, subject));
}

/**
 * May this actor write this subject? `.mutate()` wins when it is set, including
 * an empty list (nobody). Otherwise the query policy applies. No policy means open.
 */
export function writeAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const write = modelWrite(entity);
  if (write) return write.length > 0 && write.some((set) => rowInSet(store, set, actor, subject));
  return accessAllows(store, entity, actor, subject);
}

/**
 * One answer for a whole equality find, when every row the find returns is in
 * the policy for the same reason. `undefined` means each row still has to be asked.
 */
export function uniformAccess(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  equalities: readonly { predicate: string; encoded: string }[],
): boolean | undefined {
  const sets = modelAccess(entity);
  if (!sets) return true;
  if (sets.length === 0) return false;
  let anyTrue = false;
  for (const set of sets) {
    const branch = branchUniform(store, entity, set, actor, equalities);
    if (branch === undefined) return undefined;
    if (branch) anyTrue = true;
  }
  return anyTrue;
}

function branchUniform(
  store: Readable,
  entity: EntityDef,
  set: RowSet,
  actor: Id,
  equalities: readonly { predicate: string; encoded: string }[],
): boolean | undefined {
  const bound = new Map(equalities.map((equality) => [equality.predicate, equality.encoded]));
  let semi: (() => boolean) | undefined;
  for (const [field, expected] of Object.entries(set.where)) {
    const predicate = predicateOf(entity, field);
    const encoded = bound.get(predicate);
    if (isPickCmp(expected)) {
      if (encoded === undefined) return undefined;
      const actual = decodeValue(encoded);
      const check = () => pickHolds(store, expected, actual, actor);
      if (semi) {
        const previous = semi;
        semi = () => previous() && check();
      } else semi = check;
      continue;
    }
    if (isNotCmp(expected)) return undefined;
    if (encoded === undefined) return undefined;
    if (!valueHolds([decodeValue(encoded)], expected, actor)) return false;
  }
  if (semi) return semi();
  return true;
}

function sharingParts(store: Readable, name: string, set: RowSet, actor: Id, deps: Set<string>): string[] {
  const parts: string[] = [];
  for (const [field, expected] of Object.entries(set.where)) {
    if (isActor(expected)) {
      parts.push(`me:${name}:${field}:${actor}`);
      continue;
    }
    if (!isPickCmp(expected)) continue;
    const ids = collectPick(store, expected, actor, deps);
    parts.push(`pick:${name}:${field}:${ids.join(",")}`);
  }
  return parts;
}

/** The ids a pick yields for this actor. Small: it is the caller's own links. */
function collectPick(store: Readable, pick: PickCmp, actor: Id, deps: Set<string>): string[] {
  const ids = new Set<string>();
  for (const link of linksFor(store, pick, actor, deps)) {
    for (const triple of store.match([link, predicateOf(pick.entity, pick.field), undefined])) {
      if (isRef(triple[2])) ids.add(triple[2].id);
      else if (typeof triple[2] === "string" || typeof triple[2] === "number") ids.add(String(triple[2]));
    }
  }
  return [...ids].sort();
}

function rowInSet(store: Readable, set: RowSet, actor: Id, subject: Id): boolean {
  for (const [field, expected] of Object.entries(set.where)) {
    const actual = store.match([subject, predicateOf(set.entity, field), undefined]).map((triple) => triple[2]);
    if (!valueHolds(actual, expected, actor, store)) return false;
  }
  return true;
}

function valueHolds(actual: readonly Value[], expected: unknown, actor: Id, store?: Readable): boolean {
  if (isNotCmp(expected)) {
    const banned = Array.isArray(expected.not) ? expected.not : [expected.not];
    return actual.length > 0 && !actual.some((held) => banned.some((value) => same(held, value)));
  }
  if (isPickCmp(expected)) {
    if (!store) return false;
    return actual.some((held) => pickHolds(store, expected, held, actor));
  }
  if (isActor(expected)) return actual.some((held) => actorHolds(held, actor));
  const allowed = Array.isArray(expected) ? expected : [expected as Value];
  return actual.some((held) => allowed.some((value) => same(held, value as Value)));
}

/**
 * Does `actual` occur as `pick.field` on a row matching the pick's where?
 * Probe the caller's own equality first (user = me), which is a handful of
 * links, then compare the picked field. That is a semi-join, not a loaded set.
 */
function pickHolds(store: Readable, pick: PickCmp, actual: Value, actor: Id): boolean {
  const predicate = predicateOf(pick.entity, pick.field);
  for (const link of linksFor(store, pick, actor)) {
    const picked = store.match([link, predicate, undefined]).map((triple) => triple[2]);
    if (!picked.some((value) => same(value, actual))) continue;
    if (restHolds(store, pick, link, actor)) return true;
  }
  return false;
}

/**
 * Membership lookups repeat for every query in a walk. The store version
 * changes on commit, so a cache keyed by it is one probe per caller per
 * flush, not one per query.
 */
const linkCache = new Map<string, Id[]>();
let linkCacheVersion = Number.NaN;

function linksFor(store: Readable, pick: PickCmp, actor: Id, deps?: Set<string>): Id[] {
  const bound = Object.entries(pick.where).find(([, value]) => isActor(value) || isScalarCmp(value));
  if (!bound) return [];
  const [field, expected] = bound;
  const predicate = predicateOf(pick.entity, field);
  const probe = isActor(expected) ? actorValue(pick.entity, field, actor) : (expected as Value);
  const encoded = encodeValue(probe);
  if (deps) deps.add(keyAV(predicate, encoded));
  const version = storeVersion(store);
  const cacheKey = `${version}\u0000${actor}\u0000${predicate}\u0000${encoded}\u0000${pick.field}`;
  if (version === linkCacheVersion) {
    const hit = linkCache.get(cacheKey);
    if (hit) {
      if (deps) for (const link of hit) deps.add(keyEA(link, predicateOf(pick.entity, pick.field)));
      return hit;
    }
  } else {
    linkCache.clear();
    linkCacheVersion = version;
  }
  const links: Id[] = [];
  for (const [link] of store.match([undefined, predicate, probe])) {
    if (deps) deps.add(keyEA(link, predicateOf(pick.entity, pick.field)));
    links.push(link);
  }
  linkCache.set(cacheKey, links);
  return links;
}

function storeVersion(store: Readable): number {
  const version = (store as { version?: number }).version;
  return typeof version === "number" ? version : 0;
}

function restHolds(store: Readable, pick: PickCmp, link: Id, actor: Id): boolean {
  for (const [field, expected] of Object.entries(pick.where)) {
    if (isActor(expected) || isScalarCmp(expected)) continue;
    const actual = store.match([link, predicateOf(pick.entity, field), undefined]).map((triple) => triple[2]);
    if (!valueHolds(actual, expected, actor, store)) return false;
  }
  return true;
}

function actorValue(entity: EntityDef, field: string, actor: Id): Value {
  const builder = entity[field];
  if (builder instanceof FieldBuilder) {
    const types = Array.isArray(builder.field.type) ? builder.field.type : [builder.field.type];
    if (types.includes("ref")) return { id: actor };
  }
  return actor;
}

function isScalarCmp(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") return true;
  return isRef(value as Value);
}

function actorHolds(actual: Value, actor: Id): boolean {
  if (typeof actual === "string") return actual === actor;
  if (isRef(actual)) return actual.id === actor;
  return false;
}

function same(actual: Value, expected: Value): boolean {
  if (isRef(expected)) return isRef(actual) && actual.id === expected.id;
  return actual === expected;
}
