/**
 * Roles and rules.
 *
 * A role path is a ref chain that ends at `$Auth`. `"author"` on a comment
 * walks the author to the user, then that user's auth ref, and compares the
 * id with `$auth.id`. `"team.members.user"` does the same through the member
 * rows. `$auth.isAdmin` is the in-memory auth row, not a hop. Callers with the
 * same auth fields and the same resolved many-paths share one execution.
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
  type AnyFieldBuilder,
  type EntityDef,
  type RuleDecision,
  type RuleFn,
} from "./schema.ts";
import type { Id, Readable, Value } from "./types.ts";
import { encodeValue, isRef } from "./value.ts";

const emptyDeps = (): SealedReadSet => ({ keys: new Set(), ranges: [], widened: false });

type Step = { kind: "ref"; predicate: string } | { kind: "many"; predicate: string };

type CompiledPath = { steps: Step[]; authPredicate: string };

const compiledPaths = new WeakMap<EntityDef, Map<string, CompiledPath>>();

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
    for (const roleName of Object.keys(roles ?? {})) role[roleName] = false;
    let open = false;
    try {
      open = fn({ $auth: auth, role, row: { id: "" } }).read === true;
    } catch {
      open = false;
    }
    if (!open) universal = false;
    for (const [roleName, path] of Object.entries(roles ?? {})) {
      const compiled = compilePath(entity, path);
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
    .filter((key) => key !== "id")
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
    role[name] = auth?.id ? holds(store, compilePath(entity, path), auth.id, subject) : false;
  }
  const decision = fn({ $auth: auth, role, row: rowOf(store, entity, subject) }) ?? {};
  if (decisions.size > 4096) decisions.clear();
  decisions.set(key, decision);
  return decision;
}

function rowOf(store: Readable, entity: EntityDef, subject: Id): { id: string; [field: string]: unknown } {
  return new Proxy({ id: subject } as { id: string; [field: string]: unknown }, {
    get(target, key) {
      if (key === "id") return subject;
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
        for (const [child] of store.match([undefined, step.predicate, { id }])) next.add(child);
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
  const encoded = encodeValue({ id: authId });
  deps?.add(keyAV(path.authPredicate, encoded));
  let ids = new Set<string>();
  for (const [subject] of store.match([undefined, path.authPredicate, { id: authId }])) ids.add(subject);
  for (let index = path.steps.length - 1; index > manyAt; index--) {
    const step = path.steps[index]!;
    const next = new Set<string>();
    if (step.kind !== "ref") continue;
    for (const id of ids) {
      deps?.add(keyAV(step.predicate, encodeValue({ id })));
      for (const [parent] of store.match([undefined, step.predicate, { id }])) next.add(parent);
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

export function compilePath(root: EntityDef, path: string): CompiledPath {
  let cache = compiledPaths.get(root);
  if (!cache) compiledPaths.set(root, (cache = new Map()));
  const hit = cache.get(path);
  if (hit) return hit;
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
  const seen = new Set<EntityDef>();
  while (safeName(cursor) !== "$Auth") {
    if (seen.has(cursor)) throw new Error(`Role path "${path}" does not reach $Auth.`);
    seen.add(cursor);
    const toward = eachRef(cursor).filter(([, builder]) => reachesAuth(refTarget(builder)));
    if (toward.length !== 1) {
      throw new Error(
        `Role path "${path}" ends on ${safeName(cursor)}, which does not have one ref chain to $Auth.`,
      );
    }
    const [name, builder] = toward[0]!;
    steps.push({ kind: "ref", predicate: predicateOf(cursor, name) });
    cursor = refTarget(builder)!;
  }
  const last = steps.pop();
  if (!last || last.kind !== "ref") throw new Error(`Role path "${path}" does not end at $Auth.`);
  const compiled = { steps, authPredicate: last.predicate };
  cache.set(path, compiled);
  return compiled;
}

function reachesAuth(entity: EntityDef | undefined, depth = 6): boolean {
  if (!entity || depth < 0) return false;
  if (safeName(entity) === "$Auth") return true;
  return eachRef(entity).some(([, builder]) => reachesAuth(refTarget(builder), depth - 1));
}

function eachRef(entity: EntityDef): [string, AnyFieldBuilder][] {
  const out: [string, AnyFieldBuilder][] = [];
  for (const [name, builder] of Object.entries(entity)) {
    if (builder instanceof FieldBuilder && typesOf(builder).includes("ref")) out.push([name, builder]);
  }
  return out;
}

function point(store: Readable, subject: Id, predicate: string): Value | undefined {
  return store.match([subject, predicate, undefined])[0]?.[2];
}

function refId(value: Value | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (value !== undefined && isRef(value)) return value.id;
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
    for (const path of Object.values(modelRoles(entity) ?? {})) compilePath(entity, path);
  }
}

export type { RuleFn };
