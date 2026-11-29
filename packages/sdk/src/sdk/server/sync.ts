/**
 * SPEC §7.8 — sync schema.
 *
 * The database stays facts + one append-only log. What a user receives is a
 * schema, written the same way as `Schema.from` / `Schema.build` and read the
 * same way as `Query.from().where()`:
 *
 *   Issue = Schema.from({ ... }).access((r) => [
 *     r.me("owner").when("status", "draft"),
 *     r.via("team", Member, "user").whenNot("status", "draft"),
 *   ]);
 *
 *   const teamIssues = Sync.from(Issue)
 *     .include(Comment, "issue")
 *     .snapshotBy("team");
 *
 *   const myDrafts = Sync.from(Issue)
 *     .where("status", "draft")
 *     .snapshotBy("owner");
 *
 *   const sync = Sync.build({ teamIssues, myDrafts });
 *
 * The chain only says what is synced and how it is partitioned.
 * `.snapshotBy("team")` is one cached snapshot per team id. Which of those
 * ids a user receives is derived from the model's access rule: `via("team",
 * Member, "user")` means the teams where a Member's user is the actor.
 * `me("owner")` means the key is the actor's id. The field is also the
 * route: a write is placed by reading it.
 *
 * Constraints:
 *
 * 1. `by` fields are read off the row. A ref's key is its id; a string,
 *    number, or boolean is itself. The chain does not query, and it does not
 *    close over a user.
 * 2. Key values are strings, numbers, or booleans, in the order `by` lists
 *    them. The instance key is the snapshot's name plus the canonical JSON of
 *    those values. Two users given the same values share one cache entry.
 * 3. One root entity per snapshot. `.include(Comment, "issue")` adds
 *    followers whose single ref points at that root. A follower is placed by
 *    looking up the root, one index read.
 * 4. `.where("status", "draft")` is a literal filter, not part of the key.
 *    Failing it, or changing a `by` field, moves the entity: removal on the
 *    old instance, addition on the new one. Followers move with the root.
 * 5. Access lives on the model (`Schema.from(...).access((r) => ...)`), not
 *    on this chain. A `snapshotBy` field must be an `r.me` or `r.via`
 *    so the key values are one index lookup. That rule's `.when()` is part
 *    of the route. A new or removed link streams the snapshot or drops it.
 * 6. A client write is allowed when the subject already sits in an instance
 *    the user syncs, and every instance the write newly places it in is one
 *    they sync. `commit()` is the server and skips that check.
 * 7. Register entities with `Schema.build` before `Sync.build`, so each
 *    entity has the name stamped on it. Snapshot names are the keys of
 *    `Sync.build({ … })`, stated once — the same rule as `Schema.build`.
 */

import { materializeEntity, type RuntimeSelection, type ValueOfField } from "../shared/query.ts";
import {
  entityName,
  modelAccess,
  predicateOf,
  subjectEntityName,
  FieldBuilder,
  type AccessRule,
  type AccessWhen,
  type EntityDef,
  type FieldKey,
  type FieldType,
  type PartitionKey,
  type RefTo,
  type Schema,
  type SyncContract,
} from "../shared/schema.ts";
import { Store, withDelta } from "../shared/store.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import {
  compactionFloor,
  encodeSnapshot,
  SNAPSHOTS_KEPT,
} from "../shared/snapshot.ts";
import { isEmptyDelta, type Delta, type Id, type LogEntry, type Readable, type Ref, type Triple, type Value } from "../shared/types.ts";
import { encodeValue, isRef, tripleKey } from "../shared/value.ts";
import { createFilterFactory, type Policy } from "./policy.ts";
import {
  RetentionPass,
  subjectsPointingAt,
  type Retention,
  type RetentionRule,
} from "./retention.ts";
import type { PieceCursors, StreamMessage } from "../shared/protocol.ts";

export type Param = string | number | boolean;

/** One materialized entity. Field names are the schema's, refs are `{ id }`. */
export type SyncRow = { id: Id; [field: string]: unknown };

export type PieceRef = {
  readonly name: string;
  readonly params: readonly Param[];
  readonly key: string;
};

type FollowerSpec = { entity: string; ref: string };

/**
 * Derived from the model's access clauses. `all` is an unpartitioned
 * snapshot. `self` is a `me` clause (key = actor id). `link` is a `via` clause.
 */
type AccessSpec =
  | { kind: "all"; when: readonly AccessWhen[] }
  | { kind: "self"; when: readonly AccessWhen[] }
  | {
      kind: "link";
      entity: EntityDef;
      keyField: string;
      userField: string;
      userIsRef: boolean;
      when: readonly AccessWhen[];
    };

type PieceState = {
  name: string;
  entity: EntityDef;
  root: string;
  route: (row: SyncRow) => readonly (readonly Param[])[];
  include: readonly { entity: EntityDef; ref: string }[];
  followers: FollowerSpec[];
  access: AccessSpec;
};

type WhereClause = { field: string; value: Value };

type SnapshotState = {
  name: string;
  entity: EntityDef;
  wheres: readonly WhereClause[];
  includes: readonly { entity: EntityDef; ref: string }[];
  /** Field names that partition the snapshot, in key order. */
  by: readonly string[];
};

const SNAPSHOT = Symbol("snapshot");

type SnapshotFn<
  E extends EntityDef = EntityDef,
  I extends readonly EntityDef[] = readonly EntityDef[],
> = ((...params: Param[]) => PieceRef) & {
  [SNAPSHOT]?: SnapshotState;
  readonly __entity?: E;
  readonly __include?: I;
};

type SnapshotModels<F> = F extends SnapshotFn<infer E, infer I> ? E | I[number] : never;

/**
 * One snapshot in progress. Immutable, like `QueryBuilder`: each call returns
 * a new builder. `.snapshot()` / `.snapshotBy()` ends the chain and names
 * the cached unit. Who may hold a key comes from the model's access rule.
 */
export class SyncBuilder<E extends EntityDef, I extends readonly EntityDef[] = []> {
  constructor(
    readonly entity: E,
    private readonly wheres: readonly WhereClause[] = [],
    private readonly includes: readonly { entity: EntityDef; ref: string }[] = [],
  ) {}

  /**
   * Keep rows whose field equals this value. A literal, not a partition: it
   * does not appear in the snapshot key. `.where("status", "draft")` means a
   * non-draft is simply not in this snapshot.
   */
  where<K extends FieldKey<E>>(field: K, value: ValueOfField<E[K]>): SyncBuilder<E, I> {
    return new SyncBuilder(this.entity, [...this.wheres, { field, value: value as Value }], this.includes);
  }

  /**
   * Followers that travel with the root. `ref` is a single ref on `entity`
   * pointing at this snapshot's root — `include(Comment, "issue")`. Routing a
   * follower is a lookup of that root.
   */
  include<F extends EntityDef>(entity: F, ref: RefTo<F, E>): SyncBuilder<E, [...I, F]> {
    return new SyncBuilder<E, [...I, F]>(this.entity, this.wheres, [...this.includes, { entity, ref }]);
  }

  /**
   * One shared snapshot of every matching row, received by every connection.
   * No partition.
   */
  snapshot(): SnapshotFn<E, I> {
    return createSnapshot<E, I>({
      entity: this.entity,
      wheres: this.wheres,
      includes: this.includes,
      by: [],
    });
  }

