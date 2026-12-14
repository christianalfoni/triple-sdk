/**
 * Roles and rules.
 *
 * A role is an explicit path that ends on a `$actor` ref (`"author.actor"`,
 * `"team.members.user.actor"`), compared with `actor._id`, or `"$actor.isAdmin"`
 * when that actor field is boolean. There is no search past the last segment.
 * Callers with the same actor fields and the same anchor ids share one
 * execution. A many-hop resolves backwards from $actor through the indexes,
 * so the anchor is the caller's own rows (every team they belong to, at
 * whatever depth the path names). A direct path adds the caller id only when the actor booleans
 * alone do not grant the read. A `where` on a rule entry is not part of that
 * key: it filters the real row, and it is never tried against a blank one.
 */

import { writtenBetween } from "./journal.ts";
import { ACTOR_ENTITY, callerActor, type ActorSnap } from "./actor.ts";
import { keyAV, keyEA } from "./fnquery.ts";
import {
  FieldBuilder,
  entityModels,
  entityName,
  isMany,
  manyTarget,
  isNotCmp,
  modelRoles,
  modelRules,
  predicateOf,
  refTarget,
  ruleList,
  type CompareOp,
  type EntityDef,
  type RuleDecision,
  type RuleFn,
  type RoleSpec,
  type RuleListInput,
  type RuleTermInput,
  type RuleWhereFnInput,
} from "./schema.ts";
import { withDelta } from "./store.ts";
import type { Delta, Id, Pattern, Readable, Triple, Value } from "./types.ts";
import { encodeValue, isRef } from "./value.ts";

type Step = { kind: "ref"; predicate: string } | { kind: "many"; predicate: string };

type CompiledPath = { kind: "path"; steps: Step[]; actorPredicate: string };

/**
 * `["$actor.orgId", "=", "project.orgId"]`: the actor field, the hops from the
 * row to the field compared (`steps`), and that field's predicate (`end`).
 */
type CompiledCompare = { kind: "compare"; field: string; op: CompareOp; steps: Step[]; end: string; ref: boolean };

type CompiledRole = CompiledPath | CompiledCompare | { kind: "flag"; field: string };

const compiledRoles = new WeakMap<EntityDef, Map<string, CompiledRole>>();


/**
 * One question a run's rules asked about its caller, with the answer they
 * got: "is team_web one of mine?" → "yes". A run's answer depends on its
 * caller only through these, so anyone who gives the same answers to every
 * question a run asked would get the same result: they can share it.
 */
export type CallerFact = {
  /** Identifies the question. Two runs asking the same thing use the same key. */
  readonly key: string;
  /** The question in words, for tools. */
  readonly question: string;
  readonly answer: string;
  /**
   * The row a question is about ("is issue_17's owner me?"), when it is about
   * one row: only a write to that row can change its answer.
   */
  readonly subject?: Id;
  /** The same question, asked of another caller. */
  ask(store: Readable, actorId: Id): string;
};

/** The questions one run asked about its caller, in the order it first asked them. */
export class CallerFacts {
  readonly asked = new Map<string, CallerFact>();

  has(key: string): boolean {
    return this.asked.has(key);
  }

  add(fact: CallerFact): void {
    if (!this.asked.has(fact.key)) this.asked.set(fact.key, fact);
  }
}

const YES = "yes";
const NO = "no";
const yesNo = (held: boolean) => (held ? YES : NO);

/** `$actor.<field>`: a flag, or a field a comparison role compares. */
function noteField(facts: CallerFacts, entities: Record<string, EntityDef>, actor: ActorSnap, field: string): void {
  const key = `f\u0000${field}`;
  if (facts.has(key)) return;
  const text = (snap: ActorSnap) => JSON.stringify(snap?.[field] ?? null);
  facts.add({ key, question: `my ${field}`, answer: text(actor), ask: (store, actorId) => text(callerActor(store, entities, actorId)) });
}

/** A membership role: is this anchor (a team) one of mine? */
function noteAnchor(facts: CallerFacts, path: CompiledPath, label: string, anchor: Id, held: boolean): void {
  const key = `a\u0000${pathKey(path)}\u0000${anchor}`;
  if (facts.has(key)) return;
  facts.add({
    key,
    question: `${label}: ${anchor} is mine`,
    answer: yesNo(held),
    // Through the cache of the asking view: one walk of the caller's
    // memberships for every team asked about in one round.
    ask: (store, actorId) => yesNo(actorId !== "" && cachedAnchors(store, path, actorId).has(anchor)),
  });
}

/** A direct role (`owner.actor`): does this row's path lead to me? */
function noteDirect(facts: CallerFacts, path: CompiledPath, label: string, subject: Id, held: boolean): void {
  const key = `d\u0000${pathKey(path)}\u0000${subject}`;
  if (facts.has(key)) return;
  facts.add({
    key,
    question: `${label}: ${subject} is mine`,
    answer: yesNo(held),
    subject,
    ask: (store, actorId) => yesNo(actorId !== "" && directHolds(store, path, actorId, subject)),
  });
}

/** A caller fact without its `ask`: what crosses to and from a worker thread. */
export type CallerFactData = { key: string; question: string; answer: string; subject?: Id };

export function callerFactData(fact: CallerFact): CallerFactData {
  return { key: fact.key, question: fact.question, answer: fact.answer, ...(fact.subject !== undefined ? { subject: fact.subject } : {}) };
}

/**
 * A fact made on another thread, with its `ask` again. Every kind is named by
 * its key: `f` an actor field, `a` an anchor on a role path, `d` a row's direct
 * path, `s` an actor row, `me` the caller. A role path is written out whole in
 * the key (`pathKey`), so it is rebuilt from it.
 */
export function callerFactFrom(data: CallerFactData, entities: Record<string, EntityDef>): CallerFact {
  // A fact is its key and its answer: built once, then the same object for
  // every reply that brings it. Every reply built each of its facts again.
  let facts = factObjects.get(entities);
  if (!facts) factObjects.set(entities, (facts = new Map()));
  const id = `${data.key}\u0001${data.answer}`;
  const known = facts.get(id);
  if (known && known.question === data.question && known.subject === data.subject) return known;
  if (facts.size > 200_000) facts.clear();
  const ask = known?.ask ?? factAsk(data.key, entities);
  const fact: CallerFact = { key: data.key, question: data.question, answer: data.answer, ...(data.subject !== undefined ? { subject: data.subject } : {}), ask };
  facts.set(id, fact);
  return fact;
}

const factObjects = new WeakMap<object, Map<string, CallerFact>>();

function factAsk(key: string, entities: Record<string, EntityDef>): CallerFact["ask"] {
  const data = { key };
  const parts = data.key.split("\u0000");
  const kind = parts[0];
  if (kind === "me") return (_store, other) => other;
  if (kind === "s") {
    const subject = parts.slice(1).join("\u0000");
    return (_store, other) => yesNo(subject === other);
  }
  if (kind === "f") {
    const field = parts.slice(1).join("\u0000");
    return (store, actorId) => JSON.stringify(callerActor(store, entities, actorId)?.[field] ?? null);
  }
  if (kind === "a" || kind === "d") {
    // [kind, actorPredicate, ...steps, id]
    const id = parts[parts.length - 1]!;
    const path = pathFromKey(parts.slice(1, -1));
    if (kind === "a") return (store, actorId) => yesNo(actorId !== "" && cachedAnchors(store, path, actorId).has(id));
    return (store, actorId) => yesNo(actorId !== "" && directHolds(store, path, actorId, id));
  }
  throw new Error(`Unknown caller fact "${data.key}".`);
}

