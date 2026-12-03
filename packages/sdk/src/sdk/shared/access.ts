/**
 * Roles and rules.
 *
 * A role path compiles to index lookups. `"owner"` is one point read.
 * `"team.members.user"` is the caller's membership rows (a handful) and the
 * team ids on them. `"$me.isAdmin"` is one read of the caller. Callers with
 * the same resolved inputs — the same team ids, or the same admin bit — share
 * one execution. A find that already names the team answers in one check,
 * not one per row.
 */

import { keyAV, keyEA, type SealedReadSet } from "./fnquery.ts";
import {
  FieldBuilder,
  entityModels,
  entityName,
  isMany,
  isNotCmp,
  manyTarget,
  modelRoles,
  modelRules,
  predicateOf,
  refTarget,
  type EntityDef,
  type RuleClause,
  type StoredRules,
} from "./schema.ts";
import type { Id, Readable, Value } from "./types.ts";
import { decodeValue, encodeValue, isRef } from "./value.ts";

const emptyDeps = (): SealedReadSet => ({ keys: new Set(), ranges: [], widened: false });

type Hop = { kind: "ref"; predicate: string } | { kind: "many"; predicate: string };

type CompiledPath =
  | { kind: "self" }
  | { kind: "fact"; predicate: string }
  | { kind: "path"; hops: Hop[]; manyAt: number; tailPredicate: string; tailRef: boolean };

type CompiledClause = {
  everyone: boolean;
  path?: CompiledPath;
  when?: Readonly<Record<string, unknown>>;
};

type CompiledField = { read?: CompiledClause[]; write?: CompiledClause[] };

type Compiled = {
  read: CompiledClause[];
  write: CompiledClause[];
  fields: Record<string, CompiledField>;
};

const COMPILED = Symbol("compiledRules");

/** Inputs that decide whether two callers see the same rows. */
export function accessGrants(
  store: Readable,
  schema: { entities: Record<string, EntityDef> },
  actor: Id,
): { key: string; deps: SealedReadSet } {
  const parts: string[] = [];
  const keys = new Set<string>();
  for (const [name, entity] of Object.entries(schema.entities)) {
    const rules = compile(entity);
    if (!rules) continue;
    parts.push(...sharingParts(store, name, rules, actor, keys));
  }
  parts.sort();
  if (parts.length === 0) return { key: "*", deps: emptyDeps() };
  return { key: [...new Set(parts)].join("|"), deps: { keys, ranges: [], widened: false } };
}

/** No rules means the model is public. An empty read list means nobody. */
export function accessAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const rules = compile(entity);
  if (!rules) return true;
  if (rules.read.length === 0) return false;
  return rules.read.some((clause) => clauseHolds(store, entity, clause, actor, subject));
}

/**
 * May this caller write the row? Field rules are a separate check. Delete uses
 * this, on the row that is about to disappear. No rules means open. An empty
 * write list means nobody.
 */
export function writeAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const rules = compile(entity);
  if (!rules) return true;
  if (rules.write.length === 0) return false;
  return rules.write.some((clause) => clauseHolds(store, entity, clause, actor, subject));
}

/**
 * Each field uses its own write list when it has one, and the model write list
 * otherwise. A teammate can set `status` without being allowed to set `title`.
 * The row is the one the write leaves behind.
 */
export function fieldsWriteAllowed(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  fields: readonly string[],
): boolean {
  const rules = compile(entity);
  if (!rules) return true;
  for (const field of fields) {
    const clauses = rules.fields[field]?.write ?? rules.write;
    if (clauses.length === 0) return false;
    if (!clauses.some((clause) => clauseHolds(store, entity, clause, actor, subject))) return false;
  }
  return true;
}

/** A field with its own read list is absent unless the caller matches it. */
export function fieldReadable(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  field: string,
): boolean {
  const rules = compile(entity);
  const clauses = rules?.fields[field]?.read;
  if (!clauses) return true;
  if (clauses.length === 0) return false;
  return clauses.some((clause) => clauseHolds(store, entity, clause, actor, subject));
}

/**
 * One answer for a whole equality find, when every row is allowed for the
 * same reason. `undefined` means each row still has to be asked.
 */
export function uniformAccess(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  equalities: readonly { predicate: string; encoded: string }[],
): boolean | undefined {
  const rules = compile(entity);
  if (!rules) return true;
  if (rules.read.length === 0) return false;
  const bound = new Map(equalities.map((equality) => [equality.predicate, equality.encoded]));
  let anyTrue = false;
  for (const clause of rules.read) {
    const answer = clauseUniform(store, entity, clause, actor, bound);
    if (answer === undefined) return undefined;
    if (answer) anyTrue = true;
  }
  return anyTrue;
}