  /**
   * One shared snapshot per value of `field`. A ref partitions by id, so
   * `.snapshotBy("team")` is one cache entry per team. The field is a single
   * ref or scalar. Which values a user gets is derived from the model's
   * `.access()` rule on this field. That rule's `.when()` filters which rows
   * are in the snapshot.
   */
  snapshotBy<K extends PartitionKey<E>>(field: K): SnapshotFn<E, I> {
    return createSnapshot<E, I>({
      entity: this.entity,
      wheres: this.wheres,
      includes: this.includes,
      by: [field],
    });
  }
}

function createSnapshot<E extends EntityDef, I extends readonly EntityDef[]>(
  spec: Omit<SnapshotState, "name">,
): SnapshotFn<E, I> {
  const state: SnapshotState = { ...spec, name: "" };
  const call = (...params: Param[]): PieceRef => {
    if (!state.name) {
      throw new Error(
        "This snapshot is not in a Sync.build({ … }) map yet — its name is that key.",
      );
    }
    if (params.length !== state.by.length) {
      const key = state.by.length === 0 ? "nothing" : state.by.join(", ");
      throw new Error(
        `Snapshot "${state.name}" is keyed by ${key} and takes ${state.by.length} argument(s).`,
      );
    }
    checkParams(state.name, params);
    return { name: state.name, params, key: instanceKey(state.name, params) };
  };
  const fn = call as SnapshotFn<E, I>;
  fn[SNAPSHOT] = state;
  return fn;
}

/**
 * The assembled sync schema. Methods return a new schema, the way
 * `FieldBuilder` does. Pass it to `new TripleServer({ sync })`.
 */
export class SyncSchema<M extends EntityDef = EntityDef> implements SyncContract<M> {
  /** Type-level brand. The client store reads this to infer entity types. */
  declare readonly __syncModels?: M;

  constructor(
    readonly pieces: readonly PieceState[],
    readonly retention: Retention | undefined,
    /** Write a snapshot blob every this many commits of an instance. Default 50. */
    readonly snapshotEvery: number,
    /**
     * When a join would replay at least this many entries, fold a blob at the
     * head first. `0` disables it. Default 100.
     */
    readonly snapshotTail: number,
    /**
     * Forget instance-log entries older than the last N, but never past the
     * newest snapshot. Undefined keeps every entry the snapshots do not cover.
     */
    readonly retainLog: number | undefined,
  ) {}

  /** Send-time retention. Not a snapshot key — the clock is not a partition. */
  retain(rules: { [entity: string]: RetentionRule | undefined }): SyncSchema<M> {
    const map = new Map<string, RetentionRule>();
    for (const [name, rule] of Object.entries(rules)) if (rule) map.set(name, rule);
    return this.#with({ retention: { rules: map } });
  }

  /** Write a snapshot blob every this many commits of one instance. */
  every(commits: number): SyncSchema<M> {
    return this.#with({ snapshotEvery: commits });
  }

  /**
   * When a join would replay at least this many entries, fold a blob at the
   * head first. `0` disables that trigger.
   */
  tail(entries: number): SyncSchema<M> {
    return this.#with({ snapshotTail: entries });
  }

  #with(patch: Partial<Pick<SyncSchema, "retention" | "snapshotEvery" | "snapshotTail" | "retainLog">>): SyncSchema<M> {
    return new SyncSchema<M>(
      this.pieces,
      patch.retention === undefined ? this.retention : patch.retention,
      patch.snapshotEvery ?? this.snapshotEvery,
      patch.snapshotTail ?? this.snapshotTail,
      patch.retainLog === undefined ? this.retainLog : patch.retainLog,
    );
  }
}

/**
 * `Sync.from` starts one snapshot, the way `Query.from` starts one query.
 * `Sync.build` names them and assembles the schema, the way `Schema.build`
 * names entities. The key of the map is the snapshot's name, stated once.
 */
export const Sync = {
  from<E extends EntityDef>(entity: E): SyncBuilder<E, []> {
    return new SyncBuilder(entity);
  },

  // The parameter is any function the chain returned. The snapshot state
  // rides on the function; the call signature stays specific to its key.
  // The type parameter is the entities those snapshots deliver, which is
  // what a client's store read is checked against.
  build<S extends Record<string, SnapshotFn<EntityDef, readonly EntityDef[]>>>(
    snapshots: S,
  ): SyncSchema<SnapshotModels<S[keyof S]>> {
    const pieces: PieceState[] = [];
    for (const [name, fn] of Object.entries(snapshots)) {
      const state = (fn as unknown as SnapshotFn)[SNAPSHOT];
      if (!state) {
        throw new Error(`"${name}" is not a snapshot. End the chain with .snapshot() or .snapshotBy(...).`);
      }
      if (state.name && state.name !== name) {
        throw new Error(`Snapshot "${state.name}" cannot also be registered as "${name}".`);
      }
      state.name = name;
      const multiple = state.by.filter((field) => {
        const builder = state.entity[field];
        if (!(builder instanceof FieldBuilder)) {
          throw new Error(`Snapshot "${name}" keys by "${field}", which is not a field of this entity.`);
        }
        const types = (Array.isArray(builder.field.type) ? builder.field.type : [builder.field.type]) as FieldType[];
        for (const type of types) {
          if (type !== "string" && type !== "number" && type !== "boolean" && type !== "ref") {
            throw new Error(
              `Snapshot "${name}" keys by "${field}". A partition has to be a string, number, boolean, or ref.`,
            );
          }
        }
        return builder.field.multiple;
      });
      if (multiple.length > 0 && state.by.length > 1) {
        throw new Error(
          `Snapshot "${name}" keys by ${state.by.join(", ")}. ` +
            `${multiple.join(", ")} holds many values, so it has to be the only partition.`,
        );
      }
      const grant = deriveGrant(name, state.entity, state.by);
      pieces.push({
        name,
        entity: state.entity,
        root: entityName(state.entity),
        route: compileRoute(state, multiple.length === 1, grant.when),
        include: state.includes,
        followers: [],
        access: grant,
      });
    }
    return new SyncSchema<SnapshotModels<S[keyof S]>>(pieces, undefined, 50, 100, undefined);
  },
};

/**
 * Which keys of this snapshot a user may hold, read off the model's access
 * clauses. One field only: a `me` clause is the actor id, a `via` clause is
 * one POS lookup. Several `snapshotBy` fields cannot be inverted cheaply.
 */
function deriveGrant(name: string, entity: EntityDef, by: readonly string[]): AccessSpec {
  if (by.length === 0) return { kind: "all", when: [] };
  if (by.length > 1) {
    throw new Error(
      `Snapshot "${name}" keys by ${by.join(", ")}. ` +
        `A snapshot key is derived from one access clause, so snapshotBy one field.`,
    );
  }
  const field = by[0]!;
  const root = entityName(entity);
  const clauses = modelAccess(entity);
  if (!clauses || clauses.length === 0) {
    throw new Error(
      `Snapshot "${name}" keys by "${field}", but ${root} has no access rule. ` +
        `Chain .access(Rule.me("${field}")) or .access(Rule.via("${field}", Link, "user")) on ${root}.`,
    );
  }
  const matches = clauses.filter((clause) => clause.field === field);
  if (matches.length === 0) {
    throw new Error(
      `snapshotBy("${field}") on ${root} cannot be derived from its access rule ` +
        `(${describeClauses(clauses)}). The rule must say "${field}" equals the actor, ` +
        `or "${field}" reaches a link whose field equals the actor.`,
    );
  }
  if (matches.length > 1) {
    throw new Error(`snapshotBy("${field}") matches more than one access clause on ${root}.`);
  }
  const clause = matches[0]!;
  if (clause.kind === "me") return { kind: "self", when: clause.when };
  return {
    kind: "link",
    entity: clause.link!,
    keyField: clause.keyField!,
    userField: clause.userField!,
    userIsRef: clause.userIsRef === true,
    when: clause.when,
  };
}