/** The inverse of `pathKey`, from its parts: the actor predicate, then each step. */
function pathFromKey(parts: string[]): CompiledPath {
  const [actorPredicate, ...steps] = parts;
  const path: CompiledPath = {
    kind: "path",
    actorPredicate: actorPredicate!,
    // A path with no steps left (the rest after a first hop, `owner.actor`
    // from the owner) is written as the actor predicate and an empty part.
    steps: steps.filter((step) => step !== "").map((step) => {
      const colon = step.indexOf(":");
      return { kind: step.slice(0, colon) as "ref" | "many", predicate: step.slice(colon + 1) };
    }),
  };
  pathKeys.set(path, parts.join("\u0000"));
  return path;
}

/** Who the caller is. Asked by a rule written as a callback, or by a query that reads `actor`. */
export function noteMe(facts: CallerFacts, actorId: Id): void {
  facts.add({ key: "me", question: "who I am", answer: actorId, ask: (_store, other) => other });
}

/** The actor model's own rule: is this actor row mine? */
function noteSelf(facts: CallerFacts, subject: Id, actorId: Id): void {
  const key = `s\u0000${subject}`;
  if (facts.has(key)) return;
  facts.add({ key, question: `${subject} is me`, answer: yesNo(subject === actorId), subject, ask: (_store, other) => yesNo(subject === other) });
}

/**
 * No rules means the model is public. A rule function that omits `read` denies.
 * With `facts`, every question the rules ask about the caller is recorded.
 */
export function accessAllows(store: Readable, entity: EntityDef, actorId: Id, subject: Id, facts?: CallerFacts): boolean {
  const decision = decide(store, entity, actorId, subject, undefined, facts);
  if (!decision) return true;
  return decision.read === true;
}

export type WriteVerb = "create" | "update" | "delete";

/**
 * May this caller make this write to one row? Each verb is judged against the
 * state(s) the row exists in:
 *
 *   create  the row as it lands (`after`): there is no row before it.
 *           `create`, or `update` when omitted.
 *   update  the row as it is (`before`). The roles come from the current row,
 *           so a write cannot grant itself the role it needs — making yourself
 *           an issue's owner is judged on the issue you do not own. The owner
 *           can still hand it away: the row they edit is theirs.
 *   delete  the row as it is (`before`). `delete`, or `update` when omitted.
 *
 * A field with its own write list uses that list instead of the verb, on the
 * same state(s). No rules means open.
 */
export function rowWriteAllowed(
  before: Readable,
  after: Readable,
  entity: EntityDef,
  actorId: Id,
  subject: Id,
  verb: WriteVerb,
  fields: readonly string[],
): boolean {
  if (!modelRules(entity)) return true;
  if (verb === "delete") {
    const decision = decide(before, entity, actorId, subject);
    return decision ? (decision.delete ?? decision.update ?? false) : true;
  }
  const judge = (store: Readable): boolean => {
    const decision = decide(store, entity, actorId, subject, after);
    if (!decision) return true;
    const fallback = (verb === "create" ? (decision.create ?? decision.update) : decision.update) ?? false;
    for (const field of fields) {
      const bit = decision.fields?.[field]?.write;
      if (!(bit ?? fallback)) return false;
    }
    return true;
  };
  return judge(verb === "create" ? after : before);
}

/**
 * Check a whole write against the roles: group the delta per subject, take the
 * verb from whether the row existed (a stated delete wins), and judge each row
 * with `rowWriteAllowed`. All or nothing. Returns the reason, or null.
 *
 * A predicate no model declares is refused: nothing grants it.
 */
export function checkRoleWrite(
  before: Readable,
  entities: Record<string, EntityDef>,
  actorId: Id,
  delta: Delta,
  deleted: ReadonlySet<Id> = new Set(),
): string | null {
  const after = withDelta(before, delta);
  const rows = new Map<string, { subject: Id; entity: EntityDef; name: string; fields: Set<string> }>();
  for (const [subject, predicate] of [...delta.removed, ...delta.added]) {
    const slash = predicate.indexOf("/");
    const name = slash === -1 ? "" : predicate.slice(0, slash);
    const entity = entities[name];
    if (!entity) return `No model declares "${predicate}" — refusing to write it.`;
    const key = `${subject}\u0000${name}`;
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { subject, entity, name, fields: new Set() }));
    row.fields.add(predicate.slice(slash + 1));
  }
  for (const { subject, entity, name, fields } of rows.values()) {
    const verb: WriteVerb = deleted.has(subject)
      ? "delete"
      : before.match([subject, undefined, undefined]).length > 0
        ? "update"
        : "create";
    if (!rowWriteAllowed(before, after, entity, actorId, subject, verb, [...fields])) {
      return `Not allowed to ${verb} ${name} ${subject}.`;
    }
  }
  return null;
}

/**
 * The read filter the roles imply, for one caller over one store: a triple
 * passes when its row is readable and, for a field with its own read list,
 * that field is too. A predicate no model declares never passes.
 */
export function roleReadFilter(
  store: Readable,
  entities: Record<string, EntityDef>,
  actorId: Id,
): (triple: Triple) => boolean {
  return ([subject, predicate]) => {
    const slash = predicate.indexOf("/");
    if (slash === -1) return false;
    const entity = entities[predicate.slice(0, slash)];
    if (!entity) return false;
    if (!accessAllows(store, entity, actorId, subject)) return false;
    return fieldReadable(store, entity, actorId, subject, predicate.slice(slash + 1));
  };
}

/**
 * Which rows' visibility may this delta have changed? A row's own triples can
 * (a `where` on a rule reads its fields). So can any triple along one of its
 * role paths: for `team.members.user.actor` on Issue, a changed `member/team`
 * moves the issues of the old and the new team. Each such triple is walked
 * back to the rows it can affect, in both states, since the delta may add or
 * remove the links themselves.
 *
 * A `where` that follows a ref (`{ owner: { name } }`) or a reverse relation
 * is walked the same way. A change to a caller's own `$actor` flags is not a
 * row's: the server resyncs that caller's stream instead.
 */
export function visibilityRoots(
  entities: Record<string, EntityDef>,
  delta: Delta,
  pre: Readable,
  post: Readable,
): Set<Id> {
  const roots = new Set<Id>();
  const triples = [...delta.added, ...delta.removed];
  for (const [subject, predicate] of triples) {
    const slash = predicate.indexOf("/");
    const entity = slash === -1 ? undefined : entities[predicate.slice(0, slash)];
    if (entity && modelRules(entity)) roots.add(subject);
  }
  for (const [name, entity] of Object.entries(entities)) {
    if (name === "$actor" || !modelRules(entity)) continue;
    for (const path of visibilityPaths(entity)) rootsAlong(path, triples, pre, post, roots);
  }
  return roots;
}

/** Steps from a root row to one predicate a rule depends on, at the end. */
type DependencyPath = { steps: readonly Step[]; end: string };

const dependencyPaths = new WeakMap<EntityDef, DependencyPath[]>();

/**
 * Every path a row's visibility depends on beyond its own triples: each role
 * path down to its `$actor` ref, and each `where` in a read list that follows
 * a ref or a reverse relation, down to the field it compares.
 */
