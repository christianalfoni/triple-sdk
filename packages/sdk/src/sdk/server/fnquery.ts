/**
 * SPEC §6.11 — server side of function queries.
 *
 * The registry is the only thing that can run. A request is `{ hash, args }`;
 * an unknown hash is an error. There is no path that evaluates a string.
 *
 * Watches with the same hash, the same args, and the same access class share
 * one execution. The class is what the rules read: `where({ field: me })`
 * binds the actor, a `pick` binds the link keys — the teams they belong to.
 * A function that reads `me` from its context is also keyed by the caller.
 *
 * A commit probes the topic index by hash: (E), (E, A), (A, V), (Model, A),
 * and — only for that attribute — the sorted ranges. One write re-runs each
 * matching execution once. The new result is sent only when it changed.
 */

import type { InspectEvent, InspectState } from "./inspect.ts";
import type { Guard } from "./guard.ts";
import { accessAllows, accessGrants, type PerCallerNote } from "../shared/access.ts";
import { isAuthPredicate, isAuthSubject } from "../shared/auth.ts";
import { FieldBuilder, collectionName, isMany, manyTarget, refTarget, subjectEntityName, type BuiltSchema } from "../shared/schema.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import type { FnRequestMessage, FnResultMessage, FnUnwatchMessage, FnUpdateMessage } from "../shared/protocol.ts";
import type { Delta, Id, Readable, Triple } from "../shared/types.ts";
import { encodeValue, tripleKey } from "../shared/value.ts";
import { profileAdd, profileCount, profileOn } from "../shared/profile.ts";
import { tracePhase, tracing } from "./writetrace.ts";
import {
  FnQueryError,
  KEY_ALL,
  argsKey,
  assertJsonArgs,
  coveredKeys,
  defaultFnLimits,
  encodedInRange,
  executeFunctionQuery,
  collectionsNamed,
  executionKey,
  hashResult,
  resultSplice,
  perCallerModels,
  reachesPerCaller,
  setReachedModels,
  parseWireHash,
  keyAV,
  keyAVA,
  keyE,
  keyEA,
  keyMA,
  type FindCache,
  recordingReadable,
  writeChanges,
  type RangeKey,
  type ExecutedQuery,
  type FnLimits,
  type AnyFunctionQuery,
  type QueryRegistry,
  type SealedReadSet,
} from "../shared/fnquery.ts";

export type FnServer = {
  readonly storage: StorageAdapter;
  /** Every access check the server makes. Absent when the app has no rules. */
  readonly guard?: Guard;
  readonly built: BuiltSchema;
  readonly acceptedSchemas: ReadonlySet<string>;
  /** Commit any writes that arrived while a re-run was in progress. */
  flushPending?: () => void;
  readonly auth: {
    actors(authId: string): readonly string[];
    reload(authId: string): void;
  };
};

/**
 * Delivers one update to one connection. `whole`, when given, builds the same
 * update as a whole result; a transport that has to drop earlier updates for
 * a slow connection sends that instead of a patch whose base was dropped.
 */
type Send = (message: FnUpdateMessage, encoded?: string, whole?: () => { message: FnUpdateMessage; encoded: string }) => void;

type Exec = {
  id: string;
  hash: string;
  args: Record<string, unknown>;
  argsKey: string;
  accessKey: string;
  query: AnyFunctionQuery;
  pointKeys: string[];
  ranges: SealedReadSet["ranges"];
  /** The run's keys before widening, when it widened and they were few enough to ship. */
  exact?: readonly string[];
  result: unknown;
  resultJson: string;
  /** Each row's canonical JSON when the result is an array, so the next re-run can send just the changed rows. */
  elements?: string[];
  triples: Triple[];
  version: number;
  /**
   * Recent versions, oldest first, each with what changed since the one
   * before, so a cursor still in the window gets a diff. Changes, not copies:
   * a full triple set per version lived for 8 writes and was the biggest
   * source of memory the collector had to promote and then reclaim.
   */
  history: { version: number; added: Triple[]; removed: Triple[] }[];
  widened: boolean;
  cache: FindCache;
  actors: Map<Id, number>;
  /**
   * Shared because the run never needed a per-caller role, though the query
   * can reach rows where one decides. A re-run that needs one splits it into
   * one run per caller (`#split`).
   */
  mayNeedCaller?: true;
  /** Full reset for a fresh watch. Reused until the execution changes. */
  snapshot?: { message: FnResultMessage; bytes: number };
};

const emptyRegistry: QueryRegistry = { get: () => undefined };

/** The longest stretch, in ms, that query runs hold the event loop before letting I/O and timers in. */
const SLICE_MS = 8;

/** How many re-runs in a row go ahead of waiting first runs before one first run gets a turn. */
const UPDATE_STREAK = 8;

export class FunctionQueryHost {
  readonly stats = { runs: 0, matched: 0, delivered: 0, bytes: 0 };
  readonly #limits: FnLimits;
  readonly #registry: QueryRegistry;
  readonly #execs = new Map<string, Exec>();
  /** One in-flight run per execution. Later watchers attach to it instead of starting another. */
  readonly #starting = new Map<string, Promise<Exec>>();
  readonly #byKey = new Map<string, Set<Exec>>();
  readonly #ranges = new Map<string, { exec: Exec; range: RangeKey }[]>();
  readonly #sends = new Map<Id, Set<Send>>();
  readonly #latest = new Map<string, FnUpdateMessage>();
  #inflight = 0;
  #idleResolve: (() => void) | undefined;
  /** actor → the grants last computed for them, and the reads that grant depends on. */
  readonly #grants = new Map<Id, { key: string; deps: SealedReadSet }>();
  /** Grant deps indexed like executions, so a status write does not scan every actor. */
  readonly #grantByKey = new Map<string, Set<Id>>();
  /** Grants with a range dep. Access classes don't use ranges; this is the fallback. */
  readonly #grantRanges = new Set<Id>();
  /** Executions built while reseating an actor. The write that moved them must not run them twice. */
  readonly #fresh = new Set<Exec>();
  readonly #subs = new Map<Id, Map<string, { query: AnyFunctionQuery; args: Record<string, unknown>; argsKey: string; count: number }>>();

  constructor(
    private readonly server: FnServer,
    registry?: QueryRegistry,
    limits?: Partial<FnLimits>,
  ) {
    this.#registry = registry ?? emptyRegistry;
    this.#limits = { ...defaultFnLimits, ...limits };
  }