function describeClauses(clauses: readonly AccessRule[]): string {
  return clauses
    .map((clause) => (clause.kind === "me" ? `me("${clause.field}")` : `via("${clause.field}")`))
    .join(", ");
}

/**
 * The route is the `by` fields, read off the row. Literals in `.where()` have
 * to hold or the row is in no instance. A changed key is a different tuple,
 * which the engine treats as a move.
 */
function compileRoute(
  state: SnapshotState,
  expandList: boolean,
  when: readonly AccessWhen[],
): (row: SyncRow) => Param[][] {
  return (row) => {
    for (const where of state.wheres) {
      if (!holds(row[where.field], where.value)) return [];
    }
    if (!matchesWhen(row, when)) return [];
    if (state.by.length === 0) return [[]];
    if (expandList) {
      const raw = row[state.by[0]!];
      const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
      const tuples: Param[][] = [];
      for (const value of values) {
        const key = keyOf(value);
        if (key !== undefined) tuples.push([key]);
      }
      return tuples;
    }
    const params: Param[] = [];
    for (const field of state.by) {
      const key = keyOf(row[field]);
      if (key === undefined) return [];
      params.push(key);
    }
    return [params];
  };
}

function matchesWhen(row: SyncRow, when: readonly AccessWhen[]): boolean {
  for (const cond of when) {
    if ("not" in cond) {
      const banned = Array.isArray(cond.not) ? cond.not : [cond.not];
      if (banned.some((value) => holds(row[cond.field], value))) return false;
    } else {
      const allowed = Array.isArray(cond.equals) ? cond.equals : [cond.equals];
      if (!allowed.some((value) => holds(row[cond.field], value))) return false;
    }
  }
  return true;
}

function holds(actual: unknown, expected: Value): boolean {
  if (Array.isArray(actual)) return actual.some((value) => holds(value, expected));
  if (isRef(expected)) return isRefValue(actual) && actual.id === expected.id;
  return actual === expected;
}

function keyOf(value: unknown): Param | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (isRefValue(value)) return value.id;
  return undefined;
}

export function instanceKey(name: string, params: readonly Param[]): string {
  return `${name}:${JSON.stringify(params)}`;
}

function checkParams(name: string, params: readonly Param[]): void {
  for (const param of params) {
    if (typeof param !== "string" && typeof param !== "number" && typeof param !== "boolean") {
      throw new Error(
        `Piece "${name}" params must be string, number, or boolean so the instance key can be shared.`,
      );
    }
  }
}

export type PieceInfo = {
  version: number;
  floor: number;
  commits: number;
  builds: number;
  snapshots: { version: number }[];
  /** Newest blob, canonical JSON. Null before the first snapshot. */
  blob: string | null;
  /** Global versions still replayable above the floor. */
  tail: number[];
  triples: number;
};

type InstanceLog = {
  key: string;
  name: string;
  params: Param[];
  /** Global version of the last commit that touched this instance. */
  version: number;
  floor: number;
  commits: number;
  builds: number;
  entries: { version: number; delta: Delta; actor: Id; at: number }[];
  snapshots: { version: number; body: string }[];
  triples: Map<string, Triple>;
};

type Deps = { subjects: Set<Id>; pos: Set<string> };

export type SyncPlan = {
  delta: Delta;
  post: Readable;
  /** Instance key → raw triple diff (what the cache stores, stale facts included). */
  raw: Map<string, Delta>;
  /** Instance key → what the stream stores (retention already applied). */
  wire: Map<string, Delta>;
  meta: Map<string, { name: string; params: Param[] }>;
  beforeKeys: Map<Id, string[]>;
  afterKeys: Map<Id, string[]>;
  considered: Id[];
  /** Retention answers to record if the commit lands. */
  retained: Map<Id, boolean>;
};

export type SyncSubscriber = {
  actor: Id;
  send: (message: StreamMessage) => void;
  /** Instance key → cursor this stream has installed. */
  pieces: Map<string, number>;
};

/**
 * Derived index over one storage adapter. Not durable on its own: `hydrate`
 * replays the log, and a log that has been compacted below its start rebuilds
 * from current facts at the head (clients snapshot).
 */
export class SyncEngine {
  readonly #specs: readonly PieceState[];
  readonly #selection = new Map<string, RuntimeSelection>();
  readonly #instances = new Map<string, InstanceLog>();
  /** subject → instance keys it currently occupies. */
  readonly #location = new Map<Id, Set<string>>();
  /** piece name → root subject → follower subjects. */
  readonly #followers = new Map<string, Map<Id, Set<Id>>>();
  readonly #deps = new Map<Id, Deps>();
  readonly #retained = new Map<Id, boolean>();
  readonly #clockTypes = new Set<string>();
  /** Entity names a one-shot query must check against snapshot grants. */
  readonly #guarded = new Set<string>();
  #retentionClassified = false;
  #now: number;

  constructor(
    readonly storage: StorageAdapter,
    readonly schema: Schema,
    readonly syncSchema: SyncSchema,
    readonly policy: Policy | undefined,
  ) {
    this.#now = Date.now();
    this.#specs = syncSchema.pieces;
    for (const spec of this.#specs) {
      this.#guarded.add(spec.root);
      for (const clause of modelAccess(spec.entity) ?? []) {
        if (clause.link) this.#guarded.add(entityName(clause.link));
      }
    }
    for (const spec of this.#specs) {
      spec.followers = spec.include.map((item) => {
        const follower = entityName(item.entity);
        const predicate = predicateOf(item.entity, item.ref);
        const field = schema[predicate];
        if (!field) {
          throw new Error(
            `Piece "${spec.name}" includes ${follower}.${item.ref}, which is not in this schema.`,
          );
        }
        const types = Array.isArray(field.type) ? field.type : [field.type];
        if (!types.includes("ref") || field.multiple) {
          throw new Error(
            `Piece "${spec.name}" includes ${follower}.${item.ref}. ` +
              `That field must be a single ref so a follower is routed by one lookup of its root.`,
          );
        }
        return { entity: follower, ref: item.ref };
      });
      for (const follower of spec.followers) this.#guarded.add(follower.entity);
    }
    this.#hydrate();
  }

  get now(): number {
    return this.#now;
  }

