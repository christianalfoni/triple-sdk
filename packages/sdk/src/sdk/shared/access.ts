/**
 * Roles and rules.
 *
 * A role is an explicit path that ends on a `$Auth` ref (`"author.auth"`,
 * `"team.members.user.auth"`), compared with `auth._id`, or `"$auth.isAdmin"`
 * when that auth field is boolean. There is no search past the last segment.
 * Callers with the same auth fields and the same resolved many-paths share
 * one execution. A direct path adds the caller id only when the auth booleans
 * alone do not grant the read.
 */

import { callerAuth, type AuthSnap } from "./auth.ts";
import { keyAV, keyEA, type SealedReadSet } from "./fnquery.ts";
import {
  FieldBuilder,
  entityModels,
  entityName,
  isMany,
  manyTarget,
  modelRoles,
  modelRules,
  predicateOf,
  refTarget,
  type EntityDef,
  type RuleDecision,
  type RuleFn,
} from "./schema.ts";
import type { Id, Readable, Value } from "./types.ts";
import { encodeValue, isRef } from "./value.ts";

const emptyDeps = (): SealedReadSet => ({ keys: new Set(), ranges: [], widened: false });

type Step = { kind: "ref"; predicate: string } | { kind: "many"; predicate: string };

type CompiledPath = { kind: "path"; steps: Step[]; authPredicate: string };

type CompiledRole = CompiledPath | { kind: "flag"; field: string };

const compiledRoles = new WeakMap<EntityDef, Map<string, CompiledRole>>();

/** Inputs that decide whether two callers see the same rows. */
export function accessGrants(
  store: Readable,
  schema: { entities: Record<string, EntityDef> },
  actor: Id,
): { key: string; deps: SealedReadSet } {
  const auth = callerAuth(store, schema.entities, actor);
  const parts: string[] = [];
  const keys = new Set<string>();
  if (!schema.entities["$Auth"]) {
    return { key: "*", deps: emptyDeps() };
  }
  parts.push(authFields(auth));
  let direct = false;
  let universal = true;
  let anyRules = false;
  for (const [name, entity] of Object.entries(schema.entities)) {
    if (name === "$Auth") continue;
    const fn = modelRules(entity);
    const roles = modelRoles(entity);
    if (!fn) continue;
    anyRules = true;
    const role: Record<string, boolean> = {};
    for (const [roleName, path] of Object.entries(roles ?? {})) {
      const compiled = compileRole(entity, path);
      role[roleName] = compiled.kind === "flag" ? auth?.[compiled.field] === true : false;
    }
    let open = false;
    try {
      open = fn({ auth, role, row: { _id: "" } }).read === true;
    } catch {
      open = false;
    }
    if (!open) universal = false;
    for (const [roleName, path] of Object.entries(roles ?? {})) {
      const compiled = compileRole(entity, path);
      if (compiled.kind === "flag") continue;
      if (compiled.steps.some((step) => step.kind === "many")) {
        const ids = [...anchorIds(store, compiled, actor, keys)].sort();
        parts.push(`pick:${name}:${roleName}:${ids.join(",")}`);
      } else if (!open) {
        direct = true;
      }
    }
  }
  if (!anyRules) return { key: "*", deps: emptyDeps() };
  if (direct && !universal) parts.push(`id:${actor}`);
  parts.sort();
  return { key: parts.join("|"), deps: { keys, ranges: [], widened: false } };
}

/** No rules means the model is public. A rule function that omits `read` denies. */
export function accessAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const decision = decide(store, entity, actor, subject);
  if (!decision) return true;
  return decision.read === true;
}

/**
 * May this caller remove the row? `delete` wins when the function returns it,
 * and `update` covers it otherwise. No rules means open.
 */
export function writeAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const decision = decide(store, entity, actor, subject);
  if (!decision) return true;
  return decision.delete ?? decision.update ?? false;
}

/**
 * Each field uses its own write bit when the function returns one, and the
 * model `update` (or `create`) otherwise.
 */