  resetStats(): void {
    this.stats.runs = 0;
    this.stats.matched = 0;
    this.stats.delivered = 0;
    this.stats.bytes = 0;
  }

  /** Resolves when every re-run scheduled by the writes so far has finished. */
  idle(): Promise<void> {
    if (this.#inflight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const previous = this.#idleResolve;
      this.#idleResolve = () => {
        previous?.();
        resolve();
      };
    });
  }

  /** Set by the server when it was given `inspect`. */
  inspect: ((event: InspectEvent) => void) | undefined;

  /** A number per connection, for tools, in the order the server first saw it. */
  readonly #connectionIds = new WeakMap<Send, number>();
  #nextConnection = 1;

  #connectionId(send: Send): number {
    let id = this.#connectionIds.get(send);
    if (id === undefined) this.#connectionIds.set(send, (id = this.#nextConnection++));
    return id;
  }

  /** Live executions and connections, for `TripleServer.inspectState()`. */
  inspectState(): Omit<InspectState, "version" | "triples"> {
    const executions = [...this.#execs.values()].map((exec) => ({
      id: exec.id,
      hash: exec.hash,
      args: exec.args,
      accessKey: exec.accessKey,
      actors: Object.fromEntries(exec.actors),
      keys: [...exec.pointKeys],
      ranges: exec.ranges.map((range) => ({ ...range })),
      widened: exec.widened,
      version: exec.version,
      resultBytes: exec.resultJson.length,
      result: exec.result,
    }));
    const connections = [];
    for (const [actor, sends] of this.#sends) {
      for (const send of sends) {
        connections.push({
          id: this.#connectionId(send),
          actor,
          watching: Object.fromEntries(this.#watching.get(send) ?? []),
          patches: this.#patchable.has(send),
        });
      }
    }
    return { executions, connections };
  }

  attach(actor: Id, send: Send): void {
    this.inspect?.({ type: "connect", connection: this.#connectionId(send), actor });
    let sends = this.#sends.get(actor);
    if (!sends) this.#sends.set(actor, (sends = new Set()));
    sends.add(send);
    const prefix = `${actor}\u0000`;
    for (const [key, message] of this.#latest) {
      if (!key.startsWith(prefix)) continue;
      send(message);
      this.#latest.delete(key);
    }
  }

  /**
   * A connection closed. Its watches are released as if it had unwatched each
   * one: a client that just goes away (a closed tab, a dropped network) sends
   * no unwatch, and its executions used to stay cached for good.
   */
  detach(actor: Id, send: Send): void {
    this.inspect?.({ type: "disconnect", connection: this.#connectionId(send), actor });
    const sends = this.#sends.get(actor);
    if (sends) {
      sends.delete(send);
      if (sends.size === 0) this.#sends.delete(actor);
    }
    const watched = this.#watching.get(send);
    if (!watched) return;
    this.#watching.delete(send);
    for (const [subKey, count] of watched) this.#drop(actor, subKey, count);
  }

  async run(message: FnRequestMessage, actor: Id): Promise<FnResultMessage> {
    const { query, args, argsKey: key, accessKey } = this.#parse(message, actor);
    const existing = this.#lookup(query, key, accessKey, actor);
    if (existing) return this.#result(existing);
    const out = await this.#execute(query, args, actor);
    return this.#resultFrom(query.hash, key, this.server.storage.version, out);
  }

  /**
   * Which queries each connection watches, by query hash and args, counted.
   * Updates go to an actor's connections that watch the query: one person on
   * three tabs is one actor, and each tab used to receive every other tab's
   * updates. A connection that never registers (`via` absent) still gets all
   * of its actor's updates.
   */
  readonly #watching = new WeakMap<Send, Map<string, number>>();

  /** Connections whose client said it applies row patches. The rest get whole results. */
  readonly #patchable = new WeakSet<Send>();

  async watch(message: FnRequestMessage, actor: Id, via?: Send): Promise<FnResultMessage> {
    const { query, args, argsKey: argsKeyValue, accessKey } = this.#parse(message, actor);
    let subs = this.#subs.get(actor);
    if (!subs) this.#subs.set(actor, (subs = new Map()));
    const subKey = `${query.hash}\u0000${argsKeyValue}`;
    if (via && message.patches) this.#patchable.add(via);
    if (via) {
      let watched = this.#watching.get(via);
      if (!watched) this.#watching.set(via, (watched = new Map()));
      watched.set(subKey, (watched.get(subKey) ?? 0) + 1);
      this.inspect?.({ type: "watch", connection: this.#connectionId(via), actor, hash: query.hash, argsKey: argsKeyValue });
    }
    const sub = subs.get(subKey);
    const resuming = message.resume === true && sub !== undefined;
    if (resuming) {
      const existing = this.#lookup(query, argsKeyValue, accessKey, actor);
      if (existing) return this.#account(this.#syncReply(existing, message.since));
    }
    if (!resuming) {
      if (sub) sub.count++;
      else subs.set(subKey, { query, args, argsKey: argsKeyValue, count: 1 });
    }
    const add = resuming ? sub!.count : 1;
    // A settled execution already has its frame. Building the reply here skips
    // the extra promise `#ensure` would allocate around a value it already has.
    const settled = this.#lookup(query, argsKeyValue, accessKey, actor);
    if (settled) {
      settled.actors.set(actor, (settled.actors.get(actor) ?? 0) + add);
      return this.#handoff(settled, message.since);
    }
    const exec = await this.#ensure(query, args, argsKeyValue, accessKey, actor, add);
    return this.#handoff(exec, message.since);
  }

  unwatch(message: FnUnwatchMessage, actor: Id, via?: Send): void {
    this.#checkSchema(message.schema);
    const parsed = parseWireHash(message.hash);
    if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) return;
    const args = assertJsonArgs(message.args);
    const query = this.#registry.get(parsed.ast);
    if (!query) return;
    const subKey = `${query.hash}\u0000${argsKey(args)}`;
    const watched = via ? this.#watching.get(via) : undefined;
    if (watched?.has(subKey)) {
      const left = watched.get(subKey)! - 1;
      if (left > 0) watched.set(subKey, left);
      else watched.delete(subKey);
      this.inspect?.({ type: "unwatch", connection: this.#connectionId(via!), actor, hash: query.hash, argsKey: argsKey(args) });
    }
    this.#drop(actor, subKey, 1);
  }

  /** Release `count` of an actor's watches of one query, and its execution when none are left. */
  #drop(actor: Id, subKey: string, count: number): void {
    const subs = this.#subs.get(actor);
    const sub = subs?.get(subKey);
    if (!subs || !sub) return;
    const accessKey = this.#grants.get(actor)?.key ?? this.#computeGrants(actor).key;
    const taken = Math.min(count, sub.count);
    sub.count -= taken;
    if (sub.count <= 0) subs.delete(subKey);
    this.#release(actor, sub, accessKey, taken);
    if (subs.size === 0) {
      this.#subs.delete(actor);
      this.#dropGrant(actor);
    }
  }

  /**
   * After a commit. No-op replaces (old value == new value) match nothing.
   * Each overlapping execution re-runs once, shared across its subscribers.
   *
   * `deferAfterWrite` runs that after the commit ack has been written. `idle()`
   * still waits for it. The hold is taken now so a caller that awaits `idle()`
   * on the ack does not observe an empty in-flight set before the turn runs.
   */
  /** Count a re-run that has not been started yet, so `idle()` waits for it. */
  hold(): void {
    this.#inflight++;
  }

  /** Drop a hold taken before the re-run was queued. Does not finish `idle()`. */
  unhold(): void {
    this.#inflight--;
  }

  deferAfterWrite(delta: Delta, version: number): void {
    this.hold();
    setImmediate(() => {
      this.unhold();
      this.afterWrite(delta, version);
    });
  }

  afterWrite(delta: Delta, version: number): void {
    this.#inflight++;
    void this.#afterWrite(delta, version).finally(() => {
      this.#inflight--;
      if (this.#inflight === 0) {
        const resolve = this.#idleResolve;
        this.#idleResolve = undefined;
        resolve?.();
      }
    });
  }

  async #afterWrite(delta: Delta, version: number): Promise<void> {
    const profiling = profileOn();
    const authIds = new Set<string>();
    for (const triple of [...delta.added, ...delta.removed]) {
      if (isAuthSubject(triple[0]) || isAuthPredicate(triple[1])) authIds.add(triple[0]);
    }
    if (authIds.size > 0) {
      for (const id of authIds) this.server.auth.reload(id);
      await this.#refreshAuth([...authIds]);
    }
    const movedAt = profiling ? performance.now() : 0;
    await this.#moveClasses(delta);
    if (profiling) profileAdd("moveClasses", performance.now() - movedAt);
    const affectedAt = profiling ? performance.now() : 0;
    const matchedAt = this.inspect ? performance.now() : 0;
    const execs = [...this.#affected(delta)].filter((exec) => !this.#fresh.delete(exec));
    this.inspect?.({ type: "match", version, woke: execs.map((exec) => exec.id), live: this.#execs.size, ms: performance.now() - matchedAt });
    if (profiling) {
      profileAdd("affected", performance.now() - affectedAt);
      profileCount("affectedN", execs.length);
    }
    this.#fresh.clear();
    this.stats.matched += execs.length;
    tracePhase("rerunN", execs.length);
    // Acks already left, and the next poll already ran. Walk every affected
    // query once for the whole burst. Yielding per query made each subscriber
    // wait out the queries ahead of it.
    this.server.flushPending?.();
    for (const exec of execs) {
      const started = performance.now();
      await this.#rerun(exec, version, delta);
      tracePhase("rerun", performance.now() - started);
    }
  }

  /** An auth write changes what `auth` is. Re-run every query on those connections. */
  async #refreshAuth(ids: readonly string[]): Promise<void> {
    const actors = new Set<string>();
    for (const id of ids) for (const actor of this.server.auth.actors(id)) actors.add(actor);
    for (const actor of actors) {
      const previous = this.#grants.get(actor);
      if (!previous) continue;
      const next = this.#computeGrants(actor);
      if (next.key === previous.key) {
        this.#setGrant(actor, next);
        const subs = this.#subs.get(actor);
        if (!subs) continue;
        for (const sub of subs.values()) {
          const exec = this.#lookup(sub.query, sub.argsKey, next.key, actor);
          if (exec) await this.#rerun(exec, this.server.storage.version, { added: [], removed: [] });
        }
        continue;
      }
      this.#setGrant(actor, next);
      await this.#reseat(actor, previous.key, next.key);
    }
  }

  /**
   * A membership write changes who an actor is. Move their watches onto the new class.
   * The seed commit is deferred until subscribers have registered grants, so this
   * runs once against every connected actor. The delta is grouped once; each
   * actor is then a hash lookup, not another walk of the commit.
   */
  async #moveClasses(delta: Delta): Promise<void> {
    const changes = writeChanges(delta);
    if (changes.length === 0) return;
    const actors = this.#grantCandidates(changes);
    for (const actor of this.#grantRanges) {
      if (actors.has(actor)) continue;
      const grant = this.#grants.get(actor);
      if (grant && this.#rangesHit(grant.deps, changes)) actors.add(actor);
    }
    const moved: { actor: Id; next: { key: string; deps: SealedReadSet } }[] = [];
    for (const actor of actors) {
      const grant = this.#grants.get(actor);
      if (!grant) continue;
      if (grant.deps.keys.size === 0 && grant.deps.ranges.length === 0) continue;
      const next = this.#computeGrants(actor);
      if (next.key === grant.key) {
        this.#setGrant(actor, next);
        continue;
      }
      moved.push({ actor, next });
    }
    for (const { actor, next } of moved) {
      const previous = this.#grants.get(actor);
      this.#setGrant(actor, next);
      if (previous) await this.#reseat(actor, previous.key, next.key);
    }
  }

  #rangesHit(read: SealedReadSet, changes: ReturnType<typeof writeChanges>): boolean {
    for (const change of changes) {
      for (const range of read.ranges) {
        if (range.predicate !== change.attribute) continue;
        if (change.values.some((value) => encodedInRange(value, range))) return true;
      }
    }
    return false;
  }

  /** Actors whose grant deps share a point key with this write. Ranges are separate. */
  #grantCandidates(changes: ReturnType<typeof writeChanges>): Set<Id> {
    const out = new Set<Id>();
    const add = (key: string) => {
      const actors = this.#grantByKey.get(key);
      if (!actors) return;
      for (const actor of actors) out.add(actor);
    };
    for (const change of changes) {
      add(KEY_ALL);
      add(keyE(change.entity));
      add(keyEA(change.entity, change.attribute));
      add(keyMA(change.attribute));
      for (const value of change.values) add(keyAV(change.attribute, value));
    }
    return out;
  }

  #setGrant(actor: Id, grant: { key: string; deps: SealedReadSet }): void {
    this.#dropGrant(actor);
    this.#grants.set(actor, grant);
    for (const key of grant.deps.keys) {
      let actors = this.#grantByKey.get(key);
      if (!actors) this.#grantByKey.set(key, (actors = new Set()));
      actors.add(actor);
    }
    if (grant.deps.ranges.length > 0) this.#grantRanges.add(actor);
  }

  #dropGrant(actor: Id): void {
    const grant = this.#grants.get(actor);
    if (!grant) return;
    for (const key of grant.deps.keys) {
      const actors = this.#grantByKey.get(key);
      if (!actors) continue;
      actors.delete(actor);
      if (actors.size === 0) this.#grantByKey.delete(key);
    }
    this.#grantRanges.delete(actor);
    this.#grants.delete(actor);
  }

  async #reseat(actor: Id, from: string, to: string): Promise<void> {
    const subs = this.#subs.get(actor);
    if (!subs) return;
    for (const sub of subs.values()) {
      this.#release(actor, sub, from, sub.count);
      const existed = this.#lookup(sub.query, sub.argsKey, to, actor) !== undefined;
      const exec = await this.#ensure(sub.query, sub.args, sub.argsKey, to, actor, sub.count);
      if (!existed) this.#fresh.add(exec);
      this.#deliver(actor, exec, resetMessage(exec));
    }
  }

  /**
   * A shared run whose re-run needed a per-caller role: someone with this
   * access key may now see something another may not. Each caller gets a run
   * of their own and their whole result. Rare: a row that only its owner may
   * see, or an owner-only field, came into a query that had none.
   */
  async #split(exec: Exec, version: number): Promise<void> {
    this.#unindex(exec);
    this.#execs.delete(exec.id);
    const actors = [...exec.actors];
    exec.actors.clear();
    this.inspect?.({ type: "split", version, execution: exec.id, hash: exec.hash, actors: actors.map(([actor]) => actor) });
    for (const [actor, count] of actors) {
      this.#latest.delete(`${actor}\u0000${exec.id}`);
      const own = await this.#ensure(exec.query, exec.args, exec.argsKey, exec.accessKey, actor, count);
      this.#deliver(actor, own, resetMessage(own));
    }
  }

  async #rerun(exec: Exec, version: number, delta: Delta): Promise<void> {
    // Released, or split, while this re-run waited its turn.
    if (this.#execs.get(exec.id) !== exec) return;
    this.stats.runs++;
    const rerunAt = this.inspect ? performance.now() : 0;
    const profiling = profileOn();
    const actor = actorFrom(exec);
    const written = new Map<string, Set<string>>();
    for (const change of writeChanges(delta)) {
      let predicates = written.get(change.entity);
      if (!predicates) written.set(change.entity, (predicates = new Set()));
      predicates.add(change.attribute);
    }
    const executedAt = profiling ? performance.now() : 0;
    const out = await this.#execute(exec.query, exec.args, actor, exec.cache, written);
    if (profiling) profileAdd("execute", performance.now() - executedAt);
    if (exec.mayNeedCaller && out.perCaller) {
      await this.#split(exec, version);
      return;
    }
    const diffedAt = profiling ? performance.now() : 0;
    this.#unindex(exec);
    exec.pointKeys = [...out.read.keys];
    exec.ranges = out.read.ranges;
    exec.widened = out.read.widened;
    if (out.read.exact) exec.exact = out.read.exact;
    else delete exec.exact;
    const resultChanged = out.resultJson !== exec.resultJson;
    const previousJson = exec.resultJson;
    const previousElements = exec.elements;
    // The exact difference, once: whether the facts changed, and what to send.
    // A sorted copy of the whole set just to compare it cost a sort per re-run.
    const diff = diffTriples(exec.triples, out.triples);
    const factsChanged = diff.added.length > 0 || diff.removed.length > 0;
    exec.result = out.result;
    exec.resultJson = out.resultJson;
    exec.elements = out.elements;
    exec.triples = out.triples;
    exec.version = version;
    exec.snapshot = undefined;
    if (factsChanged) {
      exec.history.push({ version, added: diff.added, removed: diff.removed });
      if (exec.history.length > FACT_HISTORY) exec.history.shift();
    }
    this.#index(exec);
    this.inspect?.({ type: "rerun", version, execution: exec.id, hash: exec.hash, ms: performance.now() - rerunAt, changed: resultChanged });
    if (!resultChanged && !factsChanged) {
      if (profiling) profileAdd("diffHash", performance.now() - diffedAt);
      return;
    }
    if (resultChanged) this.stats.delivered++;
    if (profiling) profileAdd("diffHash", performance.now() - diffedAt);
    const message: FnUpdateMessage = {
      kind: "fn",
      hash: exec.hash,
      argsKey: exec.argsKey,
      version,
      cursor: version,
      resultHash: hashResult(out.resultJson),
      covered: coveredKeys({ keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened }),
      ...(exec.exact ? { exact: [...exec.exact] } : {}),
      reset: false,
      ...(resultChanged ? resultChange(previousJson, previousElements, out) : {}),
      ...(factsChanged ? { added: diff.added, removed: diff.removed } : {}),
    };
    this.#deliverAll(exec, message);
  }

  #affected(delta: Delta): Set<Exec> {
    const out = new Set<Exec>();
    // Nothing is watching. A seed still walks every triple through the store,
    // and that scan holds the event loop until it finishes.
    if (this.#byKey.size === 0 && this.#ranges.size === 0) return out;
    // A row's (attribute, value) pairs, from the store and from this commit,
    // gathered once per written entity. Asking the store and walking the whole
    // commit once per changed attribute was quadratic in the commit's size.
    const pairs = new Map<Id, Set<string>>();
    const pairsOf = (entity: Id): Set<string> => {
      let found = pairs.get(entity);
      if (found) return found;
      found = new Set();
      for (const [, predicate, value] of this.server.storage.match([entity, undefined, undefined])) {
        found.add(`${predicate}\u0000${encodeValue(value)}`);
      }
      pairs.set(entity, found);
      return found;
    };
    for (const triple of [...delta.added, ...delta.removed]) {
      pairsOf(triple[0]).add(`${triple[1]}\u0000${encodeValue(triple[2])}`);
    }
    for (const change of writeChanges(delta)) {
      this.#collect(out, KEY_ALL);
      this.#collect(out, keyE(change.entity));
      this.#collect(out, keyEA(change.entity, change.attribute));
      this.#collect(out, keyMA(change.attribute));
      for (const value of change.values) this.#collect(out, keyAV(change.attribute, value));
      for (const pair of pairsOf(change.entity)) {
        const split = pair.indexOf("\u0000");
        this.#collect(out, keyAVA(pair.slice(0, split), pair.slice(split + 1), change.attribute));
      }
      const ranges = this.#ranges.get(change.attribute);
      if (!ranges) continue;
      for (const entry of ranges) {
        if (!change.values.some((value) => encodedInRange(value, entry.range))) continue;
        // A scoped range wakes only on a row that holds its scope equality.
        const scope = entry.range.scope;
        if (scope && !pairsOf(change.entity).has(`${scope.filter}\u0000${scope.value}`)) continue;
        out.add(entry.exec);
      }
    }
    return out;
  }

  #collect(out: Set<Exec>, key: string): void {
    const set = this.#byKey.get(key);
    if (!set) return;
    for (const exec of set) out.add(exec);
  }

  #index(exec: Exec): void {
    for (const key of exec.pointKeys) {
      let set = this.#byKey.get(key);
      if (!set) this.#byKey.set(key, (set = new Set()));
      set.add(exec);
    }
    for (const range of exec.ranges) {
      let list = this.#ranges.get(range.predicate);
      if (!list) this.#ranges.set(range.predicate, (list = []));
      list.push({ exec, range });
    }
  }

  #unindex(exec: Exec): void {
    for (const key of exec.pointKeys) {
      const set = this.#byKey.get(key);
      if (!set) continue;
      set.delete(exec);
      if (set.size === 0) this.#byKey.delete(key);
    }
    for (const range of exec.ranges) {
      const list = this.#ranges.get(range.predicate);
      if (!list) continue;
      const next = list.filter((entry) => entry.exec !== exec);
      if (next.length === 0) this.#ranges.delete(range.predicate);
      else this.#ranges.set(range.predicate, next);
    }
  }

  /**
   * Whether this query's runs are keyed by what the run did rather than up
   * front: it can reach a model whose read rules name a per-caller role
   * (`owner.auth`), and it does not read `auth` itself. A run that never
   * needed such a role to decide a row or field is shared.
   */
  #decidedByRun(query: AnyFunctionQuery, accessKey: string): boolean {
    return !query.readsMe && reachesPerCaller(query, accessKey);
  }

  /** The live run this caller's watch belongs to: the shared one if there is one, else their own. */
  #lookup(query: AnyFunctionQuery, argsKeyValue: string, accessKey: string, actor: Id): Exec | undefined {
    const own = this.#execs.get(executionKey(query, argsKeyValue, accessKey, actor));
    if (own || !this.#decidedByRun(query, accessKey)) return own;
    return this.#execs.get(sharedKey(query, argsKeyValue, accessKey));
  }

  async #ensure(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    argsKeyValue: string,
    accessKey: string,
    actor: Id,
    add: number,
  ): Promise<Exec> {
    const id = executionKey(query, argsKeyValue, accessKey, actor);
    const shared = this.#decidedByRun(query, accessKey) ? sharedKey(query, argsKeyValue, accessKey) : undefined;
    for (;;) {
      const existing = this.#lookup(query, argsKeyValue, accessKey, actor);
      if (existing) {
        existing.actors.set(actor, (existing.actors.get(actor) ?? 0) + add);
        return existing;
      }
      // A first run decided by the run is in flight under the shared key until
      // it knows. If it turns out to be someone else's own run, look again.
      const flight = this.#starting.get(id) ?? (shared ? this.#starting.get(shared) : undefined);
      if (!flight) break;
      const exec = await flight;
      if (exec.id === id || exec.id === shared) {
        exec.actors.set(actor, (exec.actors.get(actor) ?? 0) + add);
        return exec;
      }
    }
    const flightId = shared ?? id;
    const started = this.#start(flightId, query, args, accessKey, actor, add, { lists: new Map(), rows: new Map() });
    this.#starting.set(flightId, started);
    return started;
  }

  async #start(
    id: string,
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    accessKey: string,
    actor: Id,
    add: number,
    cache: FindCache,
  ): Promise<Exec> {
    try {
      const out = await this.#execute(query, args, actor, cache);
      const raced = this.#lookup(query, argsKey(args), accessKey, actor);
      if (raced) {
        raced.actors.set(actor, (raced.actors.get(actor) ?? 0) + add);
        return raced;
      }
      const decided = this.#decidedByRun(query, accessKey);
      const key = decided && out.perCaller ? executionKey(query, argsKey(args), accessKey, actor) : id;
      const exec = this.#adopt(key, query, args, accessKey, actor, out, add, cache);
      if (decided && !out.perCaller) exec.mayNeedCaller = true;
      this.#index(exec);
      return exec;
    } finally {
      this.#starting.delete(id);
    }
  }

  #release(
    actor: Id,
    sub: { query: AnyFunctionQuery; argsKey: string },
    accessKey: string,
    count: number,
  ): void {
    const exec = this.#lookup(sub.query, sub.argsKey, accessKey, actor);
    if (!exec) return;
    const id = exec.id;
    const next = (exec.actors.get(actor) ?? 0) - count;
    if (next > 0) {
      exec.actors.set(actor, next);
      return;
    }
    exec.actors.delete(actor);
    this.#latest.delete(`${actor}\u0000${exec.id}`);
    if (exec.actors.size === 0) {
      this.#unindex(exec);
      this.#execs.delete(id);
    }
  }

  #adopt(
    id: string,
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    accessKey: string,
    actor: Id,
    out: ExecutedQuery,
    count = 1,
    cache: FindCache = { lists: new Map(), rows: new Map() },
  ): Exec {
    const exec: Exec = {
      id,
      hash: query.hash,
      args,
      argsKey: argsKey(args),
      accessKey,
      query,
      pointKeys: [...out.read.keys],
      ranges: out.read.ranges,
      ...(out.read.exact ? { exact: out.read.exact } : {}),
      result: out.result,
      resultJson: out.resultJson,
      ...(out.elements ? { elements: out.elements } : {}),
      triples: out.triples,
      version: this.server.storage.version,
      history: [{ version: this.server.storage.version, added: [], removed: [] }],
      widened: out.read.widened,
      cache,
      actors: new Map([[actor, count]]),
    };
    this.#execs.set(id, exec);
    return exec;
  }

  /**
   * When the current busy stretch began, or undefined once the event loop has
   * turned over since. A query run never waits on I/O (SQLite here is
   * synchronous), so runs started together finish as one block of microtasks:
   * 200 clients connecting made 100 to 200 ms blocks, and every write and
   * update waited behind them.
   */
  #busySince: number | undefined;

  /**
   * Query runs take turns. With a synchronous store, runs started together
   * gain nothing from interleaving, and interleaved they all pass the slice
   * check before any of them has done work. One at a time, each run checks
   * the budget when it is actually about to start.
   *
   * Two lanes. A re-run after a write keeps a screen that is already open
   * current, so it goes ahead of a first run for a new watch: during a burst
   * of connections, existing screens no longer wait behind every newcomer's
   * first load. Every UPDATE_STREAK updates in a row let one first run
   * through, so new watches still get served under a stream of writes.
   */
  #lanes: { update: (() => void)[]; first: (() => void)[] } = { update: [], first: [] };
  #running = false;
  #streak = 0;

  #next(): void {
    if (this.#running) return;
    const lanes = this.#lanes;
    const takeFirst = lanes.first.length > 0 && (lanes.update.length === 0 || this.#streak >= UPDATE_STREAK);
    const start = takeFirst ? lanes.first.shift() : lanes.update.shift();
    if (!start) return;
    this.#streak = takeFirst ? 0 : this.#streak + 1;
    this.#running = true;
    start();
  }

  /** Settles when the commits now flushing are on disk; no query run starts before. */
  #barrier: Promise<void> | undefined;

  /**
   * Hold query runs until `durable` settles. A run started before would read
   * commits that are not on disk yet, and could send them.
   */
  waitFor(durable: Promise<void>): void {
    const barrier: Promise<void> = durable.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      if (this.#barrier === barrier) this.#barrier = undefined;
    });
    this.#barrier = barrier;
  }

  async #inTurn<T>(run: () => Promise<T>, lane: "update" | "first"): Promise<T> {
    await new Promise<void>((start) => {
      this.#lanes[lane].push(start);
      this.#next();
    });
    try {
      while (this.#barrier) await this.#barrier;
      await this.#slice();
      const began = performance.now();
      const cpu = tracing() ? process.cpuUsage() : undefined;
      try {
        return await run();
      } finally {
        // A run never waits on I/O, so this is one uninterrupted block.
        const used = cpu ? process.cpuUsage(cpu) : undefined;
        tracePhase("run", performance.now() - began, used ? (used.user + used.system) / 1000 : undefined);
      }
    } finally {
      this.#running = false;
      this.#next();
    }
  }

  /** Yield to the event loop once a busy stretch passes the slice budget. */
  async #slice(): Promise<void> {
    const now = performance.now();
    if (this.#busySince === undefined) {
      this.#busySince = now;
      setImmediate(() => (this.#busySince = undefined));
      return;
    }
    if (now - this.#busySince < SLICE_MS) return;
    // Two hops. A single setImmediate from a run that ended in the poll phase
    // resumes in the check phase of the same loop turn, before timers and
    // before the next poll for I/O, so two runs still made one stall. The
    // second hop lands a full turn later, after both.
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    if (this.#busySince === undefined) {
      this.#busySince = performance.now();
      setImmediate(() => (this.#busySince = undefined));
    }
  }

  async #execute(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    actor: Id,
    cache?: FindCache,
    written?: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<RunOutcome> {
    let out: ExecutedQuery | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      let version = 0;
      const note: PerCallerNote = { perCaller: false };
      // A run with `written` is a re-run after a write, for a watch already open.
      out = await this.#inTurn(() => {
        version = this.server.storage.version;
        return executeFunctionQuery({
          query,
          args,
          store: this.server.storage,
          schema: this.server.built,
          limits: this.#limits,
          widen: true,
          access: (log) => this.#access(log, actor, query, note),
          actor,
          cache,
          written,
          shared: !query.readsMe,
        });
      }, written !== undefined ? "update" : "first");
      if (this.server.storage.version === version) return Object.assign(out, { perCaller: note.perCaller });
    }
    throw new FnQueryError(
      "failed",
      `Function query "${query.hash}" did not settle; writes landed while it ran.`,
    );
  }

  #access(log: Parameters<typeof recordingReadable>[1], actor: Id, query?: AnyFunctionQuery, note?: PerCallerNote) {
    const recording: Readable = recordingReadable(this.server.storage, log);
    // A run shared between callers must not meet a row whose read rules answer
    // per caller: the source reading said it could not, so if it does, the
    // run fails instead of answering for everyone.
    const accessKey = this.#grants.get(actor)?.key ?? "";
    const forbidden =
      query && !query.readsMe && !reachesPerCaller(query, accessKey) ? new Set(perCallerModels(accessKey)) : undefined;
    // Only a run whose key waits on its verdict pays for the shared check.
    const noting = note && query && this.#decidedByRun(query, accessKey) ? note : undefined;
    return {
      actor,
      ...(noting ? { note: noting } : {}),
      canSee: (subject: Id) => {
        const name = subjectEntityName(subject);
        if (forbidden?.has(name)) {
          throw new FnQueryError(
            "failed",
            `Function query "${query!.hash}" reached ${name}, whose read rules answer per caller, in a run shared between callers.`,
          );
        }
        const entity = this.server.built.entities[name];
        if (!entity) return false;
        return accessAllows(recording, entity, actor, subject, noting);
      },
    };
  }

  #parse(message: FnRequestMessage, actor: Id) {
    this.#checkSchema(message.schema);
    const args = assertJsonArgs(message.args);
    const query = this.#require(message.hash);
    const key = argsKey(args);
    const accessKey = this.#accessKey(actor);
    return { query, args, argsKey: key, accessKey, id: executionKey(query, key, accessKey, actor) };
  }

  #handoff(exec: Exec, since?: number): FnResultMessage {
    const reply = this.#syncReply(exec, since);
    const known = reply === exec.snapshot?.message ? exec.snapshot.bytes : undefined;
    return this.#account(reply, known);
  }

  #accessKey(actor: Id): string {
    const previous = this.#grants.get(actor);
    if (previous) return previous.key;
    const grant = this.#computeGrants(actor);
    this.#setGrant(actor, grant);
    return grant.key;
  }

  #computeGrants(actor: Id): { key: string; deps: SealedReadSet } {
    return accessGrants(this.server.storage, this.server.built, actor);
  }

  #require(hash: string): AnyFunctionQuery {
    const parsed = parseWireHash(hash);
    if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) {
      throw new SchemaMismatchError();
    }
    const query = this.#registry.get(parsed.ast);
    if (query) this.#reach(query);
    if (!query) {
      throw new FnQueryError(
        "unknown_query",
        `Unknown function query "${parsed.ast}". The server only runs queries registered at build time.`,
      );
    }
    return query;
  }

  /**
   * Which models this query can reach on the schema the server runs: the
   * collections its source names, and every model a ref or relation leads to
   * from those. A query that cannot reach a per-caller model shares its run.
   */
  #reach(query: AnyFunctionQuery): void {
    const built = this.server.built;
    if (this.#reachedOn.get(query) === built) return;
    this.#reachedOn.set(query, built);
    const named = collectionsNamed(query.fn);
    if (named === "all") {
      setReachedModels(query, "all");
      return;
    }
    const byCollection = new Map<string, string>();
    const byEntity = new Map<object, string>();
    for (const [name, entity] of Object.entries(built.entities)) {
      byCollection.set(collectionName(name), name);
      byEntity.set(entity, name);
    }
    const reached = new Set<string>();
    const queue: string[] = [];
    for (const collection of named) {
      const name = byCollection.get(collection);
      if (name === undefined) {
        setReachedModels(query, "all");
        return;
      }
      queue.push(name);
    }
    while (queue.length > 0) {
      const name = queue.pop()!;
      if (reached.has(name)) continue;
      reached.add(name);
      const entity = built.entities[name];
      if (!entity) continue;
      for (const builder of Object.values(entity)) {
        const target = isMany(builder) ? manyTarget(builder) : builder instanceof FieldBuilder ? refTarget(builder) : undefined;
        if (!target) continue;
        const next = byEntity.get(target);
        // A target this schema does not hold under a name: assume anything.
        if (next === undefined) {
          setReachedModels(query, "all");
          return;
        }
        queue.push(next);
      }
    }
    setReachedModels(query, reached);
  }

  readonly #reachedOn = new WeakMap<object, object>();

  #checkSchema(schema: string): void {
    if (!this.server.acceptedSchemas.has(schema)) throw new SchemaMismatchError();
  }

  #deliver(actor: Id, exec: Exec, message: FnUpdateMessage): void {
    this.#deliverAll(exec, message, actor);
  }

  /**
   * One JSON string for every subscriber of this execution. The transport
   * writes that string; it does not encode the message again per socket.
   */
  #deliverAll(exec: Exec, message: FnUpdateMessage, only?: Id): void {
    const profiling = profileOn();
    const targets: Id[] = only ? [only] : [...exec.actors.keys()];
    const subKey = `${exec.query.hash}\u0000${exec.argsKey}`;
    // A patch goes to connections that apply patches; the rest get the whole
    // result, as before.
    const whole: FnUpdateMessage | undefined = message.patch ? withoutPatch(message, exec.result) : undefined;
    const encodedFor = new Map<FnUpdateMessage, string>();
    let encodeMs = 0;
    const frame = (which: FnUpdateMessage): string => {
      const known = encodedFor.get(which);
      if (known !== undefined) return known;
      const started = performance.now();
      const text = encodeUpdate(which, exec);
      encodedFor.set(which, text);
      encodeMs += performance.now() - started;
      tracePhase("fnEncode", encodeMs);
      return text;
    };
    let callbackMs = 0;
    let callbacks = 0;
    for (const actor of targets) {
      const sends = this.#sends.get(actor);
      if (!sends || sends.size === 0) {
        this.#latest.set(`${actor}\u0000${exec.id}`, whole ?? message);
        continue;
      }
      for (const send of sends) {
        const watched = this.#watching.get(send);
        if (watched && !watched.has(subKey)) continue;
        const which = whole && !this.#patchable.has(send) ? whole : message;
        const bytes = frame(which);
        this.stats.bytes += bytes.length;
        const asWhole = whole && which !== whole ? () => ({ message: whole, encoded: frame(whole) }) : undefined;
        this.inspect?.({
          type: "deliver",
          version: message.version,
          execution: exec.id,
          hash: exec.hash,
          connection: this.#connectionId(send),
          actor,
          kind: which.patch ? "patch" : "whole",
          bytes: bytes.length,
        });
        if (profiling) {
          const started = performance.now();
          send(which, bytes, asWhole);
          callbackMs += performance.now() - started;
        } else {
          send(which, bytes, asWhole);
        }
        callbacks++;
      }
    }
    if (profiling) {
      profileAdd("fnEncode", encodeMs);
      profileAdd("fnCallbacks", callbackMs);
      profileCount("fnCallbackN", callbacks);
    }
  }

  #result(exec: Exec): FnResultMessage {
    return this.#syncReply(exec);
  }

  #syncReply(exec: Exec, since?: number): FnResultMessage {
    // Later subscribers of an execution that has not re-run get the frame the
    // first subscriber already built. Rebuilding the covered-key list here
    // copied and sorted it once per connection, then threw the copy away.
    if (since === undefined && exec.snapshot && exec.snapshot.message.version === exec.version) {
      return exec.snapshot.message;
    }
    const read = { keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened };
    const covered = coveredKeys(read);
    const base = {
      kind: "fnResult" as const,
      hash: exec.hash,
      argsKey: exec.argsKey,
      version: exec.version,
      cursor: exec.version,
      result: exec.result,
      resultHash: hashResult(exec.resultJson),
      covered,
      ...(exec.widened ? { widened: true } : {}),
      ...(exec.exact ? { exact: [...exec.exact] } : {}),
    };
    if (since === exec.version) return { ...base, reset: false, added: [], removed: [] };
    const from = since === undefined ? -1 : exec.history.findIndex((snap) => snap.version === since);
    if (from < 0) {
      if (exec.snapshot && exec.snapshot.message.version === exec.version) return exec.snapshot.message;
      const message = { ...base, reset: true as const, triples: exec.triples };
      exec.snapshot = { message, bytes: JSON.stringify(message).length };
      return message;
    }
    const diff = composeChanges(exec.history.slice(from + 1));
    return { ...base, reset: false, added: diff.added, removed: diff.removed };
  }

  #account(message: FnResultMessage, knownBytes?: number): FnResultMessage {
    this.stats.bytes += knownBytes ?? JSON.stringify(message).length;
    return message;
  }

  #resultFrom(
    hash: string,
    key: string,
    version: number,
    out: Pick<ExecutedQuery, "result" | "resultJson" | "triples" | "read">,
  ): FnResultMessage {
    return {
      kind: "fnResult",
      hash,
      argsKey: key,
      version,
      cursor: version,
      result: out.result,
      resultHash: hashResult(out.resultJson),
      covered: coveredKeys(out.read),
      reset: true,
      triples: out.triples,
      ...(out.read.widened ? { widened: true } : {}),
      ...(out.read.exact ? { exact: [...out.read.exact] } : {}),
    };
  }
}