  /** Replay the log into the instance cache, or fold current facts if it cannot. */
  #hydrate(): void {
    const entries = this.storage.entriesSince(0);
    if (entries === null) {
      this.#placeAll(this.storage);
      const head = this.storage.version;
      for (const inst of this.#instances.values()) {
        inst.version = head;
        inst.floor = 0;
        this.#snapshot(inst);
      }
      return;
    }
    const scratch = new Store();
    for (const entry of entries) {
      const plan = this.#plan(scratch, entry.delta);
      scratch.apply(entry.delta);
      this.#commit(entry, plan, scratch);
    }
  }

  #placeAll(store: Readable): void {
    const seen = new Set<Id>();
    for (const triple of store.match([undefined, undefined, undefined])) {
      if (seen.has(triple[0])) continue;
      seen.add(triple[0]);
      const keys = this.#keys(store, triple[0]);
      const triples = store.match([triple[0], undefined, undefined]);
      for (const key of keys) {
        const inst = this.#ensure(this.#parse(key).name, this.#parse(key).params);
        for (const fact of triples) inst.triples.set(tripleKey(fact), fact);
      }
      if (keys.length > 0) this.#location.set(triple[0], new Set(keys));
      this.#relink(triple[0], store);
    }
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  #parse(key: string): { name: string; params: Param[] } {
    const cut = key.indexOf(":");
    const name = key.slice(0, cut);
    const params = JSON.parse(key.slice(cut + 1)) as Param[];
    return { name, params };
  }

  #ensure(name: string, params: readonly Param[]): InstanceLog {
    const key = instanceKey(name, params);
    let inst = this.#instances.get(key);
    if (inst) return inst;
    inst = {
      key,
      name,
      params: [...params],
      version: 0,
      floor: 0,
      commits: 0,
      builds: 0,
      entries: [],
      snapshots: [],
      triples: new Map(),
    };
    this.#instances.set(key, inst);
    return inst;
  }

  #selectionFor(entity: string): RuntimeSelection {
    let selection = this.#selection.get(entity);
    if (selection) return selection;
    selection = {};
    const prefix = `${entity}/`;
    for (const predicate of Object.keys(this.schema)) {
      if (predicate.startsWith(prefix)) selection[predicate] = true;
    }
    this.#selection.set(entity, selection);
    return selection;
  }

  #row(store: Readable, subject: Id): SyncRow | undefined {
    if (store.match([subject, undefined, undefined]).length === 0) return undefined;
    return materializeEntity(
      store,
      this.schema,
      subject,
      this.#selectionFor(subjectEntityName(subject)),
    ) as SyncRow;
  }

  #route(spec: PieceState, row: SyncRow): Param[][] {
    const tuples = spec.route(row);
    if (!Array.isArray(tuples)) {
      throw new Error(
        `Piece "${spec.name}" route must return an array of param tuples. ` +
          `It returned ${typeof tuples}. Route reads the entity's own fields and nothing else.`,
      );
    }
    const out: Param[][] = [];
    for (const tuple of tuples) {
      if (!Array.isArray(tuple)) {
        throw new Error(
          `Piece "${spec.name}" route must return param tuples, like [[issue.team.id]].`,
        );
      }
      checkParams(spec.name, tuple as Param[]);
      out.push([...(tuple as Param[])]);
    }
    return out;
  }

  /** Instance keys for one subject, from its own fields or its root's. */
  #keys(store: Readable, subject: Id): string[] {
    const row = this.#row(store, subject);
    if (!row) return [];
    const name = subjectEntityName(subject);
    const keys: string[] = [];
    for (const spec of this.#specs) {
      if (spec.root === name) {
        for (const params of this.#route(spec, row)) keys.push(instanceKey(spec.name, params));
      }
      for (const follower of spec.followers) {
        if (follower.entity !== name) continue;
        const ref = row[follower.ref];
        if (!isRefValue(ref)) continue;
        const root = this.#row(store, ref.id);
        if (!root || subjectEntityName(ref.id) !== spec.root) continue;
        for (const params of this.#route(spec, root)) keys.push(instanceKey(spec.name, params));
      }
    }
    return [...new Set(keys)];
  }

  #relink(subject: Id, store: Readable): void {
    for (const byRoot of this.#followers.values()) {
      for (const set of byRoot.values()) set.delete(subject);
    }
    const row = this.#row(store, subject);
    if (!row) return;
    const name = subjectEntityName(subject);
    for (const spec of this.#specs) {
      for (const follower of spec.followers) {
        if (follower.entity !== name) continue;
        const ref = row[follower.ref];
        if (!isRefValue(ref)) continue;
        let byRoot = this.#followers.get(spec.name);
        if (!byRoot) this.#followers.set(spec.name, (byRoot = new Map()));
        let set = byRoot.get(ref.id);
        if (!set) byRoot.set(ref.id, (set = new Set()));
        set.add(subject);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Planning a commit
  // -------------------------------------------------------------------------

  plan(delta: Delta): SyncPlan {
    return this.#plan(this.storage, delta);
  }

  #plan(pre: Readable, delta: Delta): SyncPlan {
    const post = withDelta(pre, delta);
    const beforeKeys = new Map<Id, string[]>();
    const afterKeys = new Map<Id, string[]>();
    const considered: Id[] = [];

    const consider = (subject: Id): void => {
      if (beforeKeys.has(subject)) return;
      considered.push(subject);
      beforeKeys.set(subject, this.#keys(pre, subject));
      afterKeys.set(subject, this.#keys(post, subject));
    };

    const seeds = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) seeds.add(subject);
    for (const subject of seeds) consider(subject);

    // A root that moved takes its followers with it, even when this delta
    // never mentioned them. The follower index is that lookup.
    for (const subject of [...considered]) {
      const before = beforeKeys.get(subject)!;
      const after = afterKeys.get(subject)!;
      if (sameStrings(before, after)) continue;
      const name = subjectEntityName(subject);
      for (const spec of this.#specs) {
        if (spec.root !== name) continue;
        const followers = this.#followers.get(spec.name)?.get(subject);
        if (!followers) continue;
        for (const follower of followers) consider(follower);
      }
    }

    const raw = new Map<string, { added: Map<string, Triple>; removed: Map<string, Triple> }>();
    const meta = new Map<string, { name: string; params: Param[] }>();
    const slot = (key: string) => {
      let found = raw.get(key);
      if (!found) {
        raw.set(key, (found = { added: new Map(), removed: new Map() }));
        meta.set(key, this.#parse(key));
      }
      return found;
    };

    for (const subject of considered) {
      const before = beforeKeys.get(subject)!;
      const after = afterKeys.get(subject)!;
      const preTriples = pre.match([subject, undefined, undefined]);
      const postTriples = post.match([subject, undefined, undefined]);
      const lost = before.filter((key) => !after.includes(key));
      const gained = after.filter((key) => !before.includes(key));
      const stayed = before.filter((key) => after.includes(key));
      for (const key of lost) {
        const target = slot(key);
        for (const triple of preTriples) target.removed.set(tripleKey(triple), triple);
      }
      for (const key of gained) {
        const target = slot(key);
        for (const triple of postTriples) target.added.set(tripleKey(triple), triple);
      }
      if (stayed.length > 0) {
        const preMap = new Map(preTriples.map((triple) => [tripleKey(triple), triple] as const));
        const postMap = new Map(postTriples.map((triple) => [tripleKey(triple), triple] as const));
        for (const key of stayed) {
          const target = slot(key);
          for (const [keyTriple, triple] of preMap) {
            if (!postMap.has(keyTriple)) target.removed.set(keyTriple, triple);
          }
          for (const [keyTriple, triple] of postMap) {
            if (!preMap.has(keyTriple)) target.added.set(keyTriple, triple);
          }
        }
      }
    }

    // The cache applies `raw` (stale facts stay stored). The stream stores
    // `wire`: a copy of that diff, with retention flips rewritten as a full
    // remove or a full add. Copy first so the rewrite cannot eat the cache.
    const wireMaps = new Map<string, { added: Map<string, Triple>; removed: Map<string, Triple> }>();
    for (const [key, diff] of raw) {
      wireMaps.set(key, { added: new Map(diff.added), removed: new Map(diff.removed) });
    }
    const wireSlot = (key: string) => {
      let found = wireMaps.get(key);
      if (!found) {
        wireMaps.set(key, (found = { added: new Map(), removed: new Map() }));
        if (!meta.has(key)) meta.set(key, this.#parse(key));
      }
      return found;
    };

    const retained = new Map<Id, boolean>();
    this.#retentionEdits(pre, post, delta, beforeKeys, afterKeys, considered, retained, wireMaps, wireSlot);

    const wire = new Map<string, Delta>();
    const rawDelta = new Map<string, Delta>();
    for (const [key, diff] of raw) {
      rawDelta.set(key, { added: [...diff.added.values()], removed: [...diff.removed.values()] });
    }
    for (const [key, diff] of wireMaps) {
      wire.set(key, { added: [...diff.added.values()], removed: [...diff.removed.values()] });
    }

    return { delta, post, raw: rawDelta, wire, meta, beforeKeys, afterKeys, considered, retained };
  }

  /**
   * Subjects whose retention flipped (or that stayed stale) contribute a
   * full remove or a full add, not the field diff. Dependents are found from
   * the ref index — closing an issue removes the comment that follows it.
   * `wireMaps` is rewritten in place; the raw cache diff is left alone.
   */
  #retentionEdits(
    pre: Readable,
    post: Readable,
    delta: Delta,
    beforeKeys: Map<Id, string[]>,
    afterKeys: Map<Id, string[]>,
    considered: Id[],
    retained: Map<Id, boolean>,
    wireMaps: Map<string, { added: Map<string, Triple>; removed: Map<string, Triple> }>,
    slot: (key: string) => { added: Map<string, Triple>; removed: Map<string, Triple> },
  ): void {
    if (!this.syncSchema.retention) return;
    const beforePass = new RetentionPass(pre, this.schema, this.syncSchema.retention, this.#now, this.#clockTypes);
    const afterPass = new RetentionPass(post, this.schema, this.syncSchema.retention, this.#now, this.#clockTypes);
    const ruled = new Set(this.syncSchema.retention.rules.keys());
    const queue: Id[] = [];
    for (const [subject] of [...delta.added, ...delta.removed]) queue.push(subject);
    const seen = new Set<Id>();
    while (queue.length > 0) {
      const subject = queue.pop()!;
      if (seen.has(subject)) continue;
      seen.add(subject);
      if (ruled.has(subjectEntityName(subject)) || deltaTouches(delta, subject)) {
        for (const dep of subjectsPointingAt(pre, this.schema, ruled, subject)) queue.push(dep);
        for (const dep of subjectsPointingAt(post, this.schema, ruled, subject)) queue.push(dep);
      }
    }

    for (const subject of seen) {
      if (!ruled.has(subjectEntityName(subject))) continue;
      const previously = this.#retained.get(subject);
      const was = previously ?? beforePass.isRetained(subject);
      const now = afterPass.isRetained(subject);
      retained.set(subject, now);
      if (!beforeKeys.has(subject)) {
        considered.push(subject);
        beforeKeys.set(subject, this.#keys(pre, subject));
        afterKeys.set(subject, this.#keys(post, subject));
      }
      const hideFieldDiff = was === now ? !now : true;
      if (hideFieldDiff) {
        for (const diff of wireMaps.values()) {
          for (const [keyTriple, triple] of [...diff.added]) {
            if (triple[0] === subject) diff.added.delete(keyTriple);
          }
          for (const [keyTriple, triple] of [...diff.removed]) {
            if (triple[0] === subject) diff.removed.delete(keyTriple);
          }
        }
      }
      if (was === now) continue;
      const before = beforeKeys.get(subject)!;
      const after = afterKeys.get(subject)!;
      if (was && !now) {
        for (const key of before) {
          const target = slot(key);
          for (const triple of pre.match([subject, undefined, undefined])) {
            target.removed.set(tripleKey(triple), triple);
          }
        }
      } else {
        for (const key of before) {
          const target = slot(key);
          for (const triple of pre.match([subject, undefined, undefined])) {
            target.removed.set(tripleKey(triple), triple);
          }
        }
        for (const key of after) {
          const target = slot(key);
          for (const triple of post.match([subject, undefined, undefined])) {
            target.removed.delete(tripleKey(triple));
            target.added.set(tripleKey(triple), triple);
          }
        }
      }
    }
  }

  /**
   * Reject a client write the user's current instances do not cover.
   * Called before the delta is applied, against the keys access grants now.
   */
  authorize(actor: Id, plan: SyncPlan): string | null {
    const allowed = new Set(this.evaluate(actor).pieces.map((piece) => piece.key));
    for (const subject of subjectsOf(plan.delta)) {
      const before = plan.beforeKeys.get(subject) ?? [];
      const after = plan.afterKeys.get(subject) ?? [];
      const preTriples = this.storage.match([subject, undefined, undefined]);
      const postTriples = plan.post.match([subject, undefined, undefined]);
      if (before.length === 0 && after.length === 0 && (preTriples.length > 0 || postTriples.length > 0)) {
        return `${subject} is not part of any piece you sync.`;
      }
      if (before.length > 0 && !before.some((key) => allowed.has(key))) {
        return `${subject} is not in a piece you sync.`;
      }
      const gained = after.filter((key) => !before.includes(key));
      if (gained.some((key) => !allowed.has(key))) {
        return `${subject} would move into a piece you do not sync.`;
      }
      if (after.length > 0 && gained.length === 0 && !after.some((key) => allowed.has(key))) {
        return `${subject} is not in a piece you sync.`;
      }
      const clauses = this.#rootClauses(subject);
      if (clauses) {
        const live = postTriples.length > 0 ? plan.post : this.storage;
        if (!this.#clauseAllows(clauses, subject, actor, live)) {
          return `${subject} is outside its model's access rule.`;
        }
      }
    }
    return null;
  }

  #rootClauses(subject: Id): readonly AccessRule[] | undefined {
    const name = subjectEntityName(subject);
    const spec = this.#specs.find((piece) => piece.root === name);
    return spec ? modelAccess(spec.entity) : undefined;
  }

  // -------------------------------------------------------------------------
  // Which keys this actor receives
  // -------------------------------------------------------------------------

  evaluate(actor: Id, store: Readable = this.storage): { pieces: PieceRef[]; deps: Deps } {
    const deps: Deps = { subjects: new Set([actor]), pos: new Set() };
    const pieces: PieceRef[] = [];
    const seen = new Set<string>();
    for (const spec of this.#specs) {
      for (const piece of this.#granted(spec, actor, store, deps)) {
        if (seen.has(piece.key)) continue;
        seen.add(piece.key);
        pieces.push(piece);
      }
    }
    this.#deps.set(actor, deps);
    return { pieces, deps };
  }

  /**
   * Keys of one snapshot this actor may hold. `all` is the single unkeyed
   * instance. `self` is their id. `link` is one POS lookup on the user field,
   * then the key field of each hit — recorded as dependencies so a join or
   * leave updates the open stream.
   */
  #granted(spec: PieceState, actor: Id, store: Readable, deps: Deps): PieceRef[] {
    if (spec.access.kind === "all") {
      return [{ name: spec.name, params: [], key: instanceKey(spec.name, []) }];
    }
    if (spec.access.kind === "self") {
      return [{ name: spec.name, params: [actor], key: instanceKey(spec.name, [actor]) }];
    }
    const { entity, keyField, userField, userIsRef } = spec.access;
    const predicate = predicateOf(entity, userField);
    const userValue: Value = userIsRef ? { id: actor } : actor;
    deps.pos.add(posKey(predicate, userValue));
    const out: PieceRef[] = [];
    const seen = new Set<Id>();
    for (const [subject] of store.match([undefined, predicate, userValue])) {
      if (seen.has(subject)) continue;
      seen.add(subject);
      if (subjectEntityName(subject) !== entityName(entity)) continue;
      deps.subjects.add(subject);
      const row = this.#row(store, subject);
      const key = row ? keyOf(row[keyField]) : undefined;
      if (key === undefined) continue;
      out.push({ name: spec.name, params: [key], key: instanceKey(spec.name, [key]) });
    }
    return out;
  }

  #affected(delta: Delta): Set<Id> {
    const subjects = new Set<Id>();
    const pos = new Set<string>();
    for (const triple of [...delta.added, ...delta.removed]) {
      subjects.add(triple[0]);
      pos.add(posKey(triple[1], triple[2]));
    }
    const actors = new Set<Id>();
    for (const [actor, deps] of this.#deps) {
      let hit = false;
      for (const subject of subjects) {
        if (deps.subjects.has(subject)) {
          hit = true;
          break;
        }
      }
      if (!hit) {
        for (const key of pos) {
          if (deps.pos.has(key)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) actors.add(actor);
    }
    return actors;
  }

  catalog(actor: Id): { id: string; version: number }[] {
    return this.evaluate(actor).pieces.map((piece) => ({
      id: piece.key,
      version: this.#instances.get(piece.key)?.version ?? 0,
    }));
  }

  // -------------------------------------------------------------------------
  // Commit + fan-out
  // -------------------------------------------------------------------------

  /**
   * Policy-filtered wire deltas, computed against the pre-state (for removes)
   * and the post overlay (for adds). Call before `storage.apply`.
   */
  filterWire(plan: SyncPlan, actors: readonly Id[]): Map<Id, Map<string, Delta>> {
    const preFilter = this.policy ? createFilterFactory(this.storage, this.policy) : undefined;
    const postFilter = this.policy ? createFilterFactory(plan.post, this.policy) : undefined;
    const out = new Map<Id, Map<string, Delta>>();
    for (const actor of actors) {
      const pre = preFilter?.(actor);
      const post = postFilter?.(actor);
      const byKey = new Map<string, Delta>();
      for (const [key, delta] of plan.wire) {
        byKey.set(key, {
          removed: pre ? delta.removed.filter(pre) : delta.removed.slice(),
          added: post ? delta.added.filter(post) : delta.added.slice(),
        });
      }
      out.set(actor, byKey);
    }
    return out;
  }

  /** The author's ack: their filtered wire, plus any pinned stale edit. */
  ackDelta(actor: Id, plan: SyncPlan, filtered: Map<string, Delta> | undefined, pinned: readonly Id[] | undefined): Delta {
    const allowed = new Set(this.evaluate(actor).pieces.map((piece) => piece.key));
    const added = new Map<string, Triple>();
    const removed = new Map<string, Triple>();
    if (filtered) {
      for (const [key, delta] of filtered) {
        if (!allowed.has(key)) continue;
        for (const triple of delta.removed) removed.set(tripleKey(triple), triple);
        for (const triple of delta.added) {
          removed.delete(tripleKey(triple));
          added.set(tripleKey(triple), triple);
        }
      }
    }
    if (pinned && pinned.length > 0 && this.syncSchema.retention) {
      const pass = new RetentionPass(plan.post, this.schema, this.syncSchema.retention, this.#now, this.#clockTypes);
      const canRead = this.policy ? createFilterFactory(plan.post, this.policy)(actor) : undefined;
      const canReadPre = this.policy ? createFilterFactory(this.storage, this.policy)(actor) : undefined;
      const touched = subjectsOf(plan.delta);
      for (const subject of pinned) {
        if (!touched.has(subject) || pass.isRetained(subject)) continue;
        const keys = plan.afterKeys.get(subject) ?? plan.beforeKeys.get(subject) ?? [];
        if (!keys.some((key) => allowed.has(key))) continue;
        for (const triple of this.storage.match([subject, undefined, undefined])) {
          if (canReadPre && !canReadPre(triple)) continue;
          removed.set(tripleKey(triple), triple);
        }
        for (const triple of plan.post.match([subject, undefined, undefined])) {
          if (canRead && !canRead(triple)) continue;
          removed.delete(tripleKey(triple));
          added.set(tripleKey(triple), triple);
        }
      }
    }
    return { added: [...added.values()], removed: [...removed.values()] };
  }

  /** Fold a landed commit into the instance caches. `post` is the store after apply. */
  commit(entry: LogEntry, plan: SyncPlan): void {
    this.#commit(entry, plan, this.storage);
  }

  #commit(entry: LogEntry, plan: SyncPlan, post: Readable): void {
    for (const [subject, answer] of plan.retained) this.#retained.set(subject, answer);
    const keys = new Set<string>([...plan.raw.keys(), ...plan.wire.keys()]);
    for (const key of keys) {
      const rawDelta = plan.raw.get(key) ?? { added: [], removed: [] };
      const wire = plan.wire.get(key) ?? rawDelta;
      if (isEmptyDelta(rawDelta) && isEmptyDelta(wire)) continue;
      const meta = plan.meta.get(key) ?? this.#parse(key);
      const inst = this.#ensure(meta.name, meta.params);
      for (const triple of rawDelta.removed) inst.triples.delete(tripleKey(triple));
      for (const triple of rawDelta.added) inst.triples.set(tripleKey(triple), triple);
      inst.version = entry.version;
      inst.commits += 1;
      inst.entries.push({ version: entry.version, delta: wire, actor: entry.actor, at: entry.at });
      if (this.syncSchema.snapshotEvery > 0 && inst.commits % this.syncSchema.snapshotEvery === 0) {
        this.#snapshot(inst);
      }
      this.#retain(inst);
    }
    for (const subject of plan.considered) {
      const after = plan.afterKeys.get(subject) ?? [];
      if (after.length === 0) this.#location.delete(subject);
      else this.#location.set(subject, new Set(after));
      this.#relink(subject, post);
    }
  }

  /**
   * Push the commit to current subscribers, then hand out snapshots for
   * instances access newly grants and drop the ones it no longer does.
   * `filtered` was computed before apply.
   */
  fanout(
    entry: LogEntry,
    plan: SyncPlan,
    subscribers: readonly SyncSubscriber[],
    filtered: Map<Id, Map<string, Delta>>,
  ): void {
    const affected = this.#affected(plan.delta);
    for (const subscriber of subscribers) {
      const had = new Set(subscriber.pieces.keys());
      let next = had;
      if (affected.has(subscriber.actor)) {
        next = new Set(this.evaluate(subscriber.actor).pieces.map((piece) => piece.key));
      }
      // Deltas go only to instances the subscriber already held and still
      // holds. A newly gained instance is a snapshot of the post-state, which
      // already includes this commit — sending the delta too would apply it twice.
      const byKey = filtered.get(subscriber.actor);
      if (byKey) {
        for (const [key, delta] of byKey) {
          if (!had.has(key) || !next.has(key)) continue;
          subscriber.send({
            kind: "delta",
            piece: key,
            version: entry.version,
            ...(isEmptyDelta(delta) ? {} : { actor: entry.actor }),
            delta,
          });
          subscriber.pieces.set(key, entry.version);
        }
      }
      if (next === had) continue;
      for (const key of had) {
        if (next.has(key)) continue;
        subscriber.send({ kind: "piece-gone", piece: key });
        subscriber.pieces.delete(key);
      }
      for (const key of next) {
        if (had.has(key)) continue;
        this.deliver(subscriber, key, null);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Subscribe, snapshot, compact
  // -------------------------------------------------------------------------

  catchUp(subscriber: SyncSubscriber, cursors: PieceCursors): void {
    const wanted = this.evaluate(subscriber.actor).pieces;
    const keys = new Set(wanted.map((piece) => piece.key));
    for (const key of Object.keys(cursors)) {
      if (!keys.has(key)) subscriber.send({ kind: "piece-gone", piece: key });
    }
    for (const piece of wanted) {
      const has = Object.prototype.hasOwnProperty.call(cursors, piece.key);
      const cursor = has ? cursors[piece.key]! : null;
      this.deliver(subscriber, piece.key, cursor);
    }
    subscriber.send({ kind: "synced" });
  }

  /** Snapshot + tail, or tail only, for one instance. Updates `subscriber.pieces`. */
  deliver(subscriber: SyncSubscriber, key: string, cursor: number | null): void {
    const parsed = this.#parse(key);
    const inst = this.#ensure(parsed.name, parsed.params);
    this.#maybeSnapshot(inst, cursor);
    if (this.#newest(inst) === undefined) this.#snapshot(inst);
    const snap = this.#newest(inst)!;
    const caughtUp = cursor !== null && cursor >= inst.floor && cursor >= snap.version;
    if (!caughtUp) {
      const triples = this.#visibleTriples(subscriber.actor, decodeTriples(snap.body), this.storage, inst.name);
      subscriber.send({ kind: "snapshot", piece: key, version: snap.version, triples });
      subscriber.pieces.set(key, snap.version);
      for (const logEntry of inst.entries) {
        if (logEntry.version <= snap.version) continue;
        this.#sendEntry(subscriber, inst, logEntry);
      }
      return;
    }
    for (const logEntry of inst.entries) {
      if (logEntry.version <= cursor) continue;
      this.#sendEntry(subscriber, inst, logEntry);
    }
    if (!subscriber.pieces.has(key)) subscriber.pieces.set(key, cursor);
  }

  #sendEntry(
    subscriber: SyncSubscriber,
    inst: InstanceLog,
    logEntry: { version: number; delta: Delta; actor: Id },
  ): void {
    const delta = this.#filterOne(subscriber.actor, logEntry.delta, inst.name);
    subscriber.send({
      kind: "delta",
      piece: inst.key,
      version: logEntry.version,
      ...(isEmptyDelta(delta) ? {} : { actor: logEntry.actor }),
      delta,
    });
    subscriber.pieces.set(inst.key, logEntry.version);
  }

  /** Tail replay has no pre-state. Filter adds by current readability; keep removes. */
  #filterOne(actor: Id, delta: Delta, pieceName: string): Delta {
    const canRead = this.policy ? createFilterFactory(this.storage, this.policy)(actor) : undefined;
    const added = delta.added.filter((triple) => {
      if (canRead && !canRead(triple)) return false;
      return this.#visibleToAccess(actor, triple[0], pieceName, this.storage);
    });
    return { added, removed: delta.removed };
  }

  #visibleTriples(actor: Id, triples: Triple[], store: Readable, pieceName: string): Triple[] {
    const pass = this.syncSchema.retention
      ? new RetentionPass(store, this.schema, this.syncSchema.retention, this.#now, this.#clockTypes)
      : undefined;
    const canRead = this.policy ? createFilterFactory(store, this.policy)(actor) : undefined;
    return triples.filter((triple) => {
      if (pass && !pass.isRetained(triple[0])) return false;
      if (canRead && !canRead(triple)) return false;
      return this.#visibleToAccess(actor, triple[0], pieceName, store);
    });
  }

  /**
   * Keyed snapshots are uniform: everyone granted the key may see the whole
   * partition. An unpartitioned snapshot still hides rows the model's rule
   * does not allow, so one blob can be filtered per reader.
   */
  #visibleToAccess(actor: Id, subject: Id, pieceName: string, store: Readable): boolean {
    const spec = this.#specs.find((piece) => piece.name === pieceName);
    if (!spec || spec.access.kind !== "all") return true;
    if (subjectEntityName(subject) !== spec.root) return true;
    const clauses = modelAccess(spec.entity);
    if (!clauses || clauses.length === 0) return true;
    return this.#clauseAllows(clauses, subject, actor, store);
  }

  #clauseAllows(clauses: readonly AccessRule[], subject: Id, actor: Id, store: Readable): boolean {
    const row = this.#row(store, subject);
    if (!row) return false;
    for (const clause of clauses) {
      if (!matchesWhen(row, clause.when)) continue;
      if (clause.kind === "me") {
        if (keyOf(row[clause.field]) === actor) return true;
        continue;
      }
      if (!clause.link || !clause.keyField || !clause.userField) continue;
      const want = keyOf(row[clause.field]);
      if (want === undefined) continue;
      const predicate = predicateOf(clause.link, clause.userField);
      const userValue: Value = clause.userIsRef ? { id: actor } : actor;
      for (const [linkSubject] of store.match([undefined, predicate, userValue])) {
        if (subjectEntityName(linkSubject) !== entityName(clause.link)) continue;
        const linkRow = this.#row(store, linkSubject);
        if (linkRow && keyOf(linkRow[clause.keyField]) === want) return true;
      }
    }
    return false;
  }

  #maybeSnapshot(inst: InstanceLog, cursor: number | null): void {
    const limit = this.syncSchema.snapshotTail;
    if (limit <= 0) return;
    const snap = this.#newest(inst);
    const snapVersion = snap?.version ?? -1;
    const replayFrom =
      cursor === null || cursor < inst.floor || cursor < snapVersion ? snapVersion : cursor;
    const pending = inst.entries.filter((entry) => entry.version > replayFrom).length;
    if (pending < limit) return;
    if (snap && inst.entries.filter((entry) => entry.version > snap.version).length < limit) return;
    this.#snapshot(inst);
  }

  #snapshot(inst: InstanceLog): void {
    const body = encodeSnapshot(inst.key, inst.version, [...inst.triples.values()]);
    inst.snapshots.push({ version: inst.version, body });
    inst.builds += 1;
    while (inst.snapshots.length > SNAPSHOTS_KEPT) inst.snapshots.shift();
    this.#applyFloor(inst, inst.version);
  }

  #newest(inst: InstanceLog): { version: number; body: string } | undefined {
    return inst.snapshots[inst.snapshots.length - 1];
  }

  #retain(inst: InstanceLog): void {
    const retain = this.syncSchema.retainLog;
    if (retain === undefined || retain <= 0) return;
    if (inst.commits % retain !== 0) return;
    const keepFrom = inst.entries[Math.max(0, inst.entries.length - retain)];
    if (!keepFrom) return;
    const requested = keepFrom.version - 1;
    this.#applyFloor(inst, requested < 0 ? 0 : requested);
  }

  compact(key: string, upTo: number): void {
    const inst = this.#instances.get(key);
    if (!inst) return;
    this.#applyFloor(inst, upTo);
  }

  #applyFloor(inst: InstanceLog, requested: number): void {
    const snap = this.#newest(inst);
    const floor = compactionFloor(requested, inst.version, snap ? snap.version : null);
    if (floor <= inst.floor) return;
    inst.floor = floor;
    inst.entries = inst.entries.filter((entry) => entry.version > inst.floor);
  }

  info(key: string): PieceInfo | undefined {
    const inst = this.#instances.get(key);
    if (!inst) return undefined;
    const snap = this.#newest(inst);
    return {
      version: inst.version,
      floor: inst.floor,
      commits: inst.commits,
      builds: inst.builds,
      snapshots: inst.snapshots.map((snapshot) => ({ version: snapshot.version })),
      blob: snap?.body ?? null,
      tail: inst.entries.map((entry) => entry.version),
      triples: inst.triples.size,
    };
  }

  // -------------------------------------------------------------------------
  // Retention sweep + pin
  // -------------------------------------------------------------------------

  isRetained(subject: Id): boolean {
    if (!this.syncSchema.retention) return true;
    const cached = this.#retained.get(subject);
    if (cached !== undefined) return cached;
    const pass = new RetentionPass(
      this.storage,
      this.schema,
      this.syncSchema.retention,
      this.#now,
      this.#clockTypes,
    );
    const value = pass.isRetained(subject);
    this.#retained.set(subject, value);
    return value;
  }

  /**
   * Re-evaluate time-based rules at `now`. Not a commit: stale facts stay in
   * the store and in the snapshot blob. Live subscribers get a `retention`
   * message. A client that missed it heals from the next filtered snapshot.
   */
  sweep(now: number, subscribers: readonly SyncSubscriber[]): { evict: Id[]; restore: Id[] } {
    this.#now = now;
    const evict: Id[] = [];
    const restore: Id[] = [];
    const retention = this.syncSchema.retention;
    if (!retention) return { evict, restore };
    const types =
      this.#retentionClassified && this.#clockTypes.size > 0
        ? this.#clockTypes
        : new Set(retention.rules.keys());
    if (this.#retentionClassified && this.#clockTypes.size === 0) return { evict, restore };

    const ruled = new Set(retention.rules.keys());
    const flipped: { id: Id; retained: boolean }[] = [];
    const consider = (subject: Id): boolean => {
      const name = subjectEntityName(subject);
      if (!ruled.has(name)) return false;
      const pass = new RetentionPass(this.storage, this.schema, retention, now, this.#clockTypes);
      const next = pass.isRetained(subject);
      const prev = this.#retained.get(subject);
      this.#retained.set(subject, next);
      if (prev === undefined || prev === next) return false;
      flipped.push({ id: subject, retained: next });
      return true;
    };

    const seen = new Set<Id>();
    for (const [subject] of this.storage.match([undefined, undefined, undefined])) {
      const name = subjectEntityName(subject);
      if (!types.has(name) || seen.has(subject)) continue;
      seen.add(subject);
      consider(subject);
    }
    const queue = flipped.map((flip) => flip.id);
    const queued = new Set(queue);
    while (queue.length > 0) {
      const subject = queue.pop()!;
      for (const dep of subjectsPointingAt(this.storage, this.schema, ruled, subject)) {
        if (queued.has(dep)) continue;
        queued.add(dep);
        if (consider(dep)) queue.push(dep);
      }
    }
    this.#retentionClassified = true;

    for (const flip of flipped) {
      if (flip.retained) restore.push(flip.id);
      else evict.push(flip.id);
    }
    if (flipped.length === 0) return { evict, restore };

    for (const subscriber of subscribers) {
      const byPiece = new Map<string, { evict: Id[]; restore: Triple[] }>();
      const canRead = this.policy ? createFilterFactory(this.storage, this.policy)(subscriber.actor) : undefined;
      for (const flip of flipped) {
        const keys = this.#location.get(flip.id);
        if (!keys) continue;
        for (const key of keys) {
          if (!subscriber.pieces.has(key)) continue;
          let bucket = byPiece.get(key);
          if (!bucket) byPiece.set(key, (bucket = { evict: [], restore: [] }));
          if (!flip.retained) {
            if (!canRead || this.storage.match([flip.id, undefined, undefined]).some(canRead)) {
              bucket.evict.push(flip.id);
            }
          } else {
            for (const triple of this.storage.match([flip.id, undefined, undefined])) {
              if (!canRead || canRead(triple)) bucket.restore.push(triple);
            }
          }
        }
      }
      for (const [piece, bucket] of byPiece) {
        if (bucket.evict.length === 0 && bucket.restore.length === 0) continue;
        subscriber.send({ kind: "retention", piece, evict: bucket.evict, restore: bucket.restore });
      }
    }
    return { evict, restore };
  }

  /**
   * One entity, even when retention has made it stale. It still has to route
   * into an instance the actor syncs. `retained` tells the client whether the
   * stream will keep the facts or the pin has to.
   */
  /**
   * Whether a one-shot query may return this subject. Synced entities and the
   * link entities named by a `via` rule have to sit in a snapshot key the
   * actor holds. Anything else (a user, a team) is reference data.
   */
  visible(actor: Id, subject: Id): boolean {
    const name = subjectEntityName(subject);
    if (!this.#guarded.has(name)) return true;
    const allowed = new Set(this.evaluate(actor).pieces.map((piece) => piece.key));
    const keys = this.#keys(this.storage, subject).filter((key) => allowed.has(key));
    for (const key of keys) {
      if (this.#visibleToAccess(actor, subject, this.#parse(key).name, this.storage)) return true;
    }
    return false;
  }

  pin(actor: Id, subject: Id): { triples: Triple[]; piece: string | null; retained: boolean } {
    const allowed = new Set(this.evaluate(actor).pieces.map((piece) => piece.key));
    const keys = this.#keys(this.storage, subject).filter((key) => allowed.has(key));
    if (keys.length === 0) return { triples: [], piece: null, retained: false };
    const canRead = this.policy ? createFilterFactory(this.storage, this.policy)(actor) : undefined;
    const triples = this.storage.match([subject, undefined, undefined]).filter((triple) =>
      canRead ? canRead(triple) : true,
    );
    const piece = keys[0] ?? null;
    if (triples.length === 0) return { triples: [], piece, retained: false };
    return { triples, piece, retained: this.isRetained(subject) };
  }
}

function posKey(predicate: string, value: Value): string {
  return `${predicate}\u0000${encodeValue(value)}`;
}

function isRefValue(value: unknown): value is Ref {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    isRef(value as Value)
  );
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((item) => set.has(item));
}

function subjectsOf(delta: Delta): Set<Id> {
  const subjects = new Set<Id>();
  for (const [subject] of [...delta.added, ...delta.removed]) subjects.add(subject);
  return subjects;
}

function deltaTouches(delta: Delta, subject: Id): boolean {
  return delta.added.some((triple) => triple[0] === subject) || delta.removed.some((triple) => triple[0] === subject);
}

function decodeTriples(body: string): Triple[] {
  const blob = JSON.parse(body) as { triples: Triple[] };
  return blob.triples;
}
