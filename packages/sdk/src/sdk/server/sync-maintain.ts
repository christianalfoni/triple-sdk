/**
 * Live results for snapshotless sync, shared and patched.
 *
 * Access equivalence. Two actors share one result for a query shape when
 * their access *bindings* match. A binding is the part of a model rule that
 * depends on who is asking:
 *
 * - `me(field)` binds the actor id. Two people do not share a result while
 *   that rule can still match the query — a draft owned by one of them would
 *   leak. A `where` that contradicts the rule's `.when` (status is `open`,
 *   and the me-rule only applies to drafts) drops the binding, so it does
 *   not split the group.
 * - `via(field, Link, user)` binds the sorted set of link keys whose user is
 *   the actor (the team ids, usually). Same membership set, same binding.
 *
 * The key is those bindings, sorted. Relevance does not mention the actor,
 * so it is not part of the key. Included entities contribute their own rules.
 *
 * Topics. Each shape is indexed by the entities and predicates it reads,
 * including equality values (`issue/team = team_1`). A write collects the
 * shapes that name a predicate in the delta, then drops shapes whose `where`
 * cannot see the touched subjects. A title edit on team 0 does not re-check
 * team 1's board.
 *
 * Incremental maintenance. The shared result remembers every matching root,
 * in order, and the triples of the window. A touched root is re-checked
 * (where, access of the representative actor, relevance, retention) and
 * inserted, removed, or updated. A window emits the row that fell out and
 * pulls the next root in. Anything else — a custom retention rule, which can
 * read rows the delta did not name — rebuilds the group and is logged.
 *
 * The group *is* the reset cache: a later connection with the same shape and
 * the same access key is handed that result instead of running the query.
 * Time-based relevance records the next expiry of each root; a timer (or
 * `sweepRetention`) removes rows whose last `.for` rule has lapsed.
 */

import {
  eachField,
  entityName,
  modelAccess,
  predicateOf,
  subjectEntityName,
  type AccessRule,
  type EntityDef,
  type RelevanceRule,
} from "../shared/schema.ts";
import type { WhereClause } from "../shared/sync.ts";
import type { Delta, Id, Readable, Triple, Value } from "../shared/types.ts";
import { isRef } from "../shared/value.ts";

export type MaintainQuery = {
  name: string;
  entity: EntityDef;
  wheres: readonly WhereClause[];
  includes: readonly { entity: EntityDef; ref: string }[];
  order?: { field: string; direction: "asc" | "desc" };
  limit?: number;
  shape: string;
};

export type MaintainResult = {
  triples: Map<string, Triple>;
  allRoots: readonly Id[];
};

/** A shared result whose triples were replaced. `before` is the previous map. */
export type MaintainPatch = {
  key: string;
  before: Map<string, Triple>;
  after: Map<string, Triple>;
};

export type MaintainHost = {
  now(): number;
  storage(): Readable;
  /** Full evaluation for one actor. Counted as a compute by the caller. */
  compute(spec: MaintainQuery, actor: Id): MaintainResult;
  accessKey(spec: MaintainQuery, actor: Id): string;
  /** where + access + relevance + retention for this actor. */
  visible(spec: MaintainQuery, actor: Id, subject: Id): boolean;
  triplesFor(spec: MaintainQuery, actor: Id, roots: readonly Id[]): Map<string, Triple>;
  /** When this root stops being relevant by the clock, or null if a `.while` holds. */
  expiry(spec: MaintainQuery, subject: Id): number | null;
  fallback(reason: string): void;
  onIvm(): void;
  /** Custom retention can see rows the delta did not name, so IVM is not enough. */
  retention(): boolean;
};

type Group = {
  key: string;
  spec: MaintainQuery;
  actor: Id;
  triples: Map<string, Triple>;
  allRoots: Id[];
  window: Id[];
  /** subject → token of its heap entry. Stale entries are ignored. */
  token: Map<Id, number>;
};

type HeapItem = { at: number; key: string; subject: Id; token: number };

export class SyncMaintainer {
  readonly #groups = new Map<string, Group>();
  readonly #byShape = new Map<string, Set<string>>();
  readonly #topics = new Map<string, Set<string>>();
  readonly #registered = new Set<string>();
  readonly #heap: HeapItem[] = [];
  #seq = 1;

