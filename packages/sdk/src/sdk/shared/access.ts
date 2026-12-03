/**
 * SPEC §6.11 — declarative model access.
 *
 * `.query()` rules are the query grant. A caller's access class is the set of
 * grants those rules resolve to: their own id for `me`, and the sorted link
 * keys for `via` (the teams they belong to). Two callers with the same grants
 * share a function execution. A closure `Policy` is the escape hatch and is
 * not shared. `.access()` is a deprecated alias of `.query()`.
 */

import {
  modelAccess,
  modelWrite,
  predicateOf,
  type AccessRule,
  type AppSchema,
  type EntityDef,
} from "./schema.ts";
import type { Id, Readable, Value } from "./types.ts";
import { encodeValue, isRef } from "./value.ts";
import { keyAV, keyEA, type SealedReadSet } from "./fnquery.ts";

const emptyDeps = (): SealedReadSet => ({ keys: new Set(), ranges: [], widened: false });

/** Grants that decide whether two actors see the same rows. */
export function accessGrants(
  store: Readable,
  schema: AppSchema,
  actor: Id,
): { key: string; deps: SealedReadSet } {
  const parts: string[] = [];
  const keys = new Set<string>();
  for (const [name, entity] of Object.entries(schema.entities)) {
    const rules = modelAccess(entity);
    if (!rules) continue;
    for (const rule of rules) {
      if (rule.kind === "me") {
        parts.push(`me:${name}:${rule.field}:${actor}`);
        continue;
      }
      const linked = linkKeys(store, actor, rule, keys);
      parts.push(`via:${name}:${rule.field}:${linked.join(",")}`);
    }
  }
  parts.sort();
  if (parts.length === 0) return { key: "*", deps: emptyDeps() };
  return { key: parts.join("|"), deps: { keys, ranges: [], widened: false } };
}

/**
 * May this actor see this subject under its model rules? No rules means the
 * entity is public. Several rules are OR. Only the fields a rule names are
 * read, so a title write does not invalidate a rule that looks at `team`.
 */
export function accessAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const rules = modelAccess(entity);
  if (!rules || rules.length === 0) return true;
  return grantsAllow(store, entity, actor, subject, rules);
}

/**
 * May this actor write this subject? The mutate grant (`.mutate()`) wins when
 * it is set, including an empty list (nobody). Otherwise the query grant
 * applies. No rules means open. `.write()` is a deprecated alias of `.mutate()`.
 */
export function writeAllows(store: Readable, entity: EntityDef, actor: Id, subject: Id): boolean {
  const write = modelWrite(entity);
  if (write) return write.length > 0 && grantsAllow(store, entity, actor, subject, write);
  const read = modelAccess(entity);
  if (!read || read.length === 0) return true;
  return grantsAllow(store, entity, actor, subject, read);
}

function grantsAllow(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  rules: readonly AccessRule[],
): boolean {
  return rules.some((rule) => ruleAllows(store, entity, actor, subject, rule));
}

function ruleAllows(
  store: Readable,
  entity: EntityDef,
  actor: Id,
  subject: Id,
  rule: AccessRule,
): boolean {
  if (!whenHolds(store, entity, subject, rule)) return false;
  if (rule.kind === "me") {
    return store
      .match([subject, predicateOf(entity, rule.field), undefined])
      .some((triple) => actorHolds(triple[2], actor));
  }
  if (!rule.link || !rule.keyField || !rule.userField) return false;
  const keyPredicate = predicateOf(rule.link, rule.keyField);
  const userPredicate = predicateOf(rule.link, rule.userField);
  const userValue: Value = rule.userIsRef === false ? actor : { id: actor };
  for (const triple of store.match([subject, predicateOf(entity, rule.field), undefined])) {
    for (const [link] of store.match([undefined, keyPredicate, triple[2]])) {
      if (store.match([link, userPredicate, userValue]).length > 0) return true;
    }
  }
  return false;
}

function whenHolds(store: Readable, entity: EntityDef, subject: Id, rule: AccessRule): boolean {
  for (const cond of rule.when) {
    const actual = store.match([subject, predicateOf(entity, cond.field), undefined]).map((triple) => triple[2]);
    if ("not" in cond) {
      const banned = Array.isArray(cond.not) ? cond.not : [cond.not];
      if (banned.some((value) => actual.some((held) => same(held, value)))) return false;
    } else {
      const allowed = Array.isArray(cond.equals) ? cond.equals : [cond.equals];
      if (!allowed.some((value) => actual.some((held) => same(held, value)))) return false;
    }
  }
  return true;
}

function linkKeys(store: Readable, actor: Id, rule: AccessRule, deps: Set<string>): string[] {
  if (!rule.link || !rule.userField || !rule.keyField) return [];
  const userPredicate = predicateOf(rule.link, rule.userField);
  const keyPredicate = predicateOf(rule.link, rule.keyField);
  const userValue: Value = rule.userIsRef === false ? actor : { id: actor };
  deps.add(keyAV(userPredicate, encodeValue(userValue)));
  const keys = new Set<string>();
  for (const [link] of store.match([undefined, userPredicate, userValue])) {
    deps.add(keyEA(link, keyPredicate));
    for (const triple of store.match([link, keyPredicate, undefined])) {
      if (isRef(triple[2])) keys.add(triple[2].id);
      else if (typeof triple[2] === "string" || typeof triple[2] === "number") keys.add(String(triple[2]));
    }
  }
  return [...keys].sort();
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