function visibilityPaths(entity: EntityDef): DependencyPath[] {
  const cached = dependencyPaths.get(entity);
  if (cached) return cached;
  const paths: DependencyPath[] = [];
  for (const role of Object.values(modelRoles(entity) ?? {})) {
    const compiled = compileRole(entity, role);
    if (compiled.kind === "path") paths.push({ steps: compiled.steps, end: compiled.actorPredicate });
    else if (compiled.kind === "compare") paths.push({ steps: compiled.steps, end: compiled.end });
  }
  const list = ruleList(modelRules(entity)!);
  const reads = [list?.read, ...Object.values(list?.fields ?? {}).map((bits) => bits?.read)];
  for (const terms of reads) {
    for (const term of terms ?? []) {
      if (typeof term === "object" && term.where && typeof term.where !== "function") paths.push(...wherePaths(entity, term.where, []));
    }
  }
  dependencyPaths.set(entity, paths);
  return paths;
}

function wherePaths(entity: EntityDef, where: Readonly<Record<string, unknown>>, steps: Step[]): DependencyPath[] {
  const out: DependencyPath[] = [];
  for (const [field, expected] of Object.entries(where)) {
    const builder = entity[field];
    if (isMany(builder) && isPlainRecord(expected)) {
      const target = manyTarget(builder);
      out.push(...wherePaths(target, expected, [...steps, { kind: "many", predicate: predicateOf(target, builder.field) }]));
      continue;
    }
    if (!(builder instanceof FieldBuilder)) continue;
    if (isRefNest(builder, expected)) {
      const target = refTarget(builder);
      if (target) out.push(...wherePaths(target, expected as Record<string, unknown>, [...steps, { kind: "ref", predicate: predicateOf(entity, field) }]));
      continue;
    }
    // A field on the root row is the row's own triple, already a root.
    if (steps.length > 0) out.push({ steps, end: predicateOf(entity, field) });
  }
  return out;
}

/**
 * Walk each triple that lies on `path` back to the root rows it can affect,
 * in both states, since the delta may add or remove the links themselves.
 */
function rootsAlong(path: DependencyPath, triples: readonly Triple[], pre: Readable, post: Readable, roots: Set<Id>): void {
  const { steps, end } = path;
  for (const [subject, predicate, value] of triples) {
    // The rows at some level of the path that this triple belongs to.
    const starts: { level: number; ids: Id[] }[] = [];
    if (predicate === end) starts.push({ level: steps.length, ids: [subject] });
    steps.forEach((step, index) => {
      if (step.predicate !== predicate) return;
      if (step.kind === "ref") starts.push({ level: index, ids: [subject] });
      else {
        const parent = refId(value);
        if (parent) starts.push({ level: index, ids: [parent] });
      }
    });
    for (const start of starts) {
      let ids = new Set<Id>(start.ids);
      for (let index = start.level - 1; index >= 0 && ids.size > 0; index--) {
        const step = steps[index]!;
        const next = new Set<Id>();
        for (const id of ids) {
          for (const store of [pre, post]) {
            if (step.kind === "ref") {
              for (const [parent] of store.match([undefined, step.predicate, { _id: id }])) next.add(parent);
            } else {
              for (const parent of refIds(store, id, step.predicate)) next.add(parent);
            }
          }
        }
        ids = next;
      }
      for (const id of ids) roots.add(id);
    }
  }
}

/** A field the function names is absent unless its read bit is true. */
export function fieldReadable(
  store: Readable,
  entity: EntityDef,
  actorId: Id,
  subject: Id,
  field: string,
  facts?: CallerFacts,
): boolean {
  // No read rule on this field: the row's own visibility is the answer, and
  // that is checked elsewhere. Deciding the whole row just to find no entry
  // cost a decision per row per field read.
  const fn = modelRules(entity);
  if (!fn) return true;
  const list = ruleList(fn);
  if (list && list.fields?.[field]?.read === undefined) return true;
  const decision = decide(store, entity, actorId, subject, undefined, facts);
  if (!decision) return true;
  const bit = decision.fields?.[field]?.read;
  if (bit === undefined) return true;
  return bit;
}

/**
 * One answer for a whole equality find, when every row is allowed for the
 * same reason. A where on a rule is per row, so each row is asked.
 */
export function uniformAccess(
  store: Readable,
  entity: EntityDef,
  actorId: Id,
  equalities: readonly { predicate: string; encoded: string }[],
  facts?: CallerFacts,
): boolean | undefined {
  const fn = modelRules(entity);
  if (!fn) return true;
  const list = ruleList(fn);
  if (!list) return undefined;
  // An omitted read denies every row.
  if (!list.read) return false;
  const entities = entityModels(entity) ?? {};
  const actor = callerActor(store, entities, actorId);
  const roles = modelRoles(entity) ?? {};
  // A role that holds for every row this find can return, without looking at
  // any one of them:
  //  - a flag (`$actor.isAdmin`): the same for every row, and part of the
  //    caller's access class;
  //  - a membership role whose first hop is the equality being found, as in
  //    `where({ team })` under `team.members.user.actor`: every row has that
  //    team, so the answer is whether it is one of the caller's teams, which
  //    the access class already tracks.
  //  - a direct role whose first hop is the equality being found, as in
  //    `where({ owner: user_7 })` under `owner.actor`: every row has that
  //    owner, so the answer is whether user_7 is the caller, one question.
  //    Only where questions are recorded: its answer rides on a read
  //    (`user/actor`) that is the question's, not the run's.
  const holdsForAll = (name: string): boolean => {
    const path = roles[name];
    if (path === undefined) return false;
    const compiled = compileRole(entity, path);
    if (compiled.kind === "flag") {
      if (facts) noteField(facts, entities, actor, compiled.field);
      return actor?.[compiled.field] === true;
    }
    if (compiled.kind === "compare") {
      if (facts) noteField(facts, entities, actor, compiled.field);
      // `where({ orgId })` under ["$actor.orgId", "=", "orgId"]: every row found
      // has the caller's orgId, or none does. Other operators are asked per row.
      if (compiled.steps.length > 0 || compiled.op !== "=") return false;
      const value = actor?.[compiled.field];
      if (value === undefined || value === null) return false;
      const equality = equalities.find((entry) => entry.predicate === compiled.end);
      const expected = compiled.ref ? encodeValue({ _id: String(value) }) : encodeValue(value as Value);
      return equality !== undefined && equality.encoded === expected;
    }
    if (!actor?._id) return false;
    const manyAt = compiled.steps.findIndex((step) => step.kind === "many");
    const first = compiled.steps[0];
    if (manyAt === -1 && facts && first && first.kind === "ref") {
      const equality = equalities.find((entry) => entry.predicate === first.predicate);
      if (!equality || !equality.encoded.startsWith("r:")) return false;
      const target = equality.encoded.slice(2);
      const rest: CompiledPath = { ...compiled, steps: compiled.steps.slice(1) };
      const base = (store as Readable & { base?: Readable }).base ?? store;
      const held = holdsForward(base, rest, actor._id, target);
      noteDirect(facts, rest, `${entityName(entity)}.${name}`, target, held);
      return held;
    }
    if (manyAt !== 1 || !first || first.kind !== "ref") return false;
    const equality = equalities.find((entry) => entry.predicate === first.predicate);
    if (!equality || !equality.encoded.startsWith("r:")) return false;
    const anchor = equality.encoded.slice(2);
    const held = cachedAnchors(store, compiled, actor._id).has(anchor);
    if (facts) noteAnchor(facts, compiled, `${entityName(entity)}.${name}`, anchor, held);
    return held;
  };
  for (const term of list.read) {
    // A where reads the row, so a clause with one is asked per row.
    if (typeof term === "object" && term.where) continue;
    const names = typeof term === "string" ? [term] : (term.roles ?? []);
    if (names.length > 0 && names.every(holdsForAll)) return true;
  }
  return undefined;
}