export function fieldsWriteAllowed(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  fields: readonly string[],
): boolean {
  const decision = decide(store, entity, actor, subject);
  if (!decision) return true;
  const fallback = decision.update ?? decision.create ?? false;
  for (const field of fields) {
    const bit = decision.fields?.[field]?.write;
    if (!(bit ?? fallback)) return false;
  }
  return true;
}

/** A field the function names is absent unless its read bit is true. */
export function fieldReadable(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  field: string,
): boolean {
  const decision = decide(store, entity, actor, subject);
  if (!decision) return true;
  const bit = decision.fields?.[field]?.read;
  if (bit === undefined) return true;
  return bit;
}

/**
 * One answer for a whole equality find, when every row is allowed for the
 * same reason. A rule function can read the row, so each row is asked.
 */
export function uniformAccess(
  _store: Readable,
  entity: EntityDef,
  _actor: Id,
  _equalities: readonly { predicate: string; encoded: string }[],
): boolean | undefined {
  if (!modelRules(entity)) return true;
  return undefined;
}

function authFields(auth: AuthSnap): string {
  if (!auth) return "auth:none";
  const fields = Object.keys(auth)
    .filter((key) => key !== "_id")
    .sort()
    .map((key) => `${key}=${JSON.stringify(auth[key])}`);
  return `auth:${fields.join(",")}`;
}

const decisions = new Map<string, RuleDecision>();
const storeIds = new WeakMap<object, number>();
let nextStoreId = 1;

function decide(store: Readable, entity: EntityDef, actor: Id, subject: Id): RuleDecision | undefined {
  const fn = modelRules(entity);
  if (!fn) return undefined;
  const auth = callerAuth(store, entityModels(entity) ?? {}, actor);
  const version = (store as unknown as { version?: number }).version ?? 0;
  let storeId = storeIds.get(store);
  if (!storeId) storeIds.set(store, (storeId = nextStoreId++));
  const key = `${storeId}\u0000${version}\u0000${authFields(auth)}\u0000${actor}\u0000${subject}\u0000${entityName(entity)}`;
  const hit = decisions.get(key);
  if (hit) return hit;
  const roles = modelRoles(entity) ?? {};
  const role: Record<string, boolean> = {};
  for (const [name, path] of Object.entries(roles)) {
    const compiled = compileRole(entity, path);
    role[name] =
      compiled.kind === "flag"
        ? auth?.[compiled.field] === true
        : auth?._id
          ? holds(store, compiled, auth._id, subject)
          : false;
  }
  const decision = fn({ auth, role, row: rowOf(store, entity, subject) }) ?? {};
  if (decisions.size > 4096) decisions.clear();
  decisions.set(key, decision);
  return decision;
}

function rowOf(store: Readable, entity: EntityDef, subject: Id): { _id: string; [field: string]: unknown } {
  return new Proxy({ _id: subject } as { _id: string; [field: string]: unknown }, {
    get(target, key) {
      if (key === "_id") return subject;
      if (typeof key !== "string" || key === "then") return undefined;
      const builder = entity[key];
      if (!(builder instanceof FieldBuilder)) return target[key];
      const values = store.match([subject, predicateOf(entity, key), undefined]).map((triple) => triple[2]);
      return builder.field.multiple ? values : values[0];
    },
  });
}

function holds(store: Readable, path: CompiledPath, authId: Id, subject: Id): boolean {
  let ids = new Set<string>([subject]);
  for (const step of path.steps) {
    const next = new Set<string>();
    if (step.kind === "ref") {
      for (const id of ids) {
        const value = refId(point(store, id, step.predicate));
        if (value) next.add(value);
      }
    } else {
      for (const id of ids) {
        for (const [child] of store.match([undefined, step.predicate, { _id: id }])) next.add(child);
      }
    }
    ids = next;
    if (ids.size === 0) return false;
  }
  for (const id of ids) {
    if (refId(point(store, id, path.authPredicate)) === authId) return true;
  }
  return false;
}