function clauseUniform(
  store: Readable,
  entity: EntityDef,
  clause: CompiledClause,
  actor: Id,
  bound: Map<string, string>,
): boolean | undefined {
  const pathAnswer = clause.path ? pathUniform(store, clause.path, actor, bound) : true;
  if (pathAnswer === undefined) return undefined;
  if (!clause.when) return pathAnswer;
  const whenAnswer = whenUniform(store, entity, clause.when, actor, bound);
  if (whenAnswer === undefined) return undefined;
  return pathAnswer && whenAnswer;
}

function pathUniform(
  store: Readable,
  path: CompiledPath,
  actor: Id,
  bound: Map<string, string>,
): boolean | undefined {
  if (path.kind === "self") return undefined;
  if (path.kind === "fact") return factTrue(store, path.predicate, actor);
  if (path.manyAt < 0) {
    const encoded = bound.get(path.tailPredicate);
    if (encoded === undefined) return undefined;
    return holdsActor(decodeValue(encoded), actor);
  }
  let parent: string | undefined;
  for (let index = 0; index < path.manyAt; index++) {
    const hop = path.hops[index];
    if (!hop || hop.kind !== "ref") return undefined;
    if (parent === undefined) {
      const encoded = bound.get(hop.predicate);
      if (encoded === undefined) return undefined;
      parent = refId(decodeValue(encoded));
    } else {
      parent = refId(point(store, parent, hop.predicate));
    }
    if (!parent) return false;
  }
  if (!parent) return undefined;
  return anchorIds(store, path, actor).has(parent);
}

function whenUniform(
  store: Readable,
  entity: EntityDef,
  when: Readonly<Record<string, unknown>>,
  actor: Id,
  bound: Map<string, string>,
): boolean | undefined {
  for (const [field, expected] of Object.entries(when)) {
    const encoded = bound.get(predicateOf(entity, field));
    if (encoded === undefined) return undefined;
    if (!listHolds([decodeValue(encoded)], meValue(entity, expected, actor, store))) return false;
  }
  return true;
}

function sharingParts(
  store: Readable,
  name: string,
  rules: Compiled,
  actor: Id,
  deps: Set<string>,
): string[] {
  const parts: string[] = [];
  let universal: string[] | undefined;
  for (const clause of rules.read) {
    if (clause.everyone && !clause.when && !clause.path) {
      universal = [];
      continue;
    }
    if (clause.path?.kind === "fact" && !clause.when) {
      const on = factTrue(store, clause.path.predicate, actor, deps);
      const part = `fact:${clause.path.predicate}:${on ? "1" : "0"}`;
      if (on) universal = [part];
      else parts.push(part);
      continue;
    }
    if (clause.when) parts.push(`me:${name}:when:${actor}`);
    const path = clause.path;
    if (!path || path.kind === "fact") continue;
    if (path.kind === "self") {
      parts.push(`me:${name}:self:${actor}`);
      continue;
    }
    if (path.manyAt >= 0) {
      const ids = [...anchorIds(store, path, actor, deps)].sort();
      parts.push(`pick:${name}:${ids.join(",")}`);
    } else {
      parts.push(`me:${name}:${path.tailPredicate}:${actor}`);
    }
  }
  return universal ?? parts;
}

function clauseHolds(
  store: Readable,
  entity: EntityDef,
  clause: CompiledClause,
  actor: Id,
  subject: Id,
): boolean {
  if (clause.path && !pathHolds(store, clause.path, actor, subject)) return false;
  if (clause.when && !whenHolds(store, entity, clause.when, actor, subject)) return false;
  return true;
}

function pathHolds(store: Readable, path: CompiledPath, actor: Id, subject: Id): boolean {
  if (path.kind === "self") return subject === actor;
  if (path.kind === "fact") return factTrue(store, path.predicate, actor);
  if (path.manyAt >= 0) {
    const parent = parentId(store, path, subject);
    if (!parent) return false;
    return anchorIds(store, path, actor).has(parent);
  }
  let id = subject;
  for (const hop of path.hops) {
    if (hop.kind !== "ref") return false;
    const next = refId(point(store, id, hop.predicate));
    if (!next) return false;
    id = next;
  }
  return holdsActor(point(store, id, path.tailPredicate), actor);
}

function parentId(store: Readable, path: Extract<CompiledPath, { kind: "path" }>, subject: Id): string | undefined {
  let id = subject;
  for (let index = 0; index < path.manyAt; index++) {
    const hop = path.hops[index];
    if (!hop || hop.kind !== "ref") return undefined;
    const next = refId(point(store, id, hop.predicate));
    if (!next) return undefined;
    id = next;
  }
  return id;
}