/**
 * When the rule cannot be answered for every row of an equality find at once,
 * it can often be narrowed to one field. `where({ team })` under
 * `["owner", "teammate"]`, for a caller who is not on that team: "teammate"
 * is false for every row (one question, "is team_7 mine?"), and what is left,
 * `owner.actor`, holds for exactly the rows whose `owner` is one of the
 * caller's users. Asked row by row, a non-member's board of a 2,000-row team
 * evaluated the rule 2,000 times per re-run to fill a page of 50 it never
 * filled. Narrowed, it reads one field of each row.
 *
 * Returns the field's predicate and the ids it must point at, or undefined
 * when the rule does not narrow that way: a term with a `where` or an
 * `after`, a role that may hold for some rows and not others other than one
 * direct role one hop from the row, or two such fields. The caller's run
 * asks "who am I" (`noteMe`): its rows depend on the caller, so it is shared
 * with no one else.
 */
export function narrowAccess(
  store: Readable,
  entity: EntityDef,
  actorId: Id,
  equalities: readonly { predicate: string; encoded: string }[],
  facts?: CallerFacts,
): { predicate: string; targets: Set<string>; actorPredicate: string; actorId: Id } | undefined {
  const fn = modelRules(entity);
  if (!fn) return undefined;
  const list = ruleList(fn);
  if (!list?.read) return undefined;
  const entities = entityModels(entity) ?? {};
  const actor = callerActor(store, entities, actorId);
  if (!actor?._id) return undefined;
  const roles = modelRoles(entity) ?? {};
  // False for every row of this find, for certain; otherwise undefined.
  const falseForAll = (name: string): boolean => {
    const path = roles[name];
    if (path === undefined) return false;
    const compiled = compileRole(entity, path);
    if (compiled.kind === "flag") {
      if (facts) noteField(facts, entities, actor, compiled.field);
      return actor[compiled.field] !== true;
    }
    if (compiled.kind !== "path") return false;
    const manyAt = compiled.steps.findIndex((step) => step.kind === "many");
    const first = compiled.steps[0];
    if (manyAt !== 1 || !first || first.kind !== "ref") return false;
    const equality = equalities.find((entry) => entry.predicate === first.predicate);
    if (!equality || !equality.encoded.startsWith("r:")) return false;
    const anchor = equality.encoded.slice(2);
    const held = cachedAnchors(store, compiled, actor._id as Id).has(anchor);
    if (facts) noteAnchor(facts, compiled, `${entityName(entity)}.${name}`, anchor, held);
    return !held;
  };
  let narrowed: { predicate: string; actorPredicate: string } | undefined;
  for (const term of list.read) {
    if (typeof term === "object" && (term.where || term.after)) return undefined;
    const names = typeof term === "string" ? [term] : (term.roles ?? []);
    if (names.length === 0) return undefined;
    if (names.some(falseForAll)) continue;
    if (names.length !== 1) return undefined;
    const path = roles[names[0]!];
    if (path === undefined) return undefined;
    const compiled = compileRole(entity, path);
    if (compiled.kind !== "path" || compiled.steps.length !== 1 || compiled.steps[0]!.kind !== "ref") return undefined;
    const field = { predicate: compiled.steps[0]!.predicate, actorPredicate: compiled.actorPredicate };
    if (narrowed && (narrowed.predicate !== field.predicate || narrowed.actorPredicate !== field.actorPredicate)) return undefined;
    narrowed = field;
  }
  if (!narrowed) return undefined;
  if (facts) noteMe(facts, actorId);
  // The rows the field may point at: whoever's `actor` is the caller.
  const targets = new Set<string>();
  for (const [id] of store.match([undefined, narrowed.actorPredicate, { _id: actor._id as Id }])) targets.add(id);
  return { predicate: narrowed.predicate, targets, actorPredicate: narrowed.actorPredicate, actorId: actor._id as Id };
}

/**
 * The actor fields a rule can read: the `"$actor.<field>"` roles. `.rules()`
 * only takes role lists, so nothing else reaches the actor row. A field no role
 * names (an email, a display name) cannot change what a caller may see.
 */
export function flagFields(entities: Record<string, EntityDef>): ReadonlySet<string> {
  const cached = flagFieldCache.get(entities);
  if (cached) return cached;
  const fields = new Set<string>();
  for (const entity of Object.values(entities)) {
    for (const path of Object.values(modelRoles(entity) ?? {})) {
      // Flags, and the actor side of a comparison: both are values on the actor
      // row that decide what a caller may see.
      const actor = typeof path === "string" ? path : path[0];
      if (actor.startsWith("$actor.")) fields.add(actor.slice("$actor.".length));
    }
  }
  flagFieldCache.set(entities, fields);
  return fields;
}

const flagFieldCache = new WeakMap<object, ReadonlySet<string>>();

const actorFieldText = new WeakMap<object, string>();

function actorFields(actor: ActorSnap, only?: ReadonlySet<string>): string {
  if (!actor) return "actor:none";
  if (!only) {
    // An actor row is replaced, not edited, so its text can be kept with it.
    const known = actorFieldText.get(actor);
    if (known !== undefined) return known;
    const text = actorFields(actor, new Set(Object.keys(actor)));
    actorFieldText.set(actor, text);
    return text;
  }
  const fields = Object.keys(actor)
    .filter((key) => key !== "_id" && (!only || only.has(key)))
    .sort()
    .map((key) => `${key}=${JSON.stringify(actor[key])}`);
  return `actor:${fields.join(",")}`;
}

/**
 * Per store: decisions made against the generation it held. A short-lived
 * view (a query run, an ack) drops its cache with it; the long-lived
 * storage starts a fresh one when it moves on.
 */
const decisionCache = new WeakMap<object, { generation: number; decisions: Map<string, RuleDecision> }>();

/**
 * The rules' answer for one caller and one row. `after`, for a write, is the
 * state the write leaves: a clause's `after` part is judged there.
 */
/**
 * The roles whose answer is the caller's own: a direct path to $actor, like
 * `owner.actor`. The access key carries flags, compared actor fields and the
 * caller's memberships, never these.
 */
function perCallerRoles(entity: EntityDef): ReadonlySet<string> {
  const known = perCallerCache.get(entity);
  if (known) return known;
  const names = new Set<string>();
  for (const [name, path] of Object.entries(modelRoles(entity) ?? {})) {
    const compiled = compileRole(entity, path);
    if (compiled.kind === "path" && !compiled.steps.some((step) => step.kind === "many")) names.add(name);
  }
  perCallerCache.set(entity, names);
  return names;
}

const perCallerCache = new WeakMap<EntityDef, ReadonlySet<string>>();

