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
const aliases = new WeakMap<object, object>();

/** A view over `store` with the same contents shares its remembered auth rows. */
export function shareAuthMemory(view: object, store: object): void {
  aliases.set(view, aliases.get(store) ?? store);
}

export function rememberAuth(store: object, id: string, snap: AuthSnap): void {
  const owner = aliases.get(store) ?? store;
  let rows = memory.get(owner);
  if (!rows) memory.set(owner, (rows = new Map()));
  rows.set(id, snap);
}

/** Drop what is remembered of one auth row: it was written, and is read again when next asked. */
export function forgetAuth(store: object, id: string): void {
  memory.get(aliases.get(store) ?? store)?.delete(id);
}

export function recallAuth(store: object, id: string): AuthSnap | undefined {
  const rows = memory.get(aliases.get(store) ?? store);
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
  if (!entities[AUTH_ENTITY]) return Object.freeze({ _id: actor });
  const cached = recallAuth(store, actor);
  if (cached !== undefined) return cached;
  // A connection has an id before its row is written. Fields arrive with the
  // row. `rememberAuth(..., null)` is how a delete clears that identity.
  const snap = readAuth(store, entities[AUTH_ENTITY]!, actor) ?? Object.freeze({ _id: actor });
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
  // Remembered per connection and handed to every query as `ctx.auth`: a
  // query that wrote to it would change what every later check sees.
  return Object.freeze(snap);
}

export function authEntityName(entity: EntityDef): string | undefined {
  try {
    return entityName(entity);
  } catch {
    return undefined;
  }
}