  constructor(private readonly host: MaintainHost) {}

  /** Current result for this actor and shape, computing and remembering it if needed. */
  result(spec: MaintainQuery, actor: Id): Map<string, Triple> {
    return this.#group(spec, actor).triples;
  }

  /** The shared result, including its identity, creating it if this is the first reader. */
  identity(spec: MaintainQuery, actor: Id): { key: string; triples: Map<string, Triple> } {
    const group = this.#group(spec, actor);
    return { key: group.key, triples: group.triples };
  }

  groupCount(): number {
    return this.#groups.size;
  }

  /** Triples of a shared result, if it has been built. */
  triplesOf(key: string): Map<string, Triple> | undefined {
    return this.#groups.get(key)?.triples;
  }

  /** Patch shared results for this commit. Call before readers diff. */
  apply(delta: Delta): MaintainPatch[] {
    const patches: MaintainPatch[] = [];
    const store = this.host.storage();
    const predicates = new Set<string>();
    const subjects = new Set<Id>();
    for (const triple of [...delta.added, ...delta.removed]) {
      predicates.add(triple[1]);
      subjects.add(triple[0]);
    }
    const shapes = this.#shapesFor(predicates, subjects);
    for (const shape of shapes) {
      const keys = this.#byShape.get(shape);
      if (!keys) continue;
      const sample = this.#groups.get([...keys][0] ?? "");
      if (!sample) continue;
      if (this.#linkDelta(sample.spec, predicates)) {
        // Membership changed who is in the group, not which rows the group holds.
        continue;
      }
      if (this.host.retention()) {
        for (const key of keys) {
          const group = this.#groups.get(key);
          if (!group) continue;
          this.host.fallback("retention");
          this.#watch(group, patches, () => this.#fill(group, this.host.compute(group.spec, group.actor)));
        }
        continue;
      }
      for (const key of keys) {
        const group = this.#groups.get(key);
        if (!group) continue;
        const roots = [...subjects].filter((id) => subjectEntityName(id) === entityName(group.spec.entity));
        if (roots.length === 0) {
          if (this.#includeTouched(group.spec, predicates)) {
            this.#watch(group, patches, () => this.#refreshWindow(group));
          }
          continue;
        }
        if (!this.#whereCares(group, roots, store)) continue;
        this.#watch(group, patches, () => this.#ivm(group, roots));
      }
    }
    return patches;
  }

  /** Drop roots whose `.for` deadline has passed. Returns the results that changed. */
  expire(now: number): MaintainPatch[] {
    const patches: MaintainPatch[] = [];
    // A row that is still visible at its deadline must not be pushed back onto
    // the heap at a time this same loop would pop, or the loop never ends.
    const seen = new Set<string>();
    while (this.#heap.length > 0 && this.#heap[0]!.at <= now) {
      const item = this.#pop();
      const group = this.#groups.get(item.key);
      if (!group || group.token.get(item.subject) !== item.token) continue;
      if (!group.allRoots.includes(item.subject)) continue;
      const mark = `${item.key}\0${item.subject}`;
      if (seen.has(mark)) {
        this.#schedule(group, item.subject, now + 1);
        continue;
      }
      seen.add(mark);
      const again = this.host.expiry(group.spec, item.subject);
      // `null` means a `.while` holds (or there is no clock rule): the timer
      // does not remove the row. A future deadline is re-armed.
      if (again === null || again > now) {
        if (again !== null) this.#schedule(group, item.subject, again);
        continue;
      }
      this.#watch(group, patches, () => this.#ivm(group, [item.subject]));
    }
    return patches;
  }

  nextExpiry(): number | null {
    return this.#heap[0]?.at ?? null;
  }

  forgetShape(shape: string): void {
    // Groups stay while any subscriber might still reset onto them. They are
    // small (one result per equivalence class) and replaced by IVM.
    void shape;
  }

  #group(spec: MaintainQuery, actor: Id): Group {
    const access = this.host.accessKey(spec, actor);
    const key = `${spec.shape}\0${access}`;
    let group = this.#groups.get(key);
    if (group) return group;
    this.#index(spec);
    group = {
      key,
      spec,
      actor,
      triples: new Map(),
      allRoots: [],
      window: [],
      token: new Map(),
    };
    this.#groups.set(key, group);
    let list = this.#byShape.get(spec.shape);
    if (!list) this.#byShape.set(spec.shape, (list = new Set()));
    list.add(key);
    this.#fill(group, this.host.compute(spec, actor));
    return group;
  }