function decide(
  store: Readable,
  entity: EntityDef,
  actorId: Id,
  subject: Id,
  after?: Readable,
  facts?: CallerFacts,
): RuleDecision | undefined {
  const fn = modelRules(entity);
  if (!fn) return undefined;
  const entities = entityModels(entity) ?? {};
  const actor = callerActor(store, entities, actorId);
  const now = generation(store);
  // A run that records its questions keeps its own decisions: one cached by
  // another run would skip the questions, and this run would not know it
  // asked them.
  const owner = facts ?? store;
  let cache = decisionCache.get(owner);
  if (!cache || cache.generation !== now) decisionCache.set(owner, (cache = { generation: now, decisions: new Map() }));
  const decisions = cache.decisions;
  const key = `${actorFields(actor)}\u0000${actorId}\u0000${subject}\u0000${entityName(entity)}${after ? `\u0000after:${viewId(after)}` : ""}`;
  const hit = decisions.get(key);
  if (hit) return hit;
  // Roles resolve when a rule first asks for one. A read check names the read
  // list's roles only, so a role only `update` uses is never walked — and its
  // triples never enter a query's read set, where a write to them would re-run
  // a query whose answer they cannot change.
  const roles = modelRoles(entity) ?? {};
  const role = lazyRecord(roles, () => Object.keys(roles), (name) => {
    const compiled = compileRole(entity, roles[name]!);
    if (compiled.kind === "flag") {
      if (facts) noteField(facts, entities, actor, compiled.field);
      return actor?.[compiled.field] === true;
    }
    if (compiled.kind === "compare") {
      if (facts) noteField(facts, entities, actor, compiled.field);
      return compareHolds(store, compiled, actor, subject);
    }
    if (!actor?._id) return false;
    return facts
      ? holdsNoted(store, compiled, actor._id, subject, facts, `${entityName(entity)}.${name}`)
      : holds(store, compiled, actor._id, subject);
  });
  const afterRole = after
    ? lazyRecord(roles, () => Object.keys(roles), (name) => {
        const compiled = compileRole(entity, roles[name]!);
        if (compiled.kind === "flag") return actor?.[compiled.field] === true;
        if (compiled.kind === "compare") return compareHolds(after, compiled, actor, subject);
        return actor?._id ? holds(after, compiled, actor._id, subject) : false;
      })
    : undefined;
  const list = ruleList(fn);
  // A callback reads the caller as it likes. The actor model's own rule asks
  // one thing: is this row the caller's own.
  if (!list && facts) {
    if (entityName(entity) === ACTOR_ENTITY) noteSelf(facts, subject, actorId);
    else noteMe(facts, actorId);
  }
  const decision = list
    ? decideList(store, entity, list, role, subject, after && afterRole ? { store: after, role: afterRole } : undefined)
    : fn({ actor, role, row: rowOf(store, entity, subject) }) ?? {};
  if (decisions.size > 50_000) decisions.clear();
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

function holds(store: Readable, path: CompiledPath, actorId: Id, subject: Id): boolean {
  const manyAt = path.steps.findIndex((step) => step.kind === "many");
  // No many-hop: one forward walk from this row to $actor. A many-hop is the
  // caller's own rows, found by walking the path backwards from $actor through
  // the indexes. The row holds the role when its walk down to that hop lands
  // in the set. The set is per caller, so every row of the query reuses it.
  if (manyAt === -1) return holdsForward(store, path, actorId, subject);
  const anchors = cachedAnchors(store, path, actorId);
  if (anchors.size === 0) return false;
  for (const id of forwardToMany(store, path, subject, manyAt)) {
    if (anchors.has(id)) return true;
  }
  return false;
}

/**
 * `holds`, recording what it asked about the caller. A direct role is one
 * question about this row. A membership role is one question per anchor the
 * row leads to, asked in order until one is the caller's: every row of a
 * team asks the same question, so a run over a team asks it once.
 */
function holdsNoted(store: Readable, path: CompiledPath, actorId: Id, subject: Id, facts: CallerFacts, label: string): boolean {
  const manyAt = path.steps.findIndex((step) => step.kind === "many");
  if (manyAt === -1) {
    // Not part of what the run read: whose the row is decides only who it is
    // shown to, and that is this question, asked again of the run's callers
    // when the row is written. In the read set it re-ran every caller's run
    // when an issue none of them could see changed owner.
    const base = (store as Readable & { base?: Readable }).base ?? store;
    const held = holdsForward(base, path, actorId, subject);
    noteDirect(facts, path, label, subject, held);
    return held;
  }
  const anchors = cachedAnchors(store, path, actorId);
  for (const id of forwardToMany(store, path, subject, manyAt)) {
    const held = anchors.has(id);
    noteAnchor(facts, path, label, id, held);
    if (held) return true;
  }
  return false;
}

/** By underlying store: each caller's anchors per role path, with the reads that found them, and the predicates those read. */
const anchorCache = new WeakMap<object, { generation: number; sets: Map<string, { ids: Set<string>; reads: Pattern[] }>; predicates: Set<string> }>();
const ownedCache = new WeakMap<object, { generation: number; sets: Map<string, { ids: Set<string>; reads: Pattern[] }>; predicates: Set<string> }>();

/**
 * Which contents a store holds right now. Storage has a log version; an
 * in-memory `Store` counts its changes. Anything cached over a store keys on
 * this, so a write — a membership removed, a role field changed — is never
 * answered from before it. A store with neither is a short-lived view.
 */
function generation(store: Readable): number {
  const known = store as unknown as { version?: number; revision?: number };
  return known.version ?? known.revision ?? 0;
}

function cachedAnchors(store: Readable, path: CompiledPath, actorId: Id): Set<string> {
  return cachedReverse(store, path, actorId, "a");
}

/**
 * The rows whose path (refs only, `owner.actor`) leads to the caller: the
 * issues owned by users whose actor is them. "Is issue_X's owner me?" is a
 * lookup in it. Asked one by one, a forward walk per row, finding a
 * reconnecting caller's urgent list asked hundreds (19% of the main thread
 * in the reconnect storm).
 */
function cachedOwned(store: Readable, path: CompiledPath, actorId: Id): Set<string> {
  return cachedReverse(store, path, actorId, "o");
}

function ownedIds(store: Readable, path: CompiledPath, actorId: Id): Set<string> {
  let ids = new Set<string>();
  for (const [subject] of store.match([undefined, path.actorPredicate, { _id: actorId }])) ids.add(subject);
  for (let index = path.steps.length - 1; index >= 0 && ids.size > 0; index--) {
    const step = path.steps[index]!;
    const next = new Set<string>();
    for (const id of ids) for (const [parent] of store.match([undefined, step.predicate, { _id: id }])) next.add(parent);
    ids = next;
  }
  return ids;
}

function cachedReverse(store: Readable, path: CompiledPath, actorId: Id, kind: "a" | "o"): Set<string> {
  // Kept per version of the underlying store, across runs and across writes
  // that do not touch what a membership walk reads: one write anywhere threw
  // every caller's team set away, and asking callers again after each write
  // walked their memberships again (8% of the main thread at 2000 people).
  // A hit through a recording view notes the reads it stands for, so the run
  // still wakes when a membership changes.
  const view = store as Readable & { base?: Readable; note?: (pattern: Pattern) => void };
  const base = view.base ?? store;
  const now = generation(base);
  // Each kind its own cache: an owner change (a reassignment) must not throw
  // every caller's team sets away, nor a membership change their rows.
  const caches = kind === "a" ? anchorCache : ownedCache;
  let cache = caches.get(base);
  if (!cache) caches.set(base, (cache = { generation: now, sets: new Map(), predicates: new Set() }));
  else if (cache.generation !== now) {
    const written = writtenBetween(base, cache.generation, now);
    if (!written || written.some(([, predicate]) => cache!.predicates.has(predicate))) {
      cache.sets.clear();
      cache.predicates.clear();
    }
    cache.generation = now;
  }
  const key = `${kind}\u0000${actorId}\u0000${pathKey(path)}`;
  const hit = cache.sets.get(key);
  if (hit) {
    if (view.note) for (const pattern of hit.reads) view.note(pattern);
    return hit.ids;
  }
  const reads: Pattern[] = [];
  const recorded: Readable & { base: Readable; note: (pattern: Pattern) => void } = Object.create(store, {
    base: { value: base },
    note: {
      value: (pattern: Pattern) => {
        reads.push(pattern);
        view.note?.(pattern);
      },
    },
    match: {
      value: (pattern: Pattern) => {
        reads.push(pattern);
        return store.match(pattern);
      },
    },
  });
  const ids = kind === "a" ? anchorIds(recorded, path, actorId) : ownedIds(recorded, path, actorId);
  if (cache.sets.size > 100_000) {
    cache.sets.clear();
    cache.predicates.clear();
  }
  cache.sets.set(key, { ids, reads });
  cache.predicates.add(path.actorPredicate);
  for (const step of path.steps) cache.predicates.add(step.predicate);
  return ids;
}

const pathKeys = new WeakMap<CompiledPath, string>();

function pathKey(path: CompiledPath): string {
  let key = pathKeys.get(path);
  if (key === undefined) {
    key = `${path.actorPredicate}\u0000${path.steps.map((step) => `${step.kind}:${step.predicate}`).join("\u0000")}`;
    pathKeys.set(path, key);
  }
  return key;
}

/** Steps before the first many-hop. No many-hop means the subject itself is the anchor. */
function forwardToMany(store: Readable, path: CompiledPath, subject: Id, manyAt: number): Set<string> {
  let ids = new Set<string>([subject]);
  for (let index = 0; index < manyAt; index++) {
    const step = path.steps[index];
    if (!step || step.kind !== "ref") return new Set();
    const next = new Set<string>();
    for (const id of ids) {
      for (const value of refIds(store, id, step.predicate)) next.add(value);
    }
    ids = next;
    if (ids.size === 0) return ids;
  }
  return ids;
}

/** Does this row's path (refs only) lead to the caller: from the caller's set when the path has no many-hop. */
function directHolds(store: Readable, path: CompiledPath, actorId: Id, subject: Id): boolean {
  if (path.steps.some((step) => step.kind !== "ref")) return holdsForward(store, path, actorId, subject);
  return cachedOwned(store, path, actorId).has(subject);
}

function holdsForward(store: Readable, path: CompiledPath, actorId: Id, subject: Id): boolean {
  let ids = new Set<string>([subject]);
  for (const step of path.steps) {
    const next = new Set<string>();
    if (step.kind === "ref") {
      for (const id of ids) {
        for (const value of refIds(store, id, step.predicate)) next.add(value);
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
    if (refIds(store, id, path.actorPredicate).includes(actorId)) return true;
  }
  return false;
}

/**
 * Walk the path backwards from $actor to the first many-hop.
 *
 * `team.members.user.actor` is: users whose `actor` is the caller, members whose
 * `user` is one of those, then each member's team. The issue holds the role
 * when its `team` is in that set. A longer path, or a second many-hop, is the
 * same walk: a ref is an index lookup of who points here, a many-hop reads the
 * ref stored on the child. Callers in several teams get every team.
 */
function anchorIds(store: Readable, path: CompiledPath, actorId: Id, deps?: Set<string>): Set<string> {
  const manyAt = path.steps.findIndex((step) => step.kind === "many");
  if (manyAt === -1) return new Set();
  deps?.add(keyAV(path.actorPredicate, encodeValue({ _id: actorId })));
  let ids = new Set<string>();
  for (const [subject] of store.match([undefined, path.actorPredicate, { _id: actorId }])) ids.add(subject);
  for (let index = path.steps.length - 1; index >= manyAt && ids.size > 0; index--) {
    const step = path.steps[index]!;
    const next = new Set<string>();
    if (step.kind === "ref") {
      for (const id of ids) {
        deps?.add(keyAV(step.predicate, encodeValue({ _id: id })));
        for (const [parent] of store.match([undefined, step.predicate, { _id: id }])) next.add(parent);
      }
    } else {
      for (const id of ids) {
        deps?.add(keyEA(id, step.predicate));
        for (const value of refIds(store, id, step.predicate)) next.add(value);
      }
    }
    ids = next;
  }
  return ids;
}

function compileRole(root: EntityDef, spec: RoleSpec): CompiledRole {
  let cache = compiledRoles.get(root);
  if (!cache) compiledRoles.set(root, (cache = new Map()));
  const key = typeof spec === "string" ? spec : JSON.stringify(spec);
  const hit = cache.get(key);
  if (hit) return hit;
  const compiled =
    typeof spec !== "string"
      ? compileCompare(root, spec)
      : spec.startsWith("$actor.")
        ? compileFlag(root, spec)
        : compilePath(root, spec);
  cache.set(key, compiled);
  return compiled;
}

/** `["$actor.orgId", "=", "project.orgId"]`: a plain actor field, then a path to a plain row field. */
function compileCompare(root: EntityDef, spec: readonly [string, CompareOp, string]): CompiledCompare {
  const [left, op, right] = spec;
  const field = left.slice("$actor.".length);
  const actor = entityModels(root)?.["$actor"];
  const builder = actor?.[field];
  if (!(builder instanceof FieldBuilder) || typesOf(builder).some((type) => type === "ref" || type === "object" || type === "collab")) {
    throw new Error(`Role ${JSON.stringify(spec)}: "${left}" is not a plain field on $actor.`);
  }
  const parts = right.split(".");
  let cursor: EntityDef = root;
  const steps: Step[] = [];
  for (const part of parts.slice(0, -1)) {
    const value = cursor[part];
    const target = value instanceof FieldBuilder && typesOf(value).includes("ref") ? refTarget(value) : undefined;
    if (!target) throw new Error(`Role ${JSON.stringify(spec)} cannot walk through "${part}" on ${safeName(cursor)}.`);
    steps.push({ kind: "ref", predicate: predicateOf(cursor, part) });
    cursor = target;
  }
  const last = parts[parts.length - 1]!;
  const end = cursor[last];
  if (!(end instanceof FieldBuilder) || typesOf(end).some((type) => type === "object" || type === "collab")) {
    throw new Error(`Role ${JSON.stringify(spec)}: "${last}" on ${safeName(cursor)} is not a plain field or a ref.`);
  }
  // A ref at the end compares by the id it points at, so only for equality.
  const ref = typesOf(end).includes("ref");
  if (ref && op !== "=" && op !== "!=") {
    throw new Error(`Role ${JSON.stringify(spec)}: "${last}" is a ref, which compares with "=" or "!=" only.`);
  }
  return { kind: "compare", field, op, steps, end: predicateOf(cursor, last), ref };
}

/** The caller's actor value equals the row's field, or one item of it when it is a list. */
function compareHolds(store: Readable, role: CompiledCompare, actor: ActorSnap, subject: Id): boolean {
  const value = actor?.[role.field];
  if (value === undefined || value === null) return false;
  let ids = [subject];
  for (const step of role.steps) {
    const next: Id[] = [];
    for (const id of ids) {
      for (const target of refIds(store, id, step.predicate)) next.push(target);
    }
    ids = next;
  }
  const equal = (held: Value) => (role.ref ? refId(held) === value : sameValue(held, value));
  let any = false;
  for (const id of ids) {
    for (const [, , held] of store.match([id, role.end, undefined])) {
      any = true;
      if (role.op === "=") {
        if (equal(held)) return true;
      } else if (role.op === "!=") {
        if (equal(held)) return false;
      } else if (ordered(value, role.op, held)) return true;
    }
  }
  // `!=` holds only when the row has a value and none of them is equal: a
  // missing field never grants.
  return role.op === "!=" && any;
}

/** `actor op row`, for two numbers or two strings. Anything else does not hold. */
function ordered(actor: unknown, op: CompareOp, held: Value): boolean {
  const same = (typeof actor === "number" && typeof held === "number") || (typeof actor === "string" && typeof held === "string");
  if (!same) return false;
  const a = actor as number | string;
  const b = held as number | string;
  return op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : op === "<=" ? a <= b : false;
}

function compileFlag(root: EntityDef, path: string): CompiledRole {
  const field = path.slice("$actor.".length);
  const actor = entityModels(root)?.["$actor"];
  const builder = actor?.[field];
  const types = builder instanceof FieldBuilder ? typesOf(builder) : [];
  if (!/^\$actor\.[A-Za-z_][A-Za-z0-9_]*$/.test(path) || types.length !== 1 || types[0] !== "boolean") {
    throw new Error(`Role "${path}" is not a boolean on $actor.`);
  }
  return { kind: "flag", field };
}

/** The path is taken literally. The last segment must be a ref to `$actor`. */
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
  if (safeName(cursor) !== "$actor") {
    throw new Error(`Role path "${path}" must end on a $actor ref.`);
  }
  const last = steps.pop();
  if (!last || last.kind !== "ref") throw new Error(`Role path "${path}" must end on a $actor ref.`);
  return { kind: "path", steps, actorPredicate: last.predicate };
}

/**
 * Every ref a field holds. A `.multiple()` ref stores one triple per item, so a
 * role path through it follows each one, as the reverse walk does.
 */
function refIds(store: Readable, subject: Id, predicate: string): string[] {
  // One write wakes many runs at the same version of the store, and their
  // rules walk the same refs (each issue's owner, each owner's actor): one
  // store read per hop per row per run was the server's largest cost. Kept
  // per version of the underlying store; a hit through a recording view is
  // recorded there as the read it stands for.
  const view = store as Readable & { base?: Readable; note?: (pattern: Pattern) => void };
  const base = view.base ?? store;
  const known = base as unknown as { version?: number; revision?: number };
  const now = known.version ?? known.revision;
  if (now === undefined) return readRefIds(store, subject, predicate);
  let cache = refCache.get(base);
  if (!cache) refCache.set(base, (cache = { generation: now, refs: new Map() }));
  else if (cache.generation !== now) {
    // Only what the store wrote since is stale, when its journal says what that was.
    const written = writtenBetween(base, cache.generation, now);
    if (!written || written.length > 10_000) cache.refs.clear();
    else for (const [writtenSubject, writtenPredicate] of written) cache.refs.delete(`${writtenSubject}\u0000${writtenPredicate}`);
    cache.generation = now;
  }
  const key = `${subject}\u0000${predicate}`;
  const hit = cache.refs.get(key);
  if (hit) {
    view.note?.([subject, predicate, undefined]);
    return hit;
  }
  const out = readRefIds(store, subject, predicate);
  if (cache.refs.size > 200_000) cache.refs.clear();
  cache.refs.set(key, out);
  return out;
}

const refCache = new WeakMap<object, { generation: number; refs: Map<string, string[]> }>();

function readRefIds(store: Readable, subject: Id, predicate: string): string[] {
  const out: string[] = [];
  for (const [, , value] of store.match([subject, predicate, undefined])) {
    const id = refId(value);
    if (id) out.push(id);
  }
  return out;
}

function point(store: Readable, subject: Id, predicate: string): Value | undefined {
  return store.match([subject, predicate, undefined])[0]?.[2];
}

export function refId(value: Value | undefined): string | undefined {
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
    const list = modelRules(entity) ? ruleList(modelRules(entity)!) : undefined;
    if (list) assertWhereFields(entity, list);
  }
}

/**
 * The terms of a list with the ones that name no per-caller role first. A
 * list is an "or", so the order does not change the answer, only what is
 * asked to reach it: when a teammate clause already allows the row, nobody
 * is asked whether they own it, and callers who own different rows can still
 * share the run.
 */
function sharedFirst(entity: EntityDef, terms: readonly RuleTermInput[]): readonly RuleTermInput[] {
  const known = orderedTerms.get(terms);
  if (known) return known;
  const per = perCallerRoles(entity);
  const asks = (term: RuleTermInput) => (typeof term === "string" ? [term] : (term.roles ?? [])).some((name) => per.has(name));
  const ordered = per.size === 0 ? terms : [...terms.filter((term) => !asks(term)), ...terms.filter(asks)];
  orderedTerms.set(terms, ordered);
  return ordered;
}

const orderedTerms = new WeakMap<readonly RuleTermInput[], readonly RuleTermInput[]>();

/** A clause's roles, per-caller ones last: the clause is an "and". */
function sharedRolesFirst(entity: EntityDef, names: readonly string[]): readonly string[] {
  if (names.length < 2) return names;
  const per = perCallerRoles(entity);
  return per.size === 0 ? names : [...names.filter((name) => !per.has(name)), ...names.filter((name) => per.has(name))];
}

/** Any entry allows. A string is that one role. A clause requires its where, then every named role. */
type AfterState = { store: Readable; role: Readonly<Record<string, boolean>> };

function decideList(
  store: Readable,
  entity: EntityDef,
  list: RuleListInput,
  role: Readonly<Record<string, boolean>>,
  subject: Id,
  after?: AfterState,
): RuleDecision {
  // One context for every verb and field: their getters decide from it.
  // Each verb is decided when it is read, once: a read check never decides
  // `update`, so it never resolves the roles only `update` names.
  const shape = listShape(list);
  const context: DecideContext = { store, entity, subject, role, after };
  const decision = new shape.verbs(context) as unknown as RuleDecision;
  if (shape.fields.length > 0) {
    const fields: NonNullable<RuleDecision["fields"]> = {};
    for (const [field, Bits] of shape.fields) fields[field] = new Bits(context) as never;
    Object.defineProperty(decision, "fields", { value: fields, enumerable: true });
  }
  return decision;
}

type DecideContext = {
  store: Readable;
  entity: EntityDef;
  subject: Id;
  role: Readonly<Record<string, boolean>>;
  after: AfterState | undefined;
};
type DecisionClass = new (context: DecideContext) => object;

/**
 * A rule list's decision classes, built once per list: one for its verbs,
 * one per field rule. Each decision was a handful of closures, key lists and
 * maps per row, made again for every row of every re-run.
 */
const listShapes = new WeakMap<RuleListInput, { verbs: DecisionClass; fields: [string, DecisionClass][] }>();

function listShape(list: RuleListInput): { verbs: DecisionClass; fields: [string, DecisionClass][] } {
  let shape = listShapes.get(list);
  if (shape) return shape;
  shape = {
    verbs: decisionClass({ read: list.read, create: list.create, update: list.update, delete: list.delete }),
    fields: Object.entries(list.fields ?? {}).map(([field, bits]) => [field, decisionClass({ read: bits?.read, write: bits?.write })]),
  };
  listShapes.set(list, shape);
  return shape;
}

const UNSET: unique symbol = Symbol("unset");

/** A class whose getters are the verbs with terms, each decided on first read and kept. */
function decisionClass(bits: Record<string, readonly RuleTermInput[] | undefined>): DecisionClass {
  const verbs = Object.keys(bits).filter((verb) => bits[verb] !== undefined);
  class Decision {
    readonly values: unknown[];
    constructor(readonly context: DecideContext) {
      this.values = verbs.map(() => UNSET);
    }
  }
  verbs.forEach((verb, index) => {
    const terms = bits[verb]!;
    Object.defineProperty(Decision.prototype, verb, {
      enumerable: true,
      get(this: Decision) {
        let value = this.values[index];
        if (value === UNSET) {
          const { store, entity, subject, role, after } = this.context;
          value = sharedFirst(entity, terms).some((term) => termAllows(store, entity, subject, term, role, after));
          this.values[index] = value;
        }
        return value;
      },
    });
  });
  return Decision;
}

/**
 * An object whose keys are known up front and whose values are computed on
 * first read, then kept. A key outside the list reads as undefined. One class
 * per key list carries the getters, kept by `owner` (an object that stands
 * for the list, like a model's roles) so the list is not rebuilt per call.
 */
function lazyRecord<T>(owner: object, keys: () => readonly string[], compute: (key: string) => T): Record<string, T> {
  let Lazy = lazyClasses.get(owner) as (new (compute: (key: string) => unknown) => Record<string, T>) | undefined;
  if (!Lazy) {
    const names = keys();
    class Record_ {
      readonly values: unknown[];
      constructor(readonly compute: (key: string) => unknown) {
        this.values = names.map(() => UNSET);
      }
    }
    names.forEach((key, index) => {
      Object.defineProperty(Record_.prototype, key, {
        enumerable: true,
        get(this: Record_) {
          let value = this.values[index];
          if (value === UNSET) {
            value = this.compute(key);
            this.values[index] = value;
          }
          return value;
        },
      });
    });
    Lazy = Record_ as unknown as new (compute: (key: string) => unknown) => Record<string, T>;
    lazyClasses.set(owner, Lazy as never);
  }
  return new Lazy(compute);
}

const lazyClasses = new WeakMap<object, new (compute: (key: string) => unknown) => object>();

function termAllows(
  store: Readable,
  entity: EntityDef,
  subject: Id,
  term: RuleTermInput,
  role: Readonly<Record<string, boolean>>,
  after?: AfterState,
): boolean {
  if (typeof term === "string") return role[term] === true;
  const names = term.roles ?? [];
  // The row's own fields first, then the roles, shared ones first: a clause
  // the row does not match never asks about the caller.
  if (term.where && !rowWhere(store, entity, subject, term.where)) return false;
  if (!sharedRolesFirst(entity, names).every((name) => role[name] === true)) return false;
  if (term.after) {
    // Judged on the row as the write leaves it. With no such row (a read
    // check), the clause cannot hold: fail closed.
    if (!after) return false;
    const later = term.after.roles ?? [];
    if (!later.every((name) => after.role[name] === true)) return false;
    if (term.after.where && !rowWhere(after.store, entity, subject, term.after.where)) return false;
  }
  return names.length > 0 || term.where !== undefined || term.after !== undefined;
}

const viewIds = new WeakMap<object, number>();
let nextViewId = 1;

/** A stable number for a store view, for cache keys that pair two of them. */
function viewId(view: object): number {
  let id = viewIds.get(view);
  if (id === undefined) viewIds.set(view, (id = nextViewId++));
  return id;
}

/** Does this row match a where? The same operators as a query and a rule: equality, `Query.not`, lists, ranges, a nested ref or relation. */
export function rowMatches(store: Readable, entity: EntityDef, subject: Id, where: Readonly<Record<string, unknown>>): boolean {
  return rowWhere(store, entity, subject, where);
}

function rowWhere(
  store: Readable,
  entity: EntityDef,
  subject: Id,
  where: Readonly<Record<string, unknown>> | RuleWhereFnInput,
): boolean {
  if (typeof where === "function") {
    // Given the row this where is judged on, read through the store so a
    // query's read set records the fields it looked at. A throw does not hold.
    try {
      return where(rowOf(store, entity, subject)) === true;
    } catch {
      return false;
    }
  }
  for (const [field, expected] of Object.entries(where)) {
    if (!fieldHolds(store, entity, subject, field, expected)) return false;
  }
  return true;
}

function fieldHolds(store: Readable, entity: EntityDef, subject: Id, field: string, expected: unknown): boolean {
  const builder = entity[field];
  if (isMany(builder)) {
    if (!isPlainRecord(expected)) return false;
    const target = manyTarget(builder);
    const predicate = predicateOf(target, builder.field);
    return store
      .match([undefined, predicate, { _id: subject }])
      .some(([child]) => rowWhere(store, target, child, expected));
  }
  if (!(builder instanceof FieldBuilder)) return false;
  if (isRefNest(builder, expected)) {
    const id = refId(point(store, subject, predicateOf(entity, field)));
    const target = refTarget(builder);
    if (!id || !target) return false;
    return rowWhere(store, target, id, expected);
  }
  const values = store.match([subject, predicateOf(entity, field), undefined]).map((triple) => triple[2]);
  if (builder.field.multiple) return values.some((value) => valueHolds(value, expected));
  return valueHolds(values[0], expected);
}

function valueHolds(actual: Value | undefined, expected: unknown): boolean {
  if (isNotCmp(expected)) return !listed(actual, expected.not);
  if (Array.isArray(expected)) return expected.some((item) => valueHolds(actual, item));
  if (isBound(expected)) return boundHolds(actual, expected);
  return sameValue(actual, expected);
}

function listed(actual: Value | undefined, expected: string | number | boolean | readonly (string | number | boolean)[]): boolean {
  if (Array.isArray(expected)) return expected.some((item) => sameValue(actual, item));
  return sameValue(actual, expected);
}

function sameValue(actual: Value | undefined, expected: unknown): boolean {
  const identity = identityOf(expected);
  if (identity !== undefined) {
    const actualId = typeof actual === "string" ? actual : refId(actual);
    return actualId === identity;
  }
  if (typeof expected === "string" && actual !== undefined && isRef(actual)) return actual._id === expected;
  return actual === expected;
}

function boundHolds(actual: Value | undefined, bound: { gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown }): boolean {
  if (typeof actual !== "number" && typeof actual !== "string") return false;
  if (bound.gt !== undefined && !(actual > (bound.gt as number | string))) return false;
  if (bound.gte !== undefined && !(actual >= (bound.gte as number | string))) return false;
  if (bound.lt !== undefined && !(actual < (bound.lt as number | string))) return false;
  if (bound.lte !== undefined && !(actual <= (bound.lte as number | string))) return false;
  return true;
}

function identityOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (!("_id" in value)) return undefined;
  const id = (value as { _id?: unknown })._id;
  return typeof id === "string" ? id : undefined;
}

