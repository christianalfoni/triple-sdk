/**
 * The caller's auth row.
 *
 * `$Auth` is a normal entity. The server keeps each connection's row in memory
 * so a rule can read `auth.isAdmin` without putting that read in the query's
 * read set. A commit that touches the row refreshes this copy and re-runs the
 * connection's queries.
 */

import { eachField, entityName, predicateOf, subjectEntityName, type EntityDef } from "./schema.ts";
import type { Readable } from "./types.ts";

export const AUTH_ENTITY = "$Auth";

export type AuthSnap = { readonly _id: string; [field: string]: unknown } | null;

const memory = new WeakMap<object, Map<string, AuthSnap>>();

export function rememberAuth(store: object, id: string, snap: AuthSnap): void {
  let rows = memory.get(store);
  if (!rows) memory.set(store, (rows = new Map()));
  rows.set(id, snap);
}

export function recallAuth(store: object, id: string): AuthSnap | undefined {
  const rows = memory.get(store);
  return rows?.has(id) ? rows.get(id)! : undefined;
}

/** `ada` and `$Auth_ada` are the same subject. The prefix is what makes it an auth row. */
export function authSubject(id: string): string {
  if (subjectEntityName(id) === AUTH_ENTITY) return id;
  return `${AUTH_ENTITY}_${id}`;
}

export function isAuthSubject(subject: string): boolean {
  return subjectEntityName(subject) === AUTH_ENTITY;
}

export function isAuthPredicate(predicate: string): boolean {
  return predicate.startsWith(`${AUTH_ENTITY}/`);
}

/** The connection's auth, from memory when the server has loaded it, otherwise from the store. */
export function callerAuth(
  store: Readable,
  entities: Record<string, EntityDef>,
  actor: string | undefined,
): AuthSnap {
  if (!actor) return null;
  if (!entities[AUTH_ENTITY]) return { _id: actor };
  const cached = recallAuth(store, actor);
  if (cached !== undefined) return cached;
  // A connection has an id before its row is written. Fields arrive with the
  // row. `rememberAuth(..., null)` is how a delete clears that identity.
  const snap = readAuth(store, entities[AUTH_ENTITY]!, actor) ?? { _id: actor };
  rememberAuth(store, actor, snap);
  return snap;
}

export function readAuth(store: Readable, entity: EntityDef, actor: string): AuthSnap {
  const triples = store.match([actor, undefined, undefined]);
  if (triples.length === 0) return null;
  const snap: { _id: string; [field: string]: unknown } = { _id: actor };
  for (const [field] of eachField(entity)) {
    const value = triples.find((triple) => triple[1] === predicateOf(entity, field))?.[2];
    if (value !== undefined) snap[field] = value;
  }
  return snap;
}

export function authEntityName(entity: EntityDef): string | undefined {
  try {
    return entityName(entity);
  } catch {
    return undefined;
  }
}