  #watch(group: Group, patches: MaintainPatch[], run: () => void): void {
    const before = group.triples;
    run();
    if (group.triples !== before) patches.push({ key: group.key, before, after: group.triples });
  }

  #fill(group: Group, result: MaintainResult): void {
    group.allRoots = [...result.allRoots];
    group.window = group.spec.limit !== undefined ? group.allRoots.slice(0, group.spec.limit) : [...group.allRoots];
    group.triples = result.triples;
    this.#reschedule(group);
  }

  #ivm(group: Group, subjects: readonly Id[]): void {
    this.host.onIvm();
    const spec = group.spec;
    let changed = false;
    for (const subject of subjects) {
      const show = this.host.visible(spec, group.actor, subject);
      const at = group.allRoots.indexOf(subject);
      if (show && at === -1) {
        this.#insert(group, subject);
        changed = true;
      } else if (!show && at !== -1) {
        group.allRoots.splice(at, 1);
        changed = true;
      } else if (show && at !== -1 && this.#orderMoved(group, subject, at)) {
        group.allRoots.splice(at, 1);
        this.#insert(group, subject);
        changed = true;
      }
    }
    if (!changed && subjects.every((id) => !group.window.includes(id))) return;
    this.#refreshWindow(group);
  }

  #refreshWindow(group: Group): void {
    const next = group.spec.limit !== undefined ? group.allRoots.slice(0, group.spec.limit) : [...group.allRoots];
    group.window = next;
    group.triples = this.host.triplesFor(group.spec, group.actor, next);
    this.#reschedule(group);
  }

  #insert(group: Group, subject: Id): void {
    const spec = group.spec;
    if (!spec.order) {
      const at = group.allRoots.findIndex((id) => id > subject);
      group.allRoots.splice(at === -1 ? group.allRoots.length : at, 0, subject);
      return;
    }
    const store = this.host.storage();
    const value = store.match([subject, predicateOf(spec.entity, spec.order.field), undefined])[0]?.[2];
    let lo = 0;
    let hi = group.allRoots.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const other = group.allRoots[mid]!;
      const otherValue = store.match([other, predicateOf(spec.entity, spec.order.field), undefined])[0]?.[2];
      if (beats(value, subject, otherValue, other, spec.order.direction) < 0) hi = mid;
      else lo = mid + 1;
    }
    group.allRoots.splice(lo, 0, subject);
  }

  #orderMoved(group: Group, subject: Id, at: number): boolean {
    if (!group.spec.order) return false;
    const store = this.host.storage();
    const predicate = predicateOf(group.spec.entity, group.spec.order.field);
    const value = store.match([subject, predicate, undefined])[0]?.[2];
    const prev = group.allRoots[at - 1];
    const next = group.allRoots[at + 1];
    if (prev) {
      const prevValue = store.match([prev, predicate, undefined])[0]?.[2];
      if (beats(value, subject, prevValue, prev, group.spec.order.direction) < 0) return true;
    }
    if (next) {
      const nextValue = store.match([next, predicate, undefined])[0]?.[2];
      if (beats(value, subject, nextValue, next, group.spec.order.direction) > 0) return true;
    }
    return false;
  }

  #index(spec: MaintainQuery): void {
    if (this.#registered.has(spec.shape)) return;
    this.#registered.add(spec.shape);
    for (const topic of topicsOf(spec)) {
      let set = this.#topics.get(topic);
      if (!set) this.#topics.set(topic, (set = new Set()));
      set.add(spec.shape);
    }
  }

  #shapesFor(predicates: Set<string>, subjects: Set<Id>): Set<string> {
    const shapes = new Set<string>();
    const add = (topic: string) => {
      const set = this.#topics.get(topic);
      if (set) for (const shape of set) shapes.add(shape);
    };
    for (const predicate of predicates) add(`pred:${predicate}`);
    for (const subject of subjects) add(`entity:${subjectEntityName(subject)}`);
    return shapes;
  }

  #linkDelta(spec: MaintainQuery, predicates: Set<string>): boolean {
    for (const entity of [spec.entity, ...spec.includes.map((include) => include.entity)]) {
      for (const rule of modelAccess(entity) ?? []) {
        if (rule.kind !== "via" || !rule.link || !rule.userField || !rule.keyField) continue;
        if (predicates.has(predicateOf(rule.link, rule.userField)) || predicates.has(predicateOf(rule.link, rule.keyField))) {
          return true;
        }
      }
    }
    return false;
  }

  #includeTouched(spec: MaintainQuery, predicates: Set<string>): boolean {
    for (const include of spec.includes) {
      for (const [field] of eachField(include.entity)) {
        if (predicates.has(predicateOf(include.entity, field))) return true;
      }
    }
    return false;
  }

  #whereCares(group: Group, roots: readonly Id[], store: Readable): boolean {
    if (group.spec.wheres.length === 0) return true;
    for (const id of roots) {
      if (group.allRoots.includes(id)) return true;
      if (holdsWhere(store, group.spec, id, this.host.now())) return true;
    }
    return false;
  }

  #reschedule(group: Group): void {
    for (const subject of group.allRoots) {
      const at = this.host.expiry(group.spec, subject);
      if (at === null) {
        group.token.delete(subject);
        continue;
      }
      this.#schedule(group, subject, at);
    }
  }

  #schedule(group: Group, subject: Id, at: number): void {
    const token = this.#seq++;
    group.token.set(subject, token);
    this.#push({ at, key: group.key, subject, token });
  }

  #push(item: HeapItem): void {
    this.#heap.push(item);
    let i = this.#heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.#heap[parent]!.at <= this.#heap[i]!.at) break;
      const tmp = this.#heap[parent]!;
      this.#heap[parent] = this.#heap[i]!;
      this.#heap[i] = tmp;
      i = parent;
    }
  }

  #pop(): HeapItem {
    const top = this.#heap[0]!;
    const last = this.#heap.pop()!;
    if (this.#heap.length > 0) {
      this.#heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.#heap.length && this.#heap[left]!.at < this.#heap[smallest]!.at) smallest = left;
        if (right < this.#heap.length && this.#heap[right]!.at < this.#heap[smallest]!.at) smallest = right;
        if (smallest === i) break;
        const tmp = this.#heap[smallest]!;
        this.#heap[smallest] = this.#heap[i]!;
        this.#heap[i] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

export function topicsOf(spec: MaintainQuery): string[] {
  const topics = new Set<string>();
  const watch = (entity: EntityDef) => {
    topics.add(`entity:${entityName(entity)}`);
    for (const [field] of eachField(entity)) topics.add(`pred:${predicateOf(entity, field)}`);
    for (const rule of modelAccess(entity) ?? []) {
      if (rule.kind === "via" && rule.link && rule.userField && rule.keyField) {
        topics.add(`entity:${entityName(rule.link)}`);
        topics.add(`pred:${predicateOf(rule.link, rule.userField)}`);
        topics.add(`pred:${predicateOf(rule.link, rule.keyField)}`);
      }
    }
  };
  watch(spec.entity);
  for (const include of spec.includes) watch(include.entity);
  for (const where of spec.wheres) {
    if ("withinMs" in where) continue;
    const predicate = predicateOf(spec.entity, where.field);
    const values = "anyOf" in where ? where.anyOf : [where.value];
    for (const value of values) topics.add(`value:${predicate}=${JSON.stringify(value)}`);
  }
  return [...topics];
}

export function holdsWhere(store: Readable, spec: MaintainQuery, subject: Id, now = Date.now()): boolean {
  if (store.match([subject, undefined, undefined]).length === 0) return false;
  for (const where of spec.wheres) {
    const predicate = predicateOf(spec.entity, where.field);
    const actual = store.match([subject, predicate, undefined]).map((triple) => triple[2]);
    if ("withinMs" in where) {
      if (!actual.some((held) => typeof held === "number" && held >= now - where.withinMs)) return false;
      continue;
    }
    const expected = "anyOf" in where ? where.anyOf : [where.value];
    if (!expected.some((value) => actual.some((held) => sameValue(held, value)))) return false;
  }
  return true;
}

function sameValue(actual: Value, expected: Value): boolean {
  if (isRef(expected)) return isRef(actual) && actual.id === expected.id;
  return actual === expected;
}

/** Negative when (value, id) sorts before (other, otherId). */
function beats(
  value: Value | undefined,
  id: Id,
  other: Value | undefined,
  otherId: Id,
  direction: "asc" | "desc",
): number {
  const sign = direction === "desc" ? -1 : 1;
  const base =
    value !== undefined && other !== undefined ? sign * compare(value, other) : compare(value, other);
  if (base !== 0) return base;
  return id < otherId ? -1 : id > otherId ? 1 : 0;
}

function compare(a: Value | undefined, b: Value | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isRef(a) && isRef(b)) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return 0;
}

/** Bindings that decide whether two actors see the same rows. See the file header. */
export function bindingsFor(
  store: Readable,
  actor: Id,
  entity: EntityDef,
  wheres: readonly WhereClause[],
): string[] {
  const rules = modelAccess(entity) ?? [];
  const parts: string[] = [];
  for (const rule of rules) {
    if (!ruleCanMatch(rule, wheres)) continue;
    if (rule.kind === "me") {
      parts.push(`me:${entityName(entity)}:${rule.field}:${actor}`);
    } else if (rule.link && rule.userField && rule.keyField) {
      const keys = linkKeys(store, actor, rule);
      parts.push(`via:${entityName(entity)}:${rule.field}:${keys.join(",")}`);
    }
  }
  return parts;
}

function ruleCanMatch(rule: AccessRule, wheres: readonly WhereClause[]): boolean {
  for (const cond of rule.when) {
    const where = wheres.find((clause) => clause.field === cond.field);
    if (!where || "withinMs" in where) continue;
    const have = "anyOf" in where ? where.anyOf : [where.value];
    if ("equals" in cond) {
      const allowed = Array.isArray(cond.equals) ? cond.equals : [cond.equals];
      if (!have.some((value) => allowed.some((ok) => sameValue(value, ok)))) return false;
    } else {
      const banned = Array.isArray(cond.not) ? cond.not : [cond.not];
      if (have.length > 0 && have.every((value) => banned.some((no) => sameValue(value, no)))) return false;
    }
  }
  return true;
}

function linkKeys(store: Readable, actor: Id, rule: AccessRule): string[] {
  if (!rule.link || !rule.userField || !rule.keyField) return [];
  const userPredicate = predicateOf(rule.link, rule.userField);
  const keyPredicate = predicateOf(rule.link, rule.keyField);
  const userValue: Value = rule.userIsRef === false ? actor : { id: actor };
  const keys = new Set<string>();
  for (const [link] of store.match([undefined, userPredicate, userValue])) {
    for (const triple of store.match([link, keyPredicate, undefined])) {
      if (isRef(triple[2])) keys.add(triple[2].id);
      else if (typeof triple[2] === "string" || typeof triple[2] === "number") keys.add(String(triple[2]));
    }
  }
  return [...keys].sort();
}

/** Clock time at which every `.for` rule has lapsed, if no `.while` currently holds. */
export function relevanceExpiry(row: { [field: string]: unknown }, rules: readonly RelevanceRule[] | undefined, _now: number): number | null {
  if (!rules || rules.length === 0) return null;
  for (const rule of rules) {
    if (rule.kind !== "while") continue;
    if (rule.values.some((value) => sameValue(row[rule.field] as Value, value) || (Array.isArray(row[rule.field]) && (row[rule.field] as Value[]).some((item) => sameValue(item, value))))) {
      return null;
    }
  }
  let latest: number | null = null;
  for (const rule of rules) {
    if (rule.kind !== "for") continue;
    const at = row[rule.field];
    if (typeof at !== "number") continue;
    // First millisecond the row is stale. isRelevant keeps the row while
    // `now <= timestamp + ms`, so the timer wakes one millisecond later.
    const end = at + rule.ms + 1;
    if (latest === null || end > latest) latest = end;
  }
  return latest;
}