/** The ids just above the many-hop: the teams a caller belongs to, not every row. */
function anchorIds(store: Readable, path: CompiledPath, authId: Id, deps?: Set<string>): Set<string> {
  const manyAt = path.steps.findIndex((step) => step.kind === "many");
  const encoded = encodeValue({ _id: authId });
  deps?.add(keyAV(path.authPredicate, encoded));
  let ids = new Set<string>();
  for (const [subject] of store.match([undefined, path.authPredicate, { _id: authId }])) ids.add(subject);
  for (let index = path.steps.length - 1; index > manyAt; index--) {
    const step = path.steps[index]!;
    const next = new Set<string>();
    if (step.kind !== "ref") continue;
    for (const id of ids) {
      deps?.add(keyAV(step.predicate, encodeValue({ _id: id })));
      for (const [parent] of store.match([undefined, step.predicate, { _id: id }])) next.add(parent);
    }
    ids = next;
  }
  const many = path.steps[manyAt];
  if (!many || many.kind !== "many") return ids;
  const parents = new Set<string>();
  for (const id of ids) {
    deps?.add(keyEA(id, many.predicate));
    const value = refId(point(store, id, many.predicate));
    if (value) parents.add(value);
  }
  return parents;
}

function compileRole(root: EntityDef, path: string): CompiledRole {
  let cache = compiledRoles.get(root);
  if (!cache) compiledRoles.set(root, (cache = new Map()));
  const hit = cache.get(path);
  if (hit) return hit;
  const compiled = path.startsWith("$auth.") ? compileFlag(root, path) : compilePath(root, path);
  cache.set(path, compiled);
  return compiled;
}

function compileFlag(root: EntityDef, path: string): CompiledRole {
  const field = path.slice("$auth.".length);
  const auth = entityModels(root)?.["$Auth"];
  const builder = auth?.[field];
  const types = builder instanceof FieldBuilder ? typesOf(builder) : [];
  if (!/^\$auth\.[A-Za-z_][A-Za-z0-9_]*$/.test(path) || types.length !== 1 || types[0] !== "boolean") {
    throw new Error(`Role "${path}" is not a boolean on $Auth.`);
  }
  return { kind: "flag", field };
}

/** The path is taken literally. The last segment must be a ref to `$Auth`. */
function compilePath(root: EntityDef, path: string): CompiledPath {
  const parts = path.split(".");
  let cursor: EntityDef = root;
  const steps: Step[] = [];
  for (const part of parts) {
    const value = cursor[part];
    if (isMany(value)) {
      const target = manyTarget(value);
      steps.push({ kind: "many", predicate: predicateOf(target, value.field) });
      cursor = target;
      continue;
    }
    if (!(value instanceof FieldBuilder) || !typesOf(value).includes("ref")) {
      throw new Error(`Role path "${path}" cannot walk through "${part}" on ${safeName(cursor)}.`);
    }
    const target = refTarget(value);
    if (!target) throw new Error(`Role path "${path}" has a ref without a target.`);
    steps.push({ kind: "ref", predicate: predicateOf(cursor, part) });
    cursor = target;
  }
  if (safeName(cursor) !== "$Auth") {
    throw new Error(`Role path "${path}" must end on a $Auth ref.`);
  }
  const last = steps.pop();
  if (!last || last.kind !== "ref") throw new Error(`Role path "${path}" must end on a $Auth ref.`);
  return { kind: "path", steps, authPredicate: last.predicate };
}

function point(store: Readable, subject: Id, predicate: string): Value | undefined {
  return store.match([subject, predicate, undefined])[0]?.[2];
}

function refId(value: Value | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (value !== undefined && isRef(value)) return value._id;
  return undefined;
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

export function assertRolePaths(entities: Record<string, EntityDef>): void {
  for (const entity of Object.values(entities)) {
    for (const path of Object.values(modelRoles(entity) ?? {})) compileRole(entity, path);
  }
}

export type { RuleFn };