/** What a run's execution returned, and whether a per-caller role decided anything in it. */
type RunOutcome = ExecutedQuery & { perCaller: boolean };

/** The key of a run shared by every caller with this access key. */
function sharedKey(query: { hash: string }, argsKeyValue: string, accessKey: string): string {
  return `${query.hash}\u0000${argsKeyValue}\u0000${accessKey}`;
}

/** The whole result, replacing what the client holds. */
function resetMessage(exec: Exec): FnUpdateMessage {
  return {
    kind: "fn",
    hash: exec.hash,
    argsKey: exec.argsKey,
    version: exec.version,
    cursor: exec.version,
    resultHash: hashResult(exec.resultJson),
    result: exec.result,
    reset: true,
    triples: exec.triples,
    covered: coveredKeys({ keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened }),
    ...(exec.exact ? { exact: [...exec.exact] } : {}),
  };
}

function actorFrom(exec: Exec): Id {
  if (exec.accessKey.startsWith("closure:")) return exec.accessKey.slice("closure:".length);
  const me = exec.accessKey.split("|").find((part) => part.startsWith("me:"));
  if (me) {
    const actor = me.slice(me.lastIndexOf(":") + 1);
    if (actor) return actor;
  }
  return exec.actors.keys().next().value ?? "system";
}

