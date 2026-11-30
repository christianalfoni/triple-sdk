/**
 * SPEC §7.8 — snapshotless sync.
 *
 * A connection subscribes to the named queries in a `SyncSchema`. Actors
 * whose access bindings match share one result. A write patches that result
 * and the diff is encoded once; every connection on the previous stamp
 * receives those bytes. A connection behind that stamp catches up, then joins.
 *
 * Evaluation order: where → access → retention → freshness → order → limit →
 * includes. Access is the model's `me` / `via` rules. Freshness is the
 * query's own send-time filter, OR across its rules, on the same clock as
 * retention. A link row changing (a member joins), a state change, or
 * `sweepRetention` re-evaluates every query, so an issue can enter or leave
 * without a write of its own. A `.limit()` window emits removals when a
 * root falls out; included rows leave with it. A stale root does too.
 *
 * Catch-up replays nothing below the log floor. The cursor is a version in
 * the one global log. At or above the floor, the result at that version is
 * rebuilt by undoing the tail onto the current store, then diffed against
 * now. Below the floor, or an unknown cursor, the answer is a reset. There
 * is no snapshot blob and no shared key. A result over the soft threshold
 * is still sent; the server only reports it.
 */

import { materializeEntity, type RuntimeSelection } from "../shared/query.ts";
import {
  eachField,
  entityName,
  FieldBuilder,
  modelAccess,
  modelRelevance,
  predicateOf,
  refTarget,
  subjectEntityName,
  type AccessRule,
  type AccessWhen,
  type Entities,
  type EntityDef,
  type Field,
  type RelevanceRule,
  type Schema,
} from "../shared/schema.ts";
import { withDelta } from "../shared/store.ts";
import type { SyncRow, WhereClause } from "../shared/sync.ts";
import type { Retention } from "../shared/sync.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import type { DiffMessage, ResetMessage, StreamMessage, SyncErrorMessage, SyncSubscribe, SyncWireQuery } from "../shared/protocol.ts";
import type { Delta, Id, Readable, Triple, Value } from "../shared/types.ts";
import { isEmptyDelta } from "../shared/types.ts";
import { isRef, tripleKey } from "../shared/value.ts";
import { RetentionPass } from "./retention.ts";
import { bindingsFor, relevanceExpiry, SyncMaintainer, holdsWhere, type MaintainPatch } from "./sync-maintain.ts";

export type HeldQuery = {
  /** Log version of the result this connection has applied. Its next cursor. */
  version: number;
  /**
   * How many times this shared result has changed. A connection at the
   * current stamp already has the bytes the next write will start from.
   */
  stamp: number;
  /** Access-equivalence group. A different key is a reset onto the new result. */
  key: string;
};

/**
 * One write's diff for one shared result, encoded once. Every subscriber at
 * `fromStamp` receives the same `shared` text; only the query name in the
 * envelope differs, and that string is cached per name too.
 */
export type SharedFrame = {
  key: string;
  fromStamp: number;
  stamp: number;
  version: number;
  added: Triple[];
  removed: Triple[];
  /** Triples the result held before this frame. Used when access class changes in the same write. */
  before: Map<string, Triple>;
  /** `"added":<json>,"removed":<json>` — identical for every subscriber. */
  shared: string;
  /** Full message text keyed by query name. */
  encoded: Map<string, string>;
};

type HistFrame = {
  fromVersion: number;
  fromStamp: number;
  version: number;
  stamp: number;
  added: Triple[];
  removed: Triple[];
};

type GapChoice =
  | {
      kind: "diff";
      added: Triple[];
      removed: Triple[];
      shared: string;
      encoded: Map<string, string>;
      version: number;
      stamp: number;
    }
  | { kind: "reset"; version: number; stamp: number };

/** A client query the server accepted. Relevance and access still apply. */
export type AcceptedQuery = {
  name: string;
  entity: EntityDef;
  wheres: readonly WhereClause[];
  includes: readonly { entity: EntityDef; ref: string }[];
  order?: { field: string; direction: "asc" | "desc" };
  limit?: number;
  /** Identity of the shape, ignoring the client's name and cursor. */
  shape: string;
  cursor: number | null;
  /** Stamp the client says it has applied. Equal to the live stamp means "at the head". */
  stamp?: number;
};

export type SyncSubscription = {
  actor: Id;
  send: (message: StreamMessage) => void;
  held: Map<string, HeldQuery>;
  queries: readonly AcceptedQuery[];
  /**
   * In-process subscribers are indexed and receive frames directly. A
   * hibernating socket keeps its own copy of `held` and is not indexed.
   */
  track: boolean;
};

export type SyncLimits = {
  /** Queries one connection may install. Default 32. */
  maxQueries: number;
  /** `.include()` calls on one query. Includes are one level deep. Default 8. */
  maxIncludes: number;
  /** `.where()` clauses on one query. Default 16. */
  maxWheres: number;
};

export const DEFAULT_SYNC_LIMITS: SyncLimits = {
  maxQueries: 32,
  maxIncludes: 8,
  maxWheres: 16,
};

type EvalResult = {
  triples: Map<string, Triple>;
  rows: number;
  bytes: number;
  allRoots: Id[];
};

export type SyncStats = {
  /** Full query evaluations. A shared shape does this once per access class. */
  computes: number;
  /** Results patched from a write instead of re-queried. */
  ivm: number;
  /** Reasons incremental maintenance rebuilt a result, each logged once. */
  fallbacks: readonly string[];
  /** Full-store log replays. The hot path should stay at zero. */
  replays: number;
  /** Catch-ups answered from a retained frame chain. */
  folds: number;
  /** Catch-ups that reused a frame or a reset already encoded for that cursor. */
  gapHits: number;
  /** Times a reset was sent because it was cheaper than a diff. */
  resetsChosen: number;
};

/** Soft size signal. The result is still sent. */
export type LargeResult = {
  query: string;
  actor: Id;
  rows: number;
  bytes: number;
  threshold: { rows?: number; bytes?: number };
};