function whenHolds(
  store: Readable,
  entity: EntityDef,
  when: Readonly<Record<string, unknown>>,
  actor: Id,
  subject: Id,
): boolean {
  for (const [field, expected] of Object.entries(when)) {
    const actual = store.match([subject, predicateOf(entity, field), undefined]).map((triple) => triple[2]);
    if (!listHolds(actual, meValue(entity, expected, actor, store))) return false;
  }
  return true;
}

function listHolds(actual: readonly Value[], expected: unknown): boolean {
  if (isNotCmp(expected)) {
    const banned = Array.isArray(expected.not) ? expected.not : [expected.not];
    return actual.length > 0 && !actual.some((held) => banned.some((value) => same(held, value)));
  }
  const allowed = Array.isArray(expected) ? expected : [expected];
  return actual.some((held) => allowed.some((value) => same(held, value)));
}

/** `"$me"` is the caller. `"$me.isAdmin"` is that boolean. Anything else is itself. */
function meValue(entity: EntityDef, expected: unknown, actor: Id, store: Readable): unknown {
  if (isNotCmp(expected)) return { not: meValue(entity, expected.not, actor, store) };
  if (expected === "$me") return { id: actor };
  if (typeof expected === "string" && expected.startsWith("$me.")) {
    const path = compilePath(entity, expected);
    if (path.kind !== "fact") return false;
    return factTrue(store, path.predicate, actor);
  }
  return expected;
}

const tokens = new WeakMap<object, number>();
let nextToken = 1;
const anchorCache = new Map<string, { ids: Set<string>; deps: string[] }>();
const factCache = new Map<string, { value: boolean; dep: string }>();

function cacheKey(store: Readable, rest: string): string {
  let token = tokens.get(store);
  if (token === undefined) {
    token = nextToken++;
    tokens.set(store, token);
  }
  const version = typeof (store as unknown as { version?: number }).version === "number"
    ? (store as unknown as { version: number }).version
    : 0;
  return `${token}:${version}\u0000${rest}`;
}

function anchorIds(
  store: Readable,
  path: Extract<CompiledPath, { kind: "path" }>,
  actor: Id,
  deps?: Set<string>,
): Set<string> {
  const many = path.hops[path.manyAt];
  if (!many || many.kind !== "many") return new Set();
  const probe = path.tailRef ? { id: actor } : actor;
  const encoded = encodeValue(probe);
  const key = cacheKey(store, `${path.tailPredicate}\u0000${encoded}\u0000${many.predicate}`);
  const hit = anchorCache.get(key);
  if (hit) {
    if (deps) for (const dep of hit.deps) deps.add(dep);
    return hit.ids;
  }
  const recorded: string[] = [keyAV(path.tailPredicate, encoded)];
  const ids = new Set<string>();
  for (const [link] of store.match([undefined, path.tailPredicate, probe])) {
    recorded.push(keyEA(link, many.predicate));
    const value = point(store, link, many.predicate);
    const id = refId(value);
    if (id) ids.add(id);
  }
  if (anchorCache.size > 2048) anchorCache.clear();
  anchorCache.set(key, { ids, deps: recorded });
  if (deps) for (const dep of recorded) deps.add(dep);
  return ids;
}

function factTrue(store: Readable, predicate: string, actor: Id, deps?: Set<string>): boolean {
  const key = cacheKey(store, predicate + "\u0000" + actor);
  const hit = factCache.get(key);
  const dep = keyEA(actor, predicate);
  if (hit) {
    deps?.add(hit.dep);
    return hit.value;
  }
  const value = point(store, actor, predicate);
  const on = value === true;
  if (factCache.size > 2048) factCache.clear();
  factCache.set(key, { value: on, dep });
  deps?.add(dep);
  return on;
}

function point(store: Readable, subject: Id, predicate: string): Value | undefined {
  return store.match([subject, predicate, undefined])[0]?.[2];
}

function refId(value: Value | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (value !== undefined && isRef(value)) return value.id;
  return undefined;
}

function holdsActor(value: Value | undefined, actor: Id): boolean {
  if (value === undefined) return false;
  if (typeof value === "string") return value === actor;
  if (isRef(value)) return value.id === actor;
  return false;
}

function same(actual: Value, expected: unknown): boolean {
  if (expected === undefined || expected === null) return false;
  if (typeof expected === "string" || typeof expected === "number" || typeof expected === "boolean") {
    return actual === expected || (isRef(actual) && expected === actual.id);
  }
  if (typeof expected === "object" && isRef(expected as Value)) {
    const id = (expected as { id: string }).id;
    return (isRef(actual) && actual.id === id) || actual === id;
  }
  return false;
}