const FACT_HISTORY = 8;

const NO_CHANGE = { added: [] as Triple[], removed: [] as Triple[] };

/** The same update with the whole result instead of a patch. */
function withoutPatch(message: FnUpdateMessage, result: unknown): FnUpdateMessage {
  const { patch: _patch, ...rest } = message;
  return { ...rest, result };
}

/**
 * An update's frame. A whole result is written as the string the run already
 * encoded, not encoded a second time from the parsed copy.
 */
function encodeUpdate(message: FnUpdateMessage, exec: { result: unknown; resultJson: string }): string {
  if (message.result === undefined || message.result !== exec.result) return JSON.stringify(message);
  const { result: _result, ...rest } = message;
  const head = JSON.stringify(rest);
  return `${head.slice(0, -1)},"result":${exec.resultJson}}`;
}

/**
 * How a changed result travels: the whole result, or, for an array, just the
 * rows that changed since the previous one. One changed title in a 500-row
 * list was a 20 KB frame; larger than TCP sends in its first round trip after
 * a pause, it cost every list watcher an extra round trip under latency.
 * A patch that would not be much smaller than the result is not sent.
 */
function resultChange(
  previousJson: string,
  previousElements: readonly string[] | undefined,
  out: { result: unknown; resultJson: string; elements?: string[] },
): { result: unknown } | { patch: NonNullable<FnUpdateMessage["patch"]> } {
  if (!previousElements || !out.elements || !Array.isArray(out.result)) return { result: out.result };
  const { at, remove, insert } = resultSplice(previousElements, out.elements);
  let bytes = 0;
  for (let i = at; i < at + insert; i++) bytes += out.elements[i]!.length + 1;
  if (bytes * 2 > out.resultJson.length) return { result: out.result };
  return { patch: { base: hashResult(previousJson), at, remove, insert: out.result.slice(at, at + insert) } };
}