export type SyncEngineOptions = {
  /** Warn when a result is larger than this. Never truncates. */
  largeResult?: { rows?: number; bytes?: number };
  /** Called instead of `console.warn` when a result crosses `largeResult`. */
  onLargeResult?: (event: LargeResult) => void;
  limits?: Partial<SyncLimits>;
  /** Extra send-time filter. AND with relevance — it cannot widen. */
  retention?: Retention;
  /** Called after each commit or clock sweep with the frames just produced. */
  onFrames?: (frames: readonly SharedFrame[], info: { membership: boolean }) => void;
};

const encoder = new TextEncoder();

export class SyncEngine {
  /** Clock for retention and model relevance `.for`. `sweepRetention` moves it. */
  #now = Date.now();
  readonly #largeResult: { rows?: number; bytes?: number } | undefined;
  readonly #onLargeResult: ((event: LargeResult) => void) | undefined;
  readonly #limits: SyncLimits;
  readonly #retention: Retention | undefined;
  readonly #onFrames: ((frames: readonly SharedFrame[], info: { membership: boolean }) => void) | undefined;
  #views!: SyncMaintainer;
  #computes = 0;
  #ivm = 0;
  #replays = 0;
  #folds = 0;
  #gapHits = 0;
  #resetsChosen = 0;
  readonly #fallbackReasons = new Set<string>();
  /** Log version at which each shared result is current. */
  readonly #shapeVersion = new Map<string, number>();
  /** Change count of each shared result. */
  readonly #stamp = new Map<string, number>();
  /** Cached reset body, invalidated when the result is patched. */
  readonly #resetCache = new Map<string, { triples: Triple[]; shared: string; encoded: Map<string, string> }>();
  /** Subscribers currently on each shared result. A write walks only these. */
  readonly #listeners = new Map<string, Set<SyncSubscription>>();
  /** Frames from the latest commit or clock sweep. Not cleared until the next one. */
  #frames: SharedFrame[] = [];
  /** `actor \\0 shape` → access-key string. Cleared when membership changes. */
  readonly #accessCache = new Map<string, string>();
  /** Wire shape (no name, no cursor) → parsed query. A storm resolves each shape once. */
  readonly #shapeCache = new Map<string, AcceptedQuery>();
  /**
   * Encoded catch-up from a log cursor to the current result.
   * Key is `groupKey \\0 fromCursor`. Dropped when the result changes.
   */
  readonly #gap = new Map<string, GapChoice>();
  /** Recent result diffs per shared result, oldest first. A few versions behind fold these instead of replaying the log. */
  readonly #hist = new Map<string, HistFrame[]>();