function compile(entity: EntityDef): Compiled | undefined {
  const stored = modelRules(entity);
  if (!stored) return undefined;
  const slot = (entity as { [COMPILED]?: Compiled })[COMPILED];
  if (slot) return slot;
  const read = compileClauses(entity, stored.read);
  const write = compileClauses(entity, stored.write ?? stored.read);
  const fields: Record<string, CompiledField> = {};
  for (const [field, spec] of Object.entries(stored.fields ?? {})) {
    fields[field] = {
      ...(spec.read !== undefined ? { read: compileClauses(entity, spec.read) } : {}),
      ...(spec.write !== undefined ? { write: compileClauses(entity, spec.write) } : {}),
    };
  }
  const compiled: Compiled = { read, write, fields };
  Object.defineProperty(entity, COMPILED, { value: compiled, enumerable: false });
  return compiled;
}

function compileClauses(entity: EntityDef, input: RuleClause | readonly RuleClause[]): CompiledClause[] {
  const list = Array.isArray(input) ? input : [input];
  return list.map((item) => {
    if (typeof item === "string") {
      if (item === "everyone") return { everyone: true };
      return { everyone: false, path: compilePath(entity, rolePath(entity, item)) };
    }
    const when = item.when;
    if (item.role === "everyone") return { everyone: true, ...(when ? { when } : {}) };
    return {
      everyone: false,
      path: compilePath(entity, rolePath(entity, item.role)),
      ...(when ? { when } : {}),
    };
  });
}

function rolePath(entity: EntityDef, name: string): string {
  const path = modelRoles(entity)?.[name];
  if (!path) {
    throw new Error(`Unknown role "${name}" on ${safeName(entity)}.`);
  }
  return path;
}

function compilePath(root: EntityDef, path: string): CompiledPath {
  if (path === "$me") return { kind: "self" };
  if (path.startsWith("$me.")) {
    const field = path.slice(4);
    if (field.length === 0 || field.includes(".")) {
      throw new Error(`Role path "${path}" must be $me or $me.<boolean>.`);
    }
    const actor = actorEntity(root, field);
    const builder = actor[field];
    if (!(builder instanceof FieldBuilder) || !typesOf(builder).includes("boolean")) {
      throw new Error(`$me.${field} is not a boolean on the caller.`);
    }
    return { kind: "fact", predicate: predicateOf(actor, field) };
  }
  const parts = path.split(".");
  let cursor: EntityDef = root;
  const hops: Hop[] = [];
  let manyAt = -1;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    const value = cursor[part];
    const last = index === parts.length - 1;
    if (isMany(value)) {
      if (last) throw new Error(`Role path "${path}" ends at a list, not a user.`);
      const target = manyTarget(value);
      hops.push({ kind: "many", predicate: predicateOf(target, value.field) });
      manyAt = hops.length - 1;
      cursor = target;
      continue;
    }
    if (!(value instanceof FieldBuilder)) {
      throw new Error(`Role path "${path}" has no step "${part}" on ${safeName(cursor)}.`);
    }
    if (last) {
      if (!typesOf(value).includes("ref")) {
        throw new Error(`Role path "${path}" must end at a user.`);
      }
      return { kind: "path", hops, manyAt, tailPredicate: predicateOf(cursor, part), tailRef: true };
    }
    if (!typesOf(value).includes("ref")) {
      throw new Error(`Role path "${path}" cannot walk through "${part}".`);
    }
    const target = refTarget(value);
    if (!target) throw new Error(`Role path "${path}" has a ref without a target.`);
    hops.push({ kind: "ref", predicate: predicateOf(cursor, part) });
    cursor = target;
  }
  throw new Error(`Role path "${path}" is empty.`);
}

function actorEntity(from: EntityDef, field: string): EntityDef {
  const models = entityModels(from);
  if (models) {
    for (const entity of Object.values(models)) {
      const roles = modelRoles(entity);
      if (!roles || !Object.values(roles).includes("$me")) continue;
      const builder = entity[field];
      if (builder instanceof FieldBuilder && typesOf(builder).includes("boolean")) return entity;
    }
  }
  const own = from[field];
  if (own instanceof FieldBuilder && typesOf(own).includes("boolean")) return from;
  throw new Error(`$me.${field} does not name a boolean on the caller.`);
}

function typesOf(builder: { field: { type: string | readonly string[] } }): string[] {
  const type = builder.field.type;
  return typeof type === "string" ? [type] : [...type];
}

function safeName(entity: EntityDef): string {
  try {
    return entityName(entity);
  } catch {
    return "model";
  }
}

export type { StoredRules };