function isRefNest(
  builder: { field: { type: string | readonly string[] } },
  expected: unknown,
): expected is Record<string, unknown> {
  return builder.field.type === "ref" && isPlainRecord(expected) && identityOf(expected) === undefined && !isNotCmp(expected) && !isBound(expected);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isNotCmp(value) && !isBound(value);
}

function isBound(value: unknown): value is { gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key === "gt" || key === "gte" || key === "lt" || key === "lte");
}

function assertWhereFields(entity: EntityDef, list: RuleListInput): void {
  const groups: (readonly RuleTermInput[] | undefined)[] = [list.read, list.create, list.update, list.delete];
  for (const bits of Object.values(list.fields ?? {})) {
    groups.push(bits?.read, bits?.write);
  }
  for (const terms of groups) {
    for (const term of terms ?? []) {
      if (typeof term === "object") {
        for (const where of [term.where, term.after?.where]) {
          if (where && typeof where !== "function") assertWhereShape(entity, where);
        }
      }
    }
  }
}

function assertWhereShape(entity: EntityDef, where: Readonly<Record<string, unknown>>): void {
  for (const [field, expected] of Object.entries(where)) {
    const builder = entity[field];
    if (isMany(builder)) {
      if (!isPlainRecord(expected)) throw new Error(`rules() where on "${field}" is a where of the related rows.`);
      assertWhereShape(manyTarget(builder), expected);
      continue;
    }
    if (!(builder instanceof FieldBuilder)) {
      throw new Error(`rules() where names "${field}", which is not a field of ${safeName(entity)}.`);
    }
    if (isRefNest(builder, expected)) {
      const target = refTarget(builder);
      if (!target) throw new Error(`rules() where on "${field}" follows a ref with no target.`);
      assertWhereShape(target, expected);
    }
  }
}

export type { RuleFn };