  constructor(
    readonly storage: StorageAdapter,
    readonly flat: Schema,
    readonly entities: Entities,
    options: SyncEngineOptions = {},
  ) {
    this.#largeResult = options.largeResult;
    this.#onLargeResult = options.onLargeResult;
    this.#limits = { ...DEFAULT_SYNC_LIMITS, ...options.limits };
    this.#retention = options.retention;
    this.#onFrames = options.onFrames;
    this.#views = new SyncMaintainer({
      now: () => this.#now,
      storage: () => this.storage,
      compute: (spec, actor) => {
        const result = this.#compute(spec as AcceptedQuery, actor, this.storage, true);
        return { triples: result.triples, allRoots: result.allRoots };
      },
      accessKey: (spec, actor) => this.#accessKey(spec as AcceptedQuery, actor),
      visible: (spec, actor, subject) => this.#visible(spec as AcceptedQuery, actor, subject),
      triplesFor: (spec, actor, roots) => this.#triplesFor(spec as AcceptedQuery, actor, roots),
      expiry: (spec, subject) => this.#expiry(spec as AcceptedQuery, subject),
      fallback: (reason) => this.#fallback(reason),
      onIvm: () => {
        this.#ivm++;
      },
      retention: () => this.#retention !== undefined,
    });
  }

  /** How the live path is spending its work. Tests and the scale bench read this. */
  stats(): SyncStats {
    return {
      computes: this.#computes,
      ivm: this.#ivm,
      fallbacks: [...this.#fallbackReasons],
      replays: this.#replays,
      folds: this.#folds,
      gapHits: this.#gapHits,
      resetsChosen: this.#resetsChosen,
    };
  }

  /** Next time a synced row's `.for` rule lapses, or null if none are scheduled. */
  nextExpiry(): number | null {
    return this.#views.nextExpiry();
  }

  get now(): number {
    return this.#now;
  }

  /** Move the retention clock and record one shared frame per result that lost a row. */
  setNow(now: number): void {
    this.#now = now;
    this.#frames = [];
    this.#note(this.#views.expire(now), this.storage.version);
  }

  /** Frames produced by the most recent commit or clock sweep. */
  frames(): readonly SharedFrame[] {
    return this.#frames;
  }

  /** How many shared results are live. Zero after a cold start, until someone reads. */
  groups(): number {
    return this.#views.groupCount();
  }

  /**
   * A client write is allowed when every surviving subject passes the
   * model's access rules before the write (if it existed) and after it
   * (if it still exists). `commit()` does not call this — the server may
   * write what no single actor could.
   */
  authorize(actor: Id, delta: Delta): string | null {
    const post = withDelta(this.storage, delta);
    const subjects = new Set<Id>();
    for (const [subject] of [...delta.added, ...delta.removed]) subjects.add(subject);
    for (const subject of subjects) {
      const entity = this.entities[subjectEntityName(subject)];
      if (!entity || !modelAccess(entity)?.length) continue;
      const before = this.storage.match([subject, undefined, undefined]).length > 0;
      const after = post.match([subject, undefined, undefined]).length > 0;
      if (before && !accessAllows(this.storage, this.flat, entity, actor, subject)) {
        return `Not allowed to write ${subject}.`;
      }
      if (after && !accessAllows(post, this.flat, entity, actor, subject)) {
        return `Not allowed to write ${subject}.`;
      }
    }
    return null;
  }

  /**
   * Check a client's queries against this server's schema and the complexity
   * caps. A bad query becomes an error. The others are returned to install.
   * Nothing here widens access or relevance — those are applied at evaluation.
   */
  adopt(request: SyncSubscribe): { queries: AcceptedQuery[]; errors: SyncErrorMessage[] } {
    const errors: SyncErrorMessage[] = [];
    const queries: AcceptedQuery[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(request.queries) ? request.queries : [];
    list.forEach((raw, index) => {
      const name = typeof raw?.name === "string" && raw.name.length > 0 ? raw.name : `query-${index + 1}`;
      if (index >= this.#limits.maxQueries) {
        errors.push({
          kind: "sync-error",
          query: name,
          code: "invalid_query",
          reason: `A connection accepts ${this.#limits.maxQueries} sync queries. "${name}" is past that.`,
        });
        return;
      }
      if (seen.has(name)) {
        errors.push({
          kind: "sync-error",
          query: name,
          code: "invalid_query",
          reason: `Two sync queries are named "${name}".`,
        });
        return;
      }
      seen.add(name);
      const adopted = this.#one(name, raw);
      if ("error" in adopted) errors.push(adopted.error);
      else queries.push(adopted.query);
    });
    return { queries, errors };
  }

  /**
   * Attach a connection that is already at every result's head. No query is
   * re-run and nothing but the caller's ack is sent. False when any query
   * still needs a diff, a reset, or a first evaluation.
   */
  attachFast(sub: SyncSubscription): boolean {
    const head = this.storage.version;
    const next: { spec: AcceptedQuery; held: HeldQuery }[] = [];
    for (const spec of sub.queries) {
      const access = this.#accessCache.get(`${sub.actor}\0${spec.shape}`);
      if (access === undefined) return false;
      const key = `${spec.shape}\0${access}`;
      if (!this.#views.triplesOf(key)) return false;
      const shapeVersion = this.#shapeVersion.get(key);
      if (shapeVersion === undefined) return false;
      const stamp = this.#stamp.get(key) ?? 0;
      const atHead =
        spec.stamp !== undefined
          ? spec.stamp === stamp
          : typeof spec.cursor === "number" && spec.cursor >= shapeVersion && spec.cursor <= head;
      if (!atHead) return false;
      next.push({ spec, held: { version: shapeVersion, stamp, key } });
    }
    if (next.length === 0) return false;
    for (const item of next) this.#bind(sub, item.spec, item.held);
    return true;
  }

  /** Install current results, or the diff since each query's cursor, then `synced`. */
  catchUp(sub: SyncSubscription, errors: readonly SyncErrorMessage[] = []): void {
    for (const error of errors) sub.send(error);
    if (errors.length === 0 && this.attachFast(sub)) {
      sub.send({ kind: "synced" });
      return;
    }
    const head = this.storage.version;
    for (const spec of sub.queries) this.#join(sub, spec, head);
    sub.send({ kind: "synced" });
  }

  /** Drop a connection from the shared-result fan-out. The result itself stays cached. */
  release(sub: SyncSubscription): void {
    for (const held of sub.held.values()) this.#listeners.get(held.key)?.delete(sub);
  }

  /**
   * Patch shared results and send each changed one as a single encoded diff.
   * Connections still at that result's previous stamp get those bytes.
   * Connections behind, or whose access class moved, catch up and then sit
   * on the new stamp.
   */
  fanout(subs: readonly SyncSubscription[], delta?: Delta): void {
    // Keep shared results current even when nobody is listening, so the next
    // reset does not revive a row a write already changed.
    if (delta && !isEmptyDelta(delta)) {
      this.#frames = [];
      this.#note(this.#views.apply(delta), this.storage.version);
    }
    const head = this.storage.version;
    // A membership write changes who shares a result, not the result itself.
    // Rebind those connections. Every other write delivers the encoded frame
    // only to the connections already on that result.
    if (delta && this.#touchesMembership(delta)) {
      this.#accessCache.clear();
      this.#gap.clear();
      for (const sub of subs) for (const spec of sub.queries) this.#rebind(sub, spec, head);
      this.#onFrames?.(this.#frames, { membership: true });
      return;
    }
    for (const frame of this.#frames) {
      const listeners = this.#listeners.get(frame.key);
      if (!listeners) continue;
      for (const sub of listeners) {
        for (const spec of sub.queries) {
          const held = sub.held.get(spec.name);
          if (!held || held.key !== frame.key) continue;
          if (held.stamp === frame.fromStamp) this.#sendDiff(sub, spec, frame);
          else this.#join(sub, spec, head);
        }
      }
    }
    this.#onFrames?.(this.#frames, { membership: false });
  }

  #note(patches: readonly MaintainPatch[], version: number): void {
    if (patches.length > 0) this.#gap.clear();
    for (const patch of patches) {
      this.#resetCache.delete(patch.key);
      const delta = diffTriples(patch.before, patch.after);
      if (isEmptyDelta(delta)) continue;
      const fromVersion = this.#shapeVersion.get(patch.key) ?? 0;
      const fromStamp = this.#stamp.get(patch.key) ?? 0;
      const stamp = fromStamp + 1;
      this.#stamp.set(patch.key, stamp);
      this.#shapeVersion.set(patch.key, version);
      const hist = this.#hist.get(patch.key) ?? [];
      hist.push({
        fromVersion,
        fromStamp,
        version,
        stamp,
        added: delta.added,
        removed: delta.removed,
      });
      if (hist.length > 16) hist.shift();
      this.#hist.set(patch.key, hist);
      const addedJson = JSON.stringify(delta.added);
      const removedJson = JSON.stringify(delta.removed);
      this.#frames.push({
        key: patch.key,
        fromStamp,
        stamp,
        version,
        added: delta.added,
        removed: delta.removed,
        before: patch.before,
        shared: `"added":${addedJson},"removed":${removedJson}`,
        encoded: new Map(),
      });
    }
  }

  /**
   * Put this connection on the shared result. A cursor at the result's log
   * version is already there. An older cursor inside the log is one historical
   * diff. Anything else is the cached reset. After this, the next write's
   * frame applies.
   */
  #join(sub: SyncSubscription, spec: AcceptedQuery, head: number): void {
    const id = this.#views.identity(spec, sub.actor);
    if (!this.#shapeVersion.has(id.key)) this.#shapeVersion.set(id.key, head);
    const shapeVersion = this.#shapeVersion.get(id.key)!;
    const stamp = this.#stamp.get(id.key) ?? 0;
    const held = sub.held.get(spec.name);
    // Stamp alone is not enough across an eviction: a fresh isolate also
    // starts at stamp 0, which is what a connection that has only reset stores.
    if (held && held.key === id.key && held.stamp === stamp && held.version === shapeVersion) return;
    const cursor = held?.version ?? spec.cursor;
    const current =
      cursor === shapeVersion ||
      (typeof cursor === "number" && cursor > shapeVersion && cursor <= head && (!held || held.key === id.key));
    if (current && (!held || held.key === id.key)) {
      this.#bind(sub, spec, { version: shapeVersion, stamp, key: id.key });
      return;
    }
    if (held && held.key !== id.key) {
      this.#rebind(sub, spec, head);
      return;
    }
    const from = typeof cursor === "number" ? cursor : null;
    if (from !== null) {
      const cached = this.#gap.get(`${id.key}\0${from}`);
      if (cached && cached.version === shapeVersion) {
        this.#gapHits++;
        if (cached.kind === "diff" && !this.#canReplay(from)) {
          this.#chooseReset(sub, spec, shapeVersion, id.key, id.triples, stamp, from);
          return;
        }
        if (cached.kind === "reset") this.#sendReset(sub, spec, shapeVersion, id.key, id.triples, stamp);
        else this.#sendGap(sub, spec, cached, id.key);
        return;
      }
    }
    // Replaying the log copies the whole store. Do it only when the retained
    // frames cannot cover the cursor. A cached reset is cheaper than that copy,
    // and also cheaper than a diff that is at least as big as the reset.
    if (from === null || !this.#canReplay(from)) {
      this.#chooseReset(sub, spec, shapeVersion, id.key, id.triples, stamp, from);
      return;
    }
    const folded = this.#fold(id.key, from);
    if (!folded) {
      this.#chooseReset(sub, spec, shapeVersion, id.key, id.triples, stamp, from);
      return;
    }
    if (isEmptyDelta(folded)) {
      this.#bind(sub, spec, { version: shapeVersion, stamp, key: id.key });
      return;
    }
    if (this.#resetCheaper(id.key, id.triples, folded)) {
      this.#chooseReset(sub, spec, shapeVersion, id.key, id.triples, stamp, from);
      return;
    }
    this.#folds++;
    this.#sendComputedDiff(sub, spec, shapeVersion, stamp, id.key, folded, from);
  }

  /** Access class changed. Diff the result they held onto the one they have now. */
  #rebind(sub: SyncSubscription, spec: AcceptedQuery, head: number): void {
    const id = this.#views.identity(spec, sub.actor);
    if (!this.#shapeVersion.has(id.key)) this.#shapeVersion.set(id.key, head);
    const shapeVersion = this.#shapeVersion.get(id.key)!;
    const stamp = this.#stamp.get(id.key) ?? 0;
    const held = sub.held.get(spec.name);
    if (held && held.key === id.key && held.stamp === stamp && held.version === shapeVersion) return;
    if (!held || held.key === id.key) {
      this.#join(sub, spec, head);
      return;
    }
    const frame = this.#frames.find((item) => item.key === held.key && item.fromStamp === held.stamp);
    const previous = frame?.before ?? this.#views.triplesOf(held.key);
    if (!previous) {
      sub.held.delete(spec.name);
      this.#join(sub, spec, head);
      return;
    }
    this.#sendComputedDiff(sub, spec, shapeVersion, stamp, id.key, diffTriples(previous, id.triples), null);
  }

  #bind(sub: SyncSubscription, spec: AcceptedQuery, next: HeldQuery): void {
    const prev = sub.held.get(spec.name);
    sub.held.set(spec.name, next);
    if (prev && prev.key !== next.key) {
      const still = [...sub.held.values()].some((held) => held.key === prev.key);
      if (!still) this.#listeners.get(prev.key)?.delete(sub);
    }
    if (!sub.track) return;
    let set = this.#listeners.get(next.key);
    if (!set) this.#listeners.set(next.key, (set = new Set()));
    set.add(sub);
  }

  #sendDiff(sub: SyncSubscription, spec: AcceptedQuery, frame: SharedFrame): void {
    const message: DiffMessage = {
      kind: "diff",
      query: spec.name,
      version: frame.version,
      stamp: frame.stamp,
      added: frame.added,
      removed: frame.removed,
    };
    rememberShared(message, frame.shared, frame.encoded);
    sub.send(message);
    this.#bind(sub, spec, { version: frame.version, stamp: frame.stamp, key: frame.key });
  }

  #sendReset(
    sub: SyncSubscription,
    spec: AcceptedQuery,
    version: number,
    key: string,
    triples: Map<string, Triple>,
    stamp: number,
  ): void {
    let cached = this.#resetCache.get(key);
    if (!cached) {
      const list = [...triples.values()];
      cached = { triples: list, shared: `"triples":${JSON.stringify(list)}`, encoded: new Map() };
      this.#resetCache.set(key, cached);
    }
    const message: ResetMessage = {
      kind: "reset",
      query: spec.name,
      version,
      stamp,
      triples: cached.triples,
    };
    rememberShared(message, cached.shared, cached.encoded);
    sub.send(message);
    this.#bind(sub, spec, { version, stamp, key });
  }

  #sendGap(
    sub: SyncSubscription,
    spec: AcceptedQuery,
    gap: { added: Triple[]; removed: Triple[]; shared: string; encoded: Map<string, string>; version: number; stamp: number },
    key: string,
  ): void {
    const message: DiffMessage = {
      kind: "diff",
      query: spec.name,
      version: gap.version,
      stamp: gap.stamp,
      added: gap.added,
      removed: gap.removed,
    };
    rememberShared(message, gap.shared, gap.encoded);
    sub.send(message);
    this.#bind(sub, spec, { version: gap.version, stamp: gap.stamp, key });
  }

  #sendComputedDiff(
    sub: SyncSubscription,
    spec: AcceptedQuery,
    version: number,
    stamp: number,
    key: string,
    delta: Delta,
    from: number | null,
  ): void {
    this.#bind(sub, spec, { version, stamp, key });
    if (isEmptyDelta(delta)) return;
    const addedJson = JSON.stringify(delta.added);
    const removedJson = JSON.stringify(delta.removed);
    const gap: GapChoice = {
      kind: "diff",
      added: delta.added,
      removed: delta.removed,
      shared: `"added":${addedJson},"removed":${removedJson}`,
      encoded: new Map<string, string>(),
      version,
      stamp,
    };
    if (from !== null) {
      this.#gap.set(`${key}\0${from}`, gap);
      if (this.#gap.size > 64) {
        const oldest = this.#gap.keys().next().value;
        if (oldest !== undefined) this.#gap.delete(oldest);
      }
    }
    this.#sendGap(sub, spec, gap, key);
  }

  #canReplay(cursor: number): boolean {
    return cursor >= this.storage.logFloor && cursor <= this.storage.version;
  }

  /** Net diff of the retained frames that start at `fromVersion`, or null if that cursor fell out of the window. */
  #fold(key: string, fromVersion: number): Delta | null {
    const hist = this.#hist.get(key);
    if (!hist) return null;
    const start = hist.findIndex((frame) => frame.fromVersion === fromVersion);
    if (start < 0) return null;
    const added = new Map<string, Triple>();
    const removed = new Map<string, Triple>();
    for (let i = start; i < hist.length; i++) {
      const frame = hist[i]!;
      if (i > start && frame.fromVersion !== hist[i - 1]!.version) return null;
      for (const triple of frame.removed) {
        const id = tripleKey(triple);
        if (!added.delete(id)) removed.set(id, triple);
      }
      for (const triple of frame.added) {
        const id = tripleKey(triple);
        if (!removed.delete(id)) added.set(id, triple);
      }
    }
    return { added: [...added.values()], removed: [...removed.values()] };
  }

  /** True when the encoded reset is no larger than this diff. Building the reset string is cached. */
  #resetCheaper(key: string, triples: Map<string, Triple>, delta: Delta): boolean {
    let cached = this.#resetCache.get(key);
    if (!cached) {
      const list = [...triples.values()];
      cached = { triples: list, shared: `"triples":${JSON.stringify(list)}`, encoded: new Map() };
      this.#resetCache.set(key, cached);
    }
    const diffBytes = JSON.stringify(delta.added).length + JSON.stringify(delta.removed).length;
    return diffBytes >= cached.shared.length;
  }

  #chooseReset(
    sub: SyncSubscription,
    spec: AcceptedQuery,
    version: number,
    key: string,
    triples: Map<string, Triple>,
    stamp: number,
    from: number | null,
  ): void {
    this.#resetsChosen++;
    if (from !== null) this.#gap.set(`${key}\0${from}`, { kind: "reset", version, stamp });
    this.#sendReset(sub, spec, version, key, triples, stamp);
  }

  #touchesMembership(delta: Delta): boolean {
    const predicates = new Set<string>();
    for (const triple of [...delta.added, ...delta.removed]) predicates.add(triple[1]);
    for (const entity of Object.values(this.entities)) {
      for (const rule of modelAccess(entity) ?? []) {
        if (rule.kind !== "via" || !rule.link || !rule.userField || !rule.keyField) continue;
        if (
          predicates.has(predicateOf(rule.link, rule.userField)) ||
          predicates.has(predicateOf(rule.link, rule.keyField))
        ) {
          return true;
        }
      }
    }
    return false;
  }

  #compute(spec: AcceptedQuery, actor: Id, store: Readable, report: boolean): EvalResult {
    const retained = new RetentionPass(store, this.flat, this.#retention, this.#now);
    const allowed = new Map<Id, boolean>();
    const can = (entity: EntityDef, subject: Id): boolean => {
      const hit = allowed.get(subject);
      if (hit !== undefined) return hit;
      const ok =
        accessAllows(store, this.flat, entity, actor, subject) &&
        retained.isRetained(subject) &&
        isRelevant(materializeRow(store, this.flat, entity, subject), modelRelevance(entity), this.#now);
      allowed.set(subject, ok);
      return ok;
    };

    this.#computes++;
    let roots = matchWhere(store, spec.entity, spec.wheres, this.#now).filter((id) => can(spec.entity, id));
    const allRoots = orderRoots(store, spec, roots);
    roots = spec.limit !== undefined ? allRoots.slice(0, spec.limit) : allRoots;

    const triples = new Map<string, Triple>();
    const take = (subject: Id) => {
      for (const triple of store.match([subject, undefined, undefined])) {
        triples.set(tripleKey(triple), triple);
      }
    };
    for (const root of roots) take(root);
    for (const include of spec.includes) {
      const predicate = predicateOf(include.entity, include.ref);
      for (const root of roots) {
        for (const [subject] of store.match([undefined, predicate, { id: root }])) {
          if (subjectEntityName(subject) !== entityName(include.entity)) continue;
          if (!can(include.entity, subject)) continue;
          take(subject);
        }
      }
    }

    const subjects = new Set<Id>();
    for (const triple of triples.values()) subjects.add(triple[0]);
    const list = [...triples.values()].sort((a, b) => (tripleKey(a) < tripleKey(b) ? -1 : 1));
    const rows = subjects.size;
    const bytes = encoder.encode(JSON.stringify(list)).length;
    if (report) this.#reportSize(spec.name, actor, rows, bytes);
    return { triples, rows, bytes, allRoots };
  }

  #accessKey(spec: AcceptedQuery, actor: Id): string {
    const id = `${actor}\0${spec.shape}`;
    const hit = this.#accessCache.get(id);
    if (hit !== undefined) return hit;
    const parts = [
      ...bindingsFor(this.storage, actor, spec.entity, spec.wheres),
      ...spec.includes.flatMap((include) => bindingsFor(this.storage, actor, include.entity, [])),
    ];
    parts.sort();
    const key = parts.join("|") || "public";
    this.#accessCache.set(id, key);
    return key;
  }

  #visible(spec: AcceptedQuery, actor: Id, subject: Id): boolean {
    if (!holdsWhere(this.storage, spec, subject, this.#now)) return false;
    if (!accessAllows(this.storage, this.flat, spec.entity, actor, subject)) return false;
    const row = materializeRow(this.storage, this.flat, spec.entity, subject);
    if (!isRelevant(row, modelRelevance(spec.entity), this.#now)) return false;
    if (this.#retention && !new RetentionPass(this.storage, this.flat, this.#retention, this.#now).isRetained(subject)) {
      return false;
    }
    return true;
  }

  #triplesFor(spec: AcceptedQuery, actor: Id, roots: readonly Id[]): Map<string, Triple> {
    const store = this.storage;
    const triples = new Map<string, Triple>();
    const take = (subject: Id) => {
      for (const triple of store.match([subject, undefined, undefined])) triples.set(tripleKey(triple), triple);
    };
    for (const root of roots) take(root);
    for (const include of spec.includes) {
      const predicate = predicateOf(include.entity, include.ref);
      for (const root of roots) {
        for (const [subject] of store.match([undefined, predicate, { id: root }])) {
          if (subjectEntityName(subject) !== entityName(include.entity)) continue;
          if (!accessAllows(store, this.flat, include.entity, actor, subject)) continue;
          if (!isRelevant(materializeRow(store, this.flat, include.entity, subject), modelRelevance(include.entity), this.#now)) {
            continue;
          }
          if (this.#retention && !new RetentionPass(store, this.flat, this.#retention, this.#now).isRetained(subject)) continue;
          take(subject);
        }
      }
    }
    return triples;
  }

  #expiry(spec: AcceptedQuery, subject: Id): number | null {
    if (this.storage.match([subject, undefined, undefined]).length === 0) return null;
    const row = materializeRow(this.storage, this.flat, spec.entity, subject);
    let at = relevanceExpiry(row, modelRelevance(spec.entity), this.#now);
    for (const where of spec.wheres) {
      if (!("withinMs" in where)) continue;
      const stamp = row[where.field];
      if (typeof stamp !== "number") continue;
      const end = stamp + where.withinMs + 1;
      if (at === null || end < at) at = end;
    }
    return at;
  }

  #fallback(reason: string): void {
    if (!this.#fallbackReasons.has(reason)) {
      this.#fallbackReasons.add(reason);
      console.warn(`sync ivm fallback: ${reason}`);
    }
  }

  #one(name: string, raw: SyncWireQuery): { query: AcceptedQuery } | { error: SyncErrorMessage } {
    const fingerprint = JSON.stringify({
      entity: raw?.entity,
      where: raw?.where,
      include: raw?.include,
      order: raw?.order ?? null,
      limit: raw?.limit ?? null,
    });
    const cached = this.#shapeCache.get(fingerprint);
    if (cached) {
      const cursor = raw.cursor === null || (typeof raw.cursor === "number" && Number.isInteger(raw.cursor)) ? raw.cursor : null;
      const stamp = typeof raw.stamp === "number" && Number.isInteger(raw.stamp) ? raw.stamp : undefined;
      return { query: { ...cached, name, cursor, stamp } };
    }
    const fail = (code: SyncErrorMessage["code"], reason: string): { error: SyncErrorMessage } => ({
      error: { kind: "sync-error", query: name, code, reason },
    });
    if (!raw || typeof raw !== "object") return fail("invalid_query", `Sync query "${name}" is not an object.`);
    if (typeof raw.entity !== "string" || raw.entity.length === 0) {
      return fail("schema_mismatch", `Sync query "${name}" does not name an entity.`);
    }
    const entity = this.entities[raw.entity];
    if (!entity) {
      return fail(
        "schema_mismatch",
        `Sync query "${name}" asks for "${raw.entity}", which this server schema does not have.`,
      );
    }
    const wheres = Array.isArray(raw.where) ? raw.where : null;
    const includes = Array.isArray(raw.include) ? raw.include : null;
    if (!wheres || !includes) return fail("invalid_query", `Sync query "${name}" needs where and include arrays.`);
    if (wheres.length > this.#limits.maxWheres) {
      return fail(
        "invalid_query",
        `Sync query "${name}" has ${wheres.length} where clauses. The cap is ${this.#limits.maxWheres}.`,
      );
    }
    if (includes.length > this.#limits.maxIncludes) {
      return fail(
        "invalid_query",
        `Sync query "${name}" has ${includes.length} includes. The cap is ${this.#limits.maxIncludes}. Includes are one level deep.`,
      );
    }
    const parsedWheres: WhereClause[] = [];
    for (const clause of wheres) {
      if (!clause || typeof clause.field !== "string") {
        return fail("invalid_query", `Sync query "${name}" has a where without a field.`);
      }
      const field = entity[clause.field];
      if (!(field instanceof FieldBuilder)) {
        return fail(
          "schema_mismatch",
          `Sync query "${name}" filters "${raw.entity}.${clause.field}", which this server schema does not have.`,
        );
      }
      if (typeof clause.withinMs === "number") {
        if (field.field.type !== "number" || !Number.isFinite(clause.withinMs) || clause.withinMs < 1) {
          return fail(
            "invalid_query",
            `Sync query "${name}" filters "${clause.field}" with a rolling window that field does not hold.`,
          );
        }
        parsedWheres.push({ field: clause.field, withinMs: clause.withinMs });
        continue;
      }
      const values = "anyOf" in clause && Array.isArray(clause.anyOf) ? clause.anyOf : [clause.value];
      if (values.length === 0 || values.some((value) => !valueMatches(field.field, value))) {
        return fail(
          "invalid_query",
          `Sync query "${name}" filters "${clause.field}" with a value that field does not hold.`,
        );
      }
      parsedWheres.push(
        "anyOf" in clause && Array.isArray(clause.anyOf)
          ? { field: clause.field, anyOf: clause.anyOf }
          : { field: clause.field, value: clause.value as Value },
      );
    }
    const parsedIncludes: { entity: EntityDef; ref: string }[] = [];
    for (const include of includes) {
      if (!include || typeof include.entity !== "string" || typeof include.ref !== "string") {
        return fail("invalid_query", `Sync query "${name}" has an include without an entity and a ref.`);
      }
      const included = this.entities[include.entity];
      if (!included) {
        return fail(
          "schema_mismatch",
          `Sync query "${name}" includes "${include.entity}", which this server schema does not have.`,
        );
      }
      const ref = included[include.ref];
      if (!(ref instanceof FieldBuilder)) {
        return fail(
          "schema_mismatch",
          `Sync query "${name}" includes "${include.entity}.${include.ref}", which this server schema does not have.`,
        );
      }
      const target = refTarget(ref);
      if (!target || entityName(target) !== raw.entity || ref.field.multiple || ref.field.type !== "ref") {
        return fail(
          "invalid_query",
          `Sync query "${name}" includes "${include.entity}.${include.ref}", which is not a single ref to ${raw.entity}. Includes are one level deep.`,
        );
      }
      parsedIncludes.push({ entity: included, ref: include.ref });
    }
    let order: AcceptedQuery["order"];
    if (raw.order !== undefined) {
      if (!raw.order || typeof raw.order.field !== "string" || (raw.order.direction !== "asc" && raw.order.direction !== "desc")) {
        return fail("invalid_query", `Sync query "${name}" has an order that is not { field, direction }.`);
      }
      const field = entity[raw.order.field];
      if (!(field instanceof FieldBuilder)) {
        return fail(
          "schema_mismatch",
          `Sync query "${name}" orders by "${raw.entity}.${raw.order.field}", which this server schema does not have.`,
        );
      }
      const type = field.field.type;
      const scalar = type === "string" || type === "number" || type === "boolean";
      if (!scalar || field.field.multiple) {
        return fail(
          "invalid_query",
          `Sync query "${name}" orders by "${raw.order.field}", which is not a single string, number, or boolean.`,
        );
      }
      order = { field: raw.order.field, direction: raw.order.direction };
    }
    if (raw.limit !== undefined && order === undefined) {
      return fail("invalid_query", `Sync query "${name}" uses limit without orderBy.`);
    }
    if (raw.limit !== undefined && (!Number.isInteger(raw.limit) || raw.limit < 1)) {
      return fail("invalid_query", `Sync query "${name}" limit must be a positive integer.`);
    }
    const cursor = raw.cursor === null || (typeof raw.cursor === "number" && Number.isInteger(raw.cursor)) ? raw.cursor : null;
    const stamp = typeof raw.stamp === "number" && Number.isInteger(raw.stamp) ? raw.stamp : undefined;
    const shape = JSON.stringify({
      entity: raw.entity,
      where: parsedWheres,
      include: parsedIncludes.map((include) => ({ entity: entityName(include.entity), ref: include.ref })),
      order: order ?? null,
      limit: raw.limit ?? null,
    });
    const result = {
      query: {
        name,
        entity,
        wheres: parsedWheres,
        includes: parsedIncludes,
        ...(order ? { order } : {}),
        ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
        shape,
        cursor,
        ...(stamp !== undefined ? { stamp } : {}),
      },
    };
    this.#shapeCache.set(fingerprint, result.query);
    return result;
  }

  /** A size signal only. The triples are already the result that will be sent. */
  #reportSize(query: string, actor: Id, rows: number, bytes: number): void {
    const threshold = this.#largeResult;
    if (!threshold) return;
    const overRows = threshold.rows !== undefined && rows > threshold.rows;
    const overBytes = threshold.bytes !== undefined && bytes > threshold.bytes;
    if (!overRows && !overBytes) return;
    const event: LargeResult = { query, actor, rows, bytes, threshold };
    if (this.#onLargeResult) {
      this.#onLargeResult(event);
      return;
    }
    console.warn(
      `Sync query "${query}" for ${actor} is ${rows} rows / ${bytes} bytes, ` +
        `over the soft threshold (${threshold.rows ?? "∞"} rows, ${threshold.bytes ?? "∞"} bytes). ` +
        `The result was still sent.`,
    );
  }
}

const sharedBody = new WeakMap<object, { body: string; encoded: Map<string, string> }>();

/** Remember the once-encoded body so every subscriber of this result reuses it. */
export function rememberShared(message: object, body: string, encoded: Map<string, string>): void {
  sharedBody.set(message, { body, encoded });
}

/**
 * Wire text for a stream message. A shared diff or reset is stringified once
 * per query name; later subscribers of that name get the same string.
 */
const SYNCED_FRAME = '{"kind":"synced"}';

export function encodeStreamMessage(message: StreamMessage): string {
  if (message.kind === "synced") return SYNCED_FRAME;
  const shared = sharedBody.get(message);
  if (!shared || (message.kind !== "diff" && message.kind !== "reset")) return JSON.stringify(message);
  const hit = shared.encoded.get(message.query);
  if (hit) return hit;
  const stamp = message.stamp !== undefined ? `,"stamp":${message.stamp}` : "";
  const text = `{"kind":"${message.kind}","query":${JSON.stringify(message.query)},"version":${message.version}${stamp},${shared.body}}`;
  shared.encoded.set(message.query, text);
  return text;
}

function diffTriples(prev: Map<string, Triple>, next: Map<string, Triple>): Delta {
  const removed: Triple[] = [];
  const added: Triple[] = [];
  for (const [key, triple] of prev) if (!next.has(key)) removed.push(triple);
  for (const [key, triple] of next) if (!prev.has(key)) added.push(triple);
  return { added, removed };
}

/**
 * True when `actor` may see this subject. No rules means the entity is
 * public — a `User`, a `Team`. Several rules are OR. `via` is one index
 * lookup on the link entity, so a new member shows up on the next evaluation
 * without the target row changing.
 */
export function accessAllows(
  store: Readable,
  flat: Schema,
  entity: EntityDef,
  actor: Id,
  subject: Id,
): boolean {
  const rules = modelAccess(entity);
  if (!rules || rules.length === 0) return true;
  if (store.match([subject, undefined, undefined]).length === 0) return false;
  const row = materializeRow(store, flat, entity, subject);
  return rules.some((rule) => ruleMatches(store, actor, row, rule));
}

function materializeRow(store: Readable, flat: Schema, entity: EntityDef, subject: Id): SyncRow {
  const selection: RuntimeSelection = {};
  for (const [field] of eachField(entity)) selection[predicateOf(entity, field)] = true;
  return materializeEntity(store, flat, subject, selection) as SyncRow;
}

function ruleMatches(store: Readable, actor: Id, row: SyncRow, rule: AccessRule): boolean {
  if (!matchesWhen(row, rule.when)) return false;
  if (rule.kind === "me") return actorHolds(row[rule.field], actor);
  const key = row[rule.field];
  if (key === undefined || !rule.link || !rule.keyField || !rule.userField) return false;
  const values = Array.isArray(key) ? key : [key];
  const keyPredicate = predicateOf(rule.link, rule.keyField);
  const userPredicate = predicateOf(rule.link, rule.userField);
  for (const value of values) {
    if (!isValue(value)) continue;
    for (const [link] of store.match([undefined, keyPredicate, value])) {
      for (const triple of store.match([link, userPredicate, undefined])) {
        if (actorHolds(triple[2], actor)) return true;
      }
    }
  }
  return false;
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

/** True when any relevance rule holds. No rules means the row is always relevant. */
function isRelevant(row: SyncRow, rules: readonly RelevanceRule[] | undefined, now: number): boolean {
  if (!rules || rules.length === 0) return true;
  return rules.some((rule) => {
    if (rule.kind === "while") return rule.values.some((value) => holds(row[rule.field], value));
    const at = row[rule.field];
    return typeof at === "number" && at >= now - rule.ms;
  });
}

function valueMatches(field: Field, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const types = Array.isArray(field.type) ? field.type : [field.type];
  if (types.includes("string") && typeof value === "string") return true;
  if (types.includes("number") && typeof value === "number" && Number.isFinite(value)) return true;
  if (types.includes("boolean") && typeof value === "boolean") return true;
  if (types.includes("ref") && isRefValue(value)) return true;
  if (types.includes("object") && typeof value === "object" && !isRefValue(value)) return true;
  return false;
}

function holds(actual: unknown, expected: Value): boolean {
  if (Array.isArray(actual)) return actual.some((value) => holds(value, expected));
  if (isRef(expected)) return isRefValue(actual) && actual.id === expected.id;
  return actual === expected;
}

function actorHolds(actual: unknown, actor: Id): boolean {
  if (typeof actual === "string") return actual === actor;
  if (Array.isArray(actual)) return actual.some((value) => actorHolds(value, actor));
  if (isRefValue(actual)) return actual.id === actor;
  return false;
}

function isRefValue(value: unknown): value is { id: string } {
  return isValue(value) && isRef(value);
}

function isValue(value: unknown): value is Value {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    (typeof value === "object" && value !== null)
  );
}

function matchWhere(store: Readable, entity: EntityDef, wheres: readonly WhereClause[], now: number): Id[] {
  const name = entityName(entity);
  const equality = wheres.filter(
    (where): where is Exclude<WhereClause, { field: string; withinMs: number }> => !("withinMs" in where),
  );
  const windows = wheres.filter((where): where is { field: string; withinMs: number } => "withinMs" in where);
  const everyInstance = (): Id[] => {
    const ids = new Set<Id>();
    const fields = eachField(entity);
    const required = fields.filter(([, builder]) => !builder.field.multiple && !builder.field.optional);
    const seeds = required.length > 0 ? [required[0]!] : fields;
    for (const [field] of seeds) {
      for (const [subject] of store.match([undefined, predicateOf(entity, field), undefined])) {
        if (subjectEntityName(subject) === name) ids.add(subject);
      }
    }
    return [...ids];
  };
  let ids: Id[];
  if (equality.length === 0) ids = everyInstance();
  else {
    let found: Set<Id> | undefined;
    for (const where of equality) {
      const predicate = predicateOf(entity, where.field);
      const values = "anyOf" in where ? where.anyOf : [where.value];
      const hits = new Set<Id>();
      for (const value of values) {
        for (const [subject] of store.match([undefined, predicate, value])) {
          if (subjectEntityName(subject) === name) hits.add(subject);
        }
      }
      if (!found) found = hits;
      else for (const id of [...found]) if (!hits.has(id)) found.delete(id);
    }
    ids = [...(found ?? [])];
  }
  if (windows.length === 0) return ids;
  return ids.filter((id) =>
    windows.every((where) => {
      const predicate = predicateOf(entity, where.field);
      return store
        .match([id, predicate, undefined])
        .some((triple) => typeof triple[2] === "number" && triple[2] >= now - where.withinMs);
    }),
  );
}

function orderRoots(store: Readable, spec: AcceptedQuery, roots: Id[]): Id[] {
  const sorted = [...roots];
  if (spec.order) {
    const predicate = predicateOf(spec.entity, spec.order.field);
    const sign = spec.order.direction === "desc" ? -1 : 1;
    const values = new Map<Id, Value | undefined>();
    for (const id of sorted) values.set(id, store.match([id, predicate, undefined])[0]?.[2]);
    sorted.sort((a, b) => {
      const va = values.get(a);
      const vb = values.get(b);
      const base =
        va !== undefined && vb !== undefined ? sign * compareValues(va, vb) : compareValues(va, vb);
      if (base !== 0) return base;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  } else {
    sorted.sort();
  }
  return sorted;
}

function compareValues(a: Value | undefined, b: Value | undefined): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isRef(a) && isRef(b)) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return 0;
}