/** The net change across consecutive versions: a triple added then removed is neither. */
function composeChanges(steps: readonly { added: Triple[]; removed: Triple[] }[]): { added: Triple[]; removed: Triple[] } {
  const added = new Map<string, Triple>();
  const removed = new Map<string, Triple>();
  for (const step of steps) {
    for (const triple of step.removed) {
      const key = tripleKey(triple);
      if (added.has(key)) added.delete(key);
      else removed.set(key, triple);
    }
    for (const triple of step.added) {
      const key = tripleKey(triple);
      if (removed.has(key)) removed.delete(key);
      else added.set(key, triple);
    }
  }
  return { added: [...added.values()], removed: [...removed.values()] };
}

/**
 * What a re-run added and removed. Most re-runs ship the same triples in the
 * same order, so they are compared in place first and nothing is allocated.
 * Otherwise a re-run reuses the cached rows, so an unchanged triple is usually
 * the same object on both sides: objects are matched first, and only the few
 * left over get a string key, to catch a value that is equal but rebuilt.
 */
function diffTriples(prev: Triple[], next: Triple[]): { added: Triple[]; removed: Triple[] } {
  if (prev.length === next.length) {
    let same = true;
    for (let i = 0; i < prev.length; i++) {
      if (!sameTriple(prev[i]!, next[i]!)) {
        same = false;
        break;
      }
    }
    if (same) return NO_CHANGE;
  }
  const before = new Set(prev);
  const after = new Set(next);
  const gone = prev.filter((triple) => !after.has(triple));
  const fresh = next.filter((triple) => !before.has(triple));
  if (gone.length === 0 && fresh.length === 0) return NO_CHANGE;
  const removedByKey = new Map(gone.map((triple) => [tripleKey(triple), triple]));
  // A run's triples are unique by value (they are collected by key), so a
  // rebuilt object equal to a removed one is the only overlap to cancel.
  const added: Triple[] = [];
  for (const triple of fresh) {
    const key = tripleKey(triple);
    if (removedByKey.has(key)) removedByKey.delete(key);
    else added.push(triple);
  }
  return { added, removed: [...removedByKey.values()] };
}

function sameTriple(a: Triple, b: Triple): boolean {
  if (a === b) return true;
  if (a[0] !== b[0] || a[1] !== b[1]) return false;
  const x = a[2];
  const y = b[2];
  if (x === y) return true;
  if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
  return encodeValue(x) === encodeValue(y);
}
