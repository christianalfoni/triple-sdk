/**
 * The caller's actor row.
 *
 * `$actor` is a normal entity. The server keeps each connection's row in memory
 * so a rule can read `actor.isAdmin` without putting that read in the query's
 * read set. A commit that touches the row refreshes this copy and re-runs the
 * connection's queries.
 */

import { eachField, entityName, predicateOf, subjectEntityName, type EntityDef } from "./schema.ts";
import type { Readable } from "./types.ts";

export const ACTOR_ENTITY = "$actor";

export type ActorSnap = { readonly _id: string; [field: string]: unknown } | null;

const memory = new WeakMap<object, Map<string, ActorSnap>>();
const aliases = new WeakMap<object, object>();

/** A view over `store` with the same contents shares its remembered actor rows. */
export function shareActorMemory(view: object, store: object): void {
  aliases.set(view, aliases.get(store) ?? store);
}

export function rememberActor(store: object, id: string, snap: ActorSnap): void {
  const owner = aliases.get(store) ?? store;
  let rows = memory.get(owner);
  if (!rows) memory.set(owner, (rows = new Map()));
  rows.set(id, snap);
}

/** Drop what is remembered of one actor row: it was written, and is read again when next asked. */
export function forgetActor(store: object, id: string): void {
  memory.get(aliases.get(store) ?? store)?.delete(id);
}

export function recallActor(store: object, id: string): ActorSnap | undefined {
  const rows = memory.get(aliases.get(store) ?? store);
  return rows?.has(id) ? rows.get(id)! : undefined;
}

/** `ada` and `$actor_ada` are the same subject. The prefix is what makes it an actor row. */
export function actorSubject(id: string): string {
  if (subjectEntityName(id) === ACTOR_ENTITY) return id;
  return `${ACTOR_ENTITY}_${id}`;
}

export function isActorSubject(subject: string): boolean {
  return subjectEntityName(subject) === ACTOR_ENTITY;
}

export function isActorPredicate(predicate: string): boolean {
  return predicate.startsWith(`${ACTOR_ENTITY}/`);
}

/** The connection's actor, from memory when the server has loaded it, otherwise from the store. */
export function callerActor(
  store: Readable,
  entities: Record<string, EntityDef>,
  actorId: string | undefined,
): ActorSnap {
  if (!actorId) return null;
  if (!entities[ACTOR_ENTITY]) return Object.freeze({ _id: actorId });
  const cached = recallActor(store, actorId);
  if (cached !== undefined) return cached;
  // A connection has an id before its row is written. Fields arrive with the
  // row. `rememberActor(..., null)` is how a delete clears that identity.
  const snap = readActor(store, entities[ACTOR_ENTITY]!, actorId) ?? Object.freeze({ _id: actorId });
  rememberActor(store, actorId, snap);
  return snap;
}

export function readActor(store: Readable, entity: EntityDef, actorId: string): ActorSnap {
  const triples = store.match([actorId, undefined, undefined]);
  if (triples.length === 0) return null;
  const snap: { _id: string; [field: string]: unknown } = { _id: actorId };
  for (const [field] of eachField(entity)) {
    const value = triples.find((triple) => triple[1] === predicateOf(entity, field))?.[2];
    if (value !== undefined) snap[field] = value;
  }
  // Remembered per connection and handed to every query as `ctx.actor`: a
  // query that wrote to it would change what every later check sees.
  return Object.freeze(snap);
}

export function actorEntityName(entity: EntityDef): string | undefined {
  try {
    return entityName(entity);
  } catch {
    return undefined;
  }
}
