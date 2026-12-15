/**
 * SPEC §6.11 — server side of function queries.
 *
 * The registry is the only thing that can run. A request is `{ hash, args }`;
 * an unknown hash is an error. There is no path that evaluates a string.
 *
 * Watches with the same hash and args share one execution when their callers
 * give the same answers to every question the run asked about its caller:
 * "is team_web one of mine?", "is issue_17's owner me?", "my isAdmin". A run
 * records those questions as it goes (`CallerFacts`); a new watcher answers
 * them and joins the run whose answers are theirs. A run that reads `actor`
 * asks "who I am", which nobody else answers the same way.
 *
 * A commit probes the topic index by hash: (E), (E, A), (A, V), (Model, A),
 * and — only for that attribute — the sorted ranges. One write re-runs each
 * matching execution once. The new result is sent only when it changed.
 */

import type { InspectEvent, InspectState } from "./inspect.ts";
import type { Guard } from "./guard.ts";
import { CallerFacts, accessAllows, callerFactFrom, type CallerFact } from "../shared/access.ts";
import { Worker } from "node:worker_threads";
import type { WorkerRequest, WorkerResult } from "./fnworker.ts";
import { isActorPredicate, isActorSubject } from "../shared/actor.ts";
import { subjectEntityName, type BuiltSchema, type EntityDef } from "../shared/schema.ts";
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
  hashResult,
  resultSplices,
  parseWireHash,
  keyAV,
  keyAVA,
  keyE,
  keyEA,
  keyMA,
  type FindCache,
  type FnErrorCode,
  ReadCapture,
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
  readonly actor: {
    actors(actorId: string): readonly string[];
    reload(actorId: string): void;
  };
};

/**
 * Delivers one update to one connection. `whole`, when given, builds the same
 * update as a whole result; a transport that has to drop earlier updates for
 * a slow connection sends that instead of a patch whose base was dropped.
 */
type Send = (message: FnUpdateMessage, encoded?: string, whole?: () => { message: FnUpdateMessage; encoded: string }) => void;

/** One caller's watches of one query with one args, across their tabs. */
type Sub = {
  query: AnyFunctionQuery;
  args: Record<string, unknown>;
  argsKey: string;
  count: number;
  /** The run they are on, once it exists. */
  exec?: Exec;
  /** Watches dropped before the run existed, released when it does. */
  owed?: number;
};

type Exec = {
  /** The last caller to leave: a run kept after everyone left re-runs as them. */
  lastActor?: Id;
  /** Set while the run is kept after everyone left (`LINGER_MS`). */
  lingering?: ReturnType<typeof setTimeout>;
  /** The read set the last update sent carried: an update with the same one leaves it out. */
  sentCover?: string;
  id: string;
  /** A short number for the run, sent with every message (`FnUpdateMessage.run`). */
  seq: number;
  hash: string;
  args: Record<string, unknown>;
  argsKey: string;
  query: AnyFunctionQuery;
  /** What the run asked about its caller, with its answers. Everyone on it gives these answers. */
  facts: CallerFact[];
  /** The questions, in the order asked: the run's place in `#groups`. */
  shape: string;
  /** The answers, in that order. */
  answers: string;
  /** Whether `#groups` points at this run. A twin found there first keeps the place. */
  filed: boolean;
  pointKeys: string[];
  ranges: SealedReadSet["ranges"];
  /** The run's keys before widening, when it widened and they were few enough to ship. */
  exact?: readonly string[];
  result: unknown;
  resultJson: string;
  /** Each row's canonical JSON when the result is an array, so the next re-run can send just the changed rows. */
  elements?: string[];
  triples: Triple[];
  /** Sent without its triples: they are far more than the result (`isServerOnly`). */
  serverOnly: boolean;
  /** Rows its finds reached that its callers may not see (`ExecutedQuery.hidden`). */
  hidden?: ReadonlySet<string>;
  /**
   * What the writes queued for a re-run changed, gathered until one runs: it
   * reloads all of them from its cache, so a re-run that reads past several
   * writes reflects every one, and the others' re-runs can be skipped.
   */
  pending?: Map<string, Set<string>>;
  /** The facts object it was last filed under (a worker's unchanged facts are the same object). */
  factsSource?: CallerFacts;
  /** The key set it was last indexed with. */
  keysFrom?: ReadonlySet<string>;
  /**
   * Writes `#unseen` decided needed no re-run. The next re-run takes them with
   * its own: a cached find list is patched only with the writes it is given,
   * and without these it never learned of a row that came in hidden.
   */
  carried?: Map<string, Set<string>>;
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
  /** Full reset for a fresh watch. Reused until the execution changes. */
  snapshot?: { message: FnResultMessage; bytes: number };
};

const emptyRegistry: QueryRegistry = { get: () => undefined };

/** The longest stretch, in ms, that query runs hold the event loop before letting I/O and timers in. */
const SLICE_MS = 8;

/**
 * How much earlier a re-run may have arrived and still go after a waiting
 * first run. Runs otherwise go in the order they arrived.
 */
const UPDATE_HEAD_START_MS = 20;

export class FunctionQueryHost {
  readonly stats = {
    runs: 0,
    matched: 0,
    delivered: 0,
    bytes: 0,
    failed: 0,
    /** Re-runs skipped: another re-run had already read past their write. */
    skipped: 0,
    /** Re-runs not about a write: an actor change, a caller's changed answers, a retry. */
    forced: 0,
    /** Re-runs not needed: every row the write touched is one their caller may not see. */
    unseen: 0,
    /** Runs executed on a worker thread (`fnWorkers`). */
    onWorkers: 0,
  };
  readonly #limits: FnLimits;
  readonly #registry: QueryRegistry;
  readonly #execs = new Map<string, Exec>();
  /**
   * Live runs, found by what their callers answer: `hash\0args` → the
   * questions a run asked → its answers → the run. A watcher answers each set
   * of questions and joins the run whose answers are theirs.
   */
  readonly #groups = new Map<string, RunGroup>();
  /** First runs in flight, per query and args. A watcher waits for them before starting its own. */
  readonly #starting = new Map<string, Set<Promise<Exec>>>();
  #nextExec = 1;
  readonly #byKey = new Map<string, Set<Exec>>();
  readonly #ranges = new Map<string, { exec: Exec; range: RangeKey }[]>();
  readonly #sends = new Map<Id, Set<Send>>();
  readonly #latest = new Map<string, FnUpdateMessage>();
  #inflight = 0;
  #idleResolve: (() => void) | undefined;
  /** actor → the keys their answers read. A write to one of them asks the actor again. */
  readonly #answerDeps = new Map<Id, Set<string>>();
  /** The same, by key, so a status write does not ask every actor. */
  readonly #depActors = new Map<string, Set<Id>>();
  /** Executions built while moving an actor. The write that moved them must not run them twice. */
  readonly #fresh = new Set<Exec>();
  readonly #subs = new Map<Id, Map<string, Sub>>();

  readonly #lingerMs: number;

  constructor(
    private readonly server: FnServer,
    registry?: QueryRegistry,
    limits?: Partial<FnLimits>,
    lingerMs = LINGER_MS,
    workers?: FnWorkerOptions,
  ) {
    this.#registry = registry ?? emptyRegistry;
    this.#limits = { ...defaultFnLimits, ...limits };
    this.#lingerMs = lingerMs;
    if (workers && workers.count > 0) this.#workerOptions = workers;
  }

  readonly #workerOptions: FnWorkerOptions | undefined;
  #pool: WorkerPool | undefined | null;

  /**
   * Worker threads, started on the first run: only for a database file,
   * which a worker opens again. Null when there are none to start.
   */
  #workers(): WorkerPool | null {
    if (this.#pool !== undefined) return this.#pool;
    const options = this.#workerOptions;
    const path = (this.server.storage as { path?: string }).path;
    if (!options || !path) return (this.#pool = null);
    const pool: WorkerPool = {
      workers: [],
      calls: new Map(),
      next: 0,
      handles: new WeakMap(),
      handle: 0,
      mirrors: new WeakMap(),
      dropped: new FinalizationRegistry((handle: number) => {
        pool.workers[handle % pool.workers.length]?.postMessage({ kind: "drop", cache: handle } satisfies WorkerRequest);
      }),
    };
    for (let index = 0; index < options.count; index++) {
      const worker = startWorker({ path, module: String(options.module), limits: this.#limits });
      worker.on("message", (result: WorkerResult) => {
        const call = pool.calls.get(result.id);
        pool.calls.delete(result.id);
        // Kept alive only while it owes an answer.
        if (pool.calls.size === 0) for (const each of pool.workers) each.unref();
        call?.resolve(result);
      });
      worker.on("error", (error) => {
        // A worker that fails ends the pool: what it held is answered as a
        // failure, and later runs go back to this thread.
        for (const call of pool.calls.values()) call.reject(error);
        pool.calls.clear();
        this.#pool = null;
        this.#failed(undefined, error);
      });
      worker.unref();
      pool.workers.push(worker);
    }
    return (this.#pool = pool);
  }

  /**
   * Run on a worker. Each run's find cache stays on one worker, named by a
   * number; a run without one gets a number used once. Durability as on this
   * thread: nothing starts before the commits now flushing are on disk, and,
   * since a worker reads the file as it is when it starts, nothing it read is
   * used before the commits made since are on disk too.
   */
  async #executeOn(
    pool: WorkerPool,
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    actorId: Id,
    cache: FindCache | undefined,
    written: ReadonlyMap<string, ReadonlySet<string>> | (() => ReadonlyMap<string, ReadonlySet<string>>) | undefined,
    skip: (() => boolean) | undefined,
  ): Promise<RunOutcome | null> {
    while (this.#barrier) await this.#barrier;
    if (skip?.()) return null;
    const now = typeof written === "function" ? written() : written;
    let handle = cache ? pool.handles.get(cache) : undefined;
    if (handle === undefined) {
      handle = ++pool.handle;
      if (cache) {
        pool.handles.set(cache, handle);
        pool.dropped.register(cache, handle);
      }
    }
    const worker = pool.workers[handle % pool.workers.length]!;
    const id = ++pool.next;
    this.stats.onWorkers++;
    const began = performance.now();
    const reply = await new Promise<WorkerResult>((resolve, reject) => {
      if (pool.calls.size === 0) for (const each of pool.workers) each.ref();
      pool.calls.set(id, { resolve, reject });
      worker.postMessage({
        kind: "run",
        id,
        hash: query.hash,
        args,
        actorId,
        cache: handle,
        ...(now ? { written: [...now].map(([entity, predicates]): [string, string[]] => [entity, [...predicates]]) } : {}),
        ...(cache && pool.mirrors.get(cache) ? { base: pool.mirrors.get(cache)!.seq } : {}),
      } satisfies WorkerRequest);
    });
    if (!cache) worker.postMessage({ kind: "drop", cache: handle } satisfies WorkerRequest);
    // A round trip to a worker, not a block of this thread: its own phase,
    // so stall reports do not list it as one.
    tracePhase("worker", performance.now() - began);
    while (this.#barrier) await this.#barrier;
    if (reply.error) throw new FnQueryError((reply.error.code as FnErrorCode | undefined) ?? "failed", reply.error.message);
    const out = reply.out!;
    // Every reply moves the mirror, a run's result used or not: the worker's
    // next changes are from this one.
    let mirror = cache ? pool.mirrors.get(cache) : undefined;
    const changesFrom = mirror?.array;
    if (out.changes && mirror) {
      const triplesMoved = out.changes.added.length > 0 || out.changes.removed.length > 0;
      const keysMoved = out.changes.keysAdded.length > 0 || out.changes.keysRemoved.length > 0;
      for (const triple of out.changes.removed) mirror.triples.delete(tripleKey(triple));
      for (const triple of out.changes.added) mirror.triples.set(tripleKey(triple), triple);
      for (const key of out.changes.keysRemoved) mirror.keys.delete(key);
      for (const key of out.changes.keysAdded) mirror.keys.add(key);
      if (triplesMoved) mirror.array = [...mirror.triples.values()];
      if (keysMoved) mirror.keysSnapshot = new Set(mirror.keys);
    } else {
      const triplesNow = new Map((out.triples ?? []).map((triple): [string, Triple] => [tripleKey(triple), triple]));
      const keysNow = new Set(out.keys ?? []);
      mirror = { seq: 0, triples: triplesNow, keys: keysNow, array: [...triplesNow.values()], keysSnapshot: new Set(keysNow) };
      if (cache) pool.mirrors.set(cache, mirror);
    }
    mirror.seq = out.seq;
    const triples = mirror.array;
    let facts: CallerFacts;
    if (out.factsSame && mirror.facts) facts = mirror.facts;
    else {
      facts = new CallerFacts();
      const entities = this.server.built.entities as unknown as Record<string, EntityDef>;
      for (const data of out.facts ?? []) facts.add(callerFactFrom(data, entities));
    }
    mirror.facts = facts;
    return {
      result: out.result,
      resultJson: out.resultJson,
      ...(out.elements ? { elements: out.elements } : {}),
      triples,
      ...(out.changes && changesFrom ? { changes: { added: out.changes.added, removed: out.changes.removed }, changesFrom } : {}),
      read: { keys: mirror.keysSnapshot, ranges: out.read.ranges, widened: out.read.widened, ...(out.read.exact ? { exact: out.read.exact } : {}) },
      ...(out.hidden ? { hidden: new Set(out.hidden) } : {}),
      facts,
      version: out.version,
    };
  }

  resetStats(): void {
    this.stats.runs = 0;
    this.stats.matched = 0;
    this.stats.delivered = 0;
    this.stats.bytes = 0;
    this.stats.failed = 0;
    this.stats.skipped = 0;
    this.stats.forced = 0;
    this.stats.unseen = 0;
    this.stats.onWorkers = 0;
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
      asked: exec.facts.map((fact) => ({ question: fact.question, answer: fact.answer })),
      actors: Object.fromEntries(exec.actors),
      keys: [...exec.pointKeys],
      ranges: exec.ranges.map((range) => ({ ...range })),
      widened: exec.widened,
      version: exec.version,
      resultBytes: exec.resultJson.length,
      result: exec.result,
    }));
    const connections = [];
    for (const [actorId, sends] of this.#sends) {
      for (const send of sends) {
        connections.push({
          id: this.#connectionId(send),
          actorId,
          watching: Object.fromEntries(this.#watching.get(send) ?? []),
          patches: this.#patchable.has(send),
        });
      }
    }
    return { executions, connections };
  }

  /**
   * For tools: how well runs are shared right now. `watches` counts watches
   * (a caller on two tabs is two); `groups` is distinct (query, args);
   * `twins` are runs that asked the same and got the same answers as a filed
   * run, which should not happen; `alike` counts groups where two runs that
   * do not ask "who I am" hold the same result: a hint that a question was
   * asked that did not need to be.
   */
  sharing(): { watches: number; runs: number; groups: number; twins: number; alike: number } {
    let watches = 0;
    let twins = 0;
    const groups = new Map<string, Exec[]>();
    for (const exec of this.#execs.values()) {
      for (const count of exec.actors.values()) watches += count;
      if (!exec.filed) twins++;
      const key = groupKey(exec.hash, exec.argsKey);
      const list = groups.get(key);
      if (list) list.push(exec);
      else groups.set(key, [exec]);
    }
    let alike = 0;
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const seen = new Set<string>();
      for (const exec of list) {
        if (exec.facts.some((fact) => fact.key === "me")) continue;
        if (seen.has(exec.resultJson)) {
          alike++;
          break;
        }
        seen.add(exec.resultJson);
      }
    }
    return { watches, runs: this.#execs.size, groups: groups.size, twins, alike };
  }

  /**
   * For tools: recompute up to `limit` live runs from scratch, each for one of
   * its callers picked at random, sharing nothing, and report any whose
   * shared result differs, or whose caller does not give the run's answers.
   * Only compared while no write is being handled, start to finish; a run
   * caught mid-update is counted as skipped.
   */
  async audit(limit = 8): Promise<{
    checked: number;
    skipped: number;
    mismatches: { execution: string; hash: string; args: Record<string, unknown>; actorId: Id; problem: string; shared: string; fresh: string }[];
  }> {
    const report = { checked: 0, skipped: 0, mismatches: [] as Awaited<ReturnType<FunctionQueryHost["audit"]>>["mismatches"] };
    const pool = [...this.#execs.values()];
    for (let picked = 0; picked < limit && pool.length > 0; picked++) {
      const exec = pool.splice(Math.floor(Math.random() * pool.length), 1)[0]!;
      const members = [...exec.actors.keys()];
      const actorId = members[Math.floor(Math.random() * members.length)];
      if (actorId === undefined || this.#inflight > 0) {
        report.skipped++;
        continue;
      }
      const version = this.server.storage.version;
      const answers = this.#answers(exec.facts, actorId);
      let out: RunOutcome;
      try {
        out = (await this.#execute(exec.query, exec.args, actorId))!;
      } catch {
        // Over its budget, most likely under load: nothing to compare.
        report.skipped++;
        continue;
      }
      if (this.#inflight > 0 || this.server.storage.version !== version || this.#execs.get(exec.id) !== exec) {
        report.skipped++;
        continue;
      }
      report.checked++;
      const clip = (text: string) => (text.length > 600 ? `${text.slice(0, 600)}…` : text);
      if (out.resultJson !== exec.resultJson) {
        report.mismatches.push({ execution: exec.id, hash: exec.hash, args: exec.args, actorId, problem: "result", shared: clip(exec.resultJson), fresh: clip(out.resultJson) });
      } else if (answers !== exec.answers && exec.actors.has(actorId)) {
        report.mismatches.push({ execution: exec.id, hash: exec.hash, args: exec.args, actorId, problem: "answers", shared: exec.answers, fresh: answers });
      }
    }
    return report;
  }

  attach(actorId: Id, send: Send): void {
    this.inspect?.({ type: "connect", connection: this.#connectionId(send), actorId });
    let sends = this.#sends.get(actorId);
    if (!sends) this.#sends.set(actorId, (sends = new Set()));
    sends.add(send);
    const prefix = `${actorId}\u0000`;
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
  detach(actorId: Id, send: Send): void {
    this.inspect?.({ type: "disconnect", connection: this.#connectionId(send), actorId });
    const sends = this.#sends.get(actorId);
    if (sends) {
      sends.delete(send);
      if (sends.size === 0) this.#sends.delete(actorId);
    }
    const watched = this.#watching.get(send);
    if (!watched) return;
    this.#watching.delete(send);
    for (const [subKey, count] of watched) this.#drop(actorId, subKey, count);
  }

  async run(message: FnRequestMessage, actorId: Id): Promise<FnResultMessage> {
    const { query, args, argsKey: key } = this.#parse(message);
    const existing = this.#find(query, key, actorId);
    if (existing) return this.#result(existing);
    const out = (await this.#execute(query, args, actorId))!;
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

  async watch(message: FnRequestMessage, actorId: Id, via?: Send): Promise<FnResultMessage> {
    const { query, args, argsKey: argsKeyValue } = this.#parse(message);
    let subs = this.#subs.get(actorId);
    if (!subs) this.#subs.set(actorId, (subs = new Map()));
    const subKey = `${query.hash}\u0000${argsKeyValue}`;
    if (via && message.patches) this.#patchable.add(via);
    const sub = subs.get(subKey);
    // A resume is this connection asking again for a watch it holds. From a
    // new connection it is a new watch: the old connection's close, which
    // can arrive after it, takes the old one's count away. Counted as a
    // resume, the person's count fell to zero, the run was released, and the
    // new connection was sent nothing more.
    const held = via ? (this.#watching.get(via)?.get(subKey) ?? 0) : 0;
    const resuming = message.resume === true && sub !== undefined && (via === undefined || held > 0);
    if (via && !resuming) {
      let watched = this.#watching.get(via);
      if (!watched) this.#watching.set(via, (watched = new Map()));
      watched.set(subKey, held + 1);
      this.inspect?.({ type: "watch", connection: this.#connectionId(via), actorId, hash: query.hash, argsKey: argsKeyValue });
    }
    const live = sub?.exec && this.#execs.get(sub.exec.id) === sub.exec ? sub.exec : undefined;
    if (resuming && live) return this.#account(this.#syncReply(live, sinceFor(live, message)));
    let entry = sub;
    if (!resuming) {
      if (entry) entry.count++;
      else subs.set(subKey, (entry = { query, args, argsKey: argsKeyValue, count: 1 }));
    }
    const add = resuming ? entry!.count : 1;
    // Another tab of the same caller: the run they are already on.
    if (live) {
      live.actors.set(actorId, (live.actors.get(actorId) ?? 0) + add);
      return this.#handoff(live, sinceFor(live, message));
    }
    // A settled execution already has its frame. Building the reply here skips
    // the extra promise `#ensure` would allocate around a value it already has.
    const settled = this.#find(query, argsKeyValue, actorId, message.run);
    if (settled) {
      settled.actors.set(actorId, (settled.actors.get(actorId) ?? 0) + add);
      entry!.exec = settled;
      return this.#handoff(settled, sinceFor(settled, message));
    }
    const exec = await this.#ensure(query, args, argsKeyValue, actorId, add);
    if (this.#subs.get(actorId)?.get(subKey) === entry) {
      entry!.exec = exec;
      if (entry!.owed) {
        this.#releaseFrom(exec, actorId, entry!.owed);
        entry!.owed = 0;
      }
    } else {
      // Unwatched while the run was starting.
      this.#releaseFrom(exec, actorId, add);
    }
    return this.#handoff(exec, sinceFor(exec, message));
  }

  unwatch(message: FnUnwatchMessage, actorId: Id, via?: Send): void {
    this.#checkSchema(message.schema);
    const parsed = parseWireHash(message.hash);
    if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) return;
    const args = assertJsonArgs(message.args);
    const query = this.#registry.get(parsed.ast);
    if (!query) return;
    const subKey = `${query.hash}\u0000${argsKey(args)}`;
    if (via) {
      // Only the connection that holds a watch can let go of it. A view closed
      // while its socket was down sends its unwatch over the next socket; that
      // watch went when the old socket closed, and counted here it took away
      // a newer view's watch of the same query, which then got no updates.
      const watched = this.#watching.get(via);
      const held = watched?.get(subKey) ?? 0;
      if (held === 0) return;
      if (held > 1) watched!.set(subKey, held - 1);
      else watched!.delete(subKey);
      this.inspect?.({ type: "unwatch", connection: this.#connectionId(via), actorId, hash: query.hash, argsKey: argsKey(args) });
    }
    this.#drop(actorId, subKey, 1);
  }

  /** Release `count` of an actor's watches of one query, and its execution when none are left. */
  #drop(actorId: Id, subKey: string, count: number): void {
    const subs = this.#subs.get(actorId);
    const sub = subs?.get(subKey);
    if (!subs || !sub) return;
    const taken = Math.min(count, sub.count);
    sub.count -= taken;
    if (sub.count <= 0) subs.delete(subKey);
    if (sub.exec) this.#releaseFrom(sub.exec, actorId, taken);
    else sub.owed = (sub.owed ?? 0) + taken;
    if (subs.size === 0) {
      this.#subs.delete(actorId);
      this.#forgetAnswers(actorId);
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
    void this.#afterWrite(delta, version)
      // Each run's failure is handled where it happens. Anything else must
      // not end the server: an unhandled rejection stops a Node process.
      .catch((error: unknown) => this.#failed(undefined, error))
      .finally(() => {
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
    const actorIds = new Set<string>();
    for (const triple of [...delta.added, ...delta.removed]) {
      if (isActorSubject(triple[0]) || isActorPredicate(triple[1])) actorIds.add(triple[0]);
    }
    for (const id of actorIds) this.server.actor.reload(id);
    const movedAt = profiling ? performance.now() : 0;
    await this.#reask(delta, version);
    if (actorIds.size > 0) await this.#refreshActor([...actorIds]);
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
    // With workers, every affected run goes out at once: they run side by
    // side, one per worker at a time.
    if (this.#workers()) {
      await Promise.all(execs.map(async (exec) => {
        const started = performance.now();
        try {
          const unseen = this.#unseen(exec, delta, version);
          if (unseen) {
            this.stats.unseen++;
            await this.#rehome(exec, unseen.movers, version);
            return;
          }
          await this.#rerun(exec, version, delta);
        } catch (error) {
          this.#failed(exec, error);
        }
        tracePhase("rerun", performance.now() - started);
      }));
      return;
    }
    for (const exec of execs) {
      const started = performance.now();
      try {
        const unseen = this.#unseen(exec, delta, version);
        if (unseen) {
          this.stats.unseen++;
          tracePhase("unseen", performance.now() - started);
          await this.#rehome(exec, unseen.movers, version);
          continue;
        }
        await this.#rerun(exec, version, delta);
      } catch (error) {
        this.#failed(exec, error);
      }
      tracePhase("rerun", performance.now() - started);
    }
  }

  /**
   * An actor write changes what `actor` is. A run that read it asked "who I
   * am", and what it did with the fields is not in its read set: run it again.
   * Rules read actor through questions, which `#reask` has asked again.
   */
  async #refreshActor(ids: readonly string[]): Promise<void> {
    const actors = new Set<string>();
    for (const id of ids) for (const actorId of this.server.actor.actors(id)) actors.add(actorId);
    for (const actorId of actors) {
      const subs = this.#subs.get(actorId);
      if (!subs) continue;
      for (const sub of [...subs.values()]) {
        const exec = sub.exec;
        if (!exec || this.#execs.get(exec.id) !== exec) continue;
        if (!exec.facts.some((fact) => fact.key === "me")) continue;
        await this.#rerun(exec, this.server.storage.version, { added: [], removed: [] }, true);
      }
    }
  }

  /**
   * A write can change a caller's answers: Bea leaves team Web, and "is
   * team_web mine?" is now no. Ask again everyone whose answers read what
   * this write changed, and move whoever answers differently from their run.
   */
  async #reask(delta: Delta, version: number): Promise<void> {
    if (this.#depActors.size === 0) return;
    const changes = writeChanges(delta);
    if (changes.length === 0) return;
    const written = new Set(changes.map((change) => change.entity));
    for (const actorId of this.#answerCandidates(changes)) {
      const subs = this.#subs.get(actorId);
      if (!subs) continue;
      for (const sub of [...subs.values()]) {
        const exec = sub.exec;
        if (!exec || this.#execs.get(exec.id) !== exec) continue;
        // A question about one row can change only when that row is written;
        // the questions about the caller (their teams, their flags) are asked
        // again every time, and are few.
        const again = exec.facts.filter((fact) => fact.subject === undefined || written.has(fact.subject));
        if (again.length === 0) continue;
        if (this.#answers(again, actorId) === answersOf(again)) continue;
        const match = this.#find(sub.query, sub.argsKey, actorId);
        try {
          if (exec.actors.size === 1 && (!match || match === exec)) {
            // Their run alone, and nobody else's answers are theirs now: run it
            // again as it stands, and send a patch.
            // The write's own pass must not run it a second time. Its cache
            // holds rows it could not see, never re-read since: start empty.
            exec.cache = { lists: new Map(), rows: new Map() };
            await this.#rerun(exec, version, delta, true);
            this.#fresh.add(exec);
            continue;
          }
          await this.#move(actorId, sub, exec, version, true);
        } catch (error) {
          this.#failed(exec, error);
        }
      }
    }
  }

  /** Actors whose answers read a key this write touched. */
  #answerCandidates(changes: ReturnType<typeof writeChanges>): Set<Id> {
    const out = new Set<Id>();
    const add = (key: string) => {
      const actors = this.#depActors.get(key);
      if (!actors) return;
      for (const actorId of actors) out.add(actorId);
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

  /**
   * This caller's answers to these questions, joined. What asking read is
   * remembered, so a write that changes an answer finds the caller.
   */
  #answers(facts: readonly CallerFact[], actorId: Id): string {
    if (facts.length === 0) return "";
    const asker = this.#asker(actorId);
    const answers = asker.answers(facts);
    asker.done();
    return answers;
  }

  /**
   * Ask one caller several sets of questions: each question once, through
   * one recording view (so a membership walk is done once, not per team), and
   * what it read remembered at the end.
   */
  #asker(actorId: Id): { answers(facts: readonly CallerFact[]): string; done(): void } {
    let view: Readable | undefined;
    let capture: ReadCapture | undefined;
    const memo = new Map<string, string>();
    return {
      answers: (facts) => {
        if (facts.length === 0) return "";
        if (!view) {
          capture = new ReadCapture("answers", this.#limits, performance.now());
          view = recordingReadable(this.server.storage, capture);
        }
        let out = "";
        for (let index = 0; index < facts.length; index++) {
          const fact = facts[index]!;
          let answer = memo.get(fact.key);
          if (answer === undefined) memo.set(fact.key, (answer = fact.ask(view, actorId)));
          out += index === 0 ? answer : `\u0001${answer}`;
        }
        return out;
      },
      done: () => {
        if (!capture) return;
        const keys = capture.seal(this.server.built, false).keys;
        if (keys.size === 0) return;
        let deps = this.#answerDeps.get(actorId);
        if (!deps) this.#answerDeps.set(actorId, (deps = new Set()));
        for (const key of keys) {
          if (deps.has(key)) continue;
          deps.add(key);
          let actors = this.#depActors.get(key);
          if (!actors) this.#depActors.set(key, (actors = new Set()));
          actors.add(actorId);
        }
      },
    };
  }

  #forgetAnswers(actorId: Id): void {
    const deps = this.#answerDeps.get(actorId);
    if (!deps) return;
    for (const key of deps) {
      const actors = this.#depActors.get(key);
      if (!actors) continue;
      actors.delete(actorId);
      if (actors.size === 0) this.#depActors.delete(key);
    }
    this.#answerDeps.delete(actorId);
  }

  /**
   * Move a caller off a run whose answers are no longer theirs, onto one
   * that matches (or a new one), and send them its whole result. `fresh`: a
   * run made here is current for the write being handled; it is not re-run.
   */
  async #move(actorId: Id, sub: Sub, from: Exec, version: number, fresh: boolean): Promise<void> {
    const count = from.actors.get(actorId) ?? sub.count;
    this.#releaseFrom(from, actorId, count);
    // On no run while it moves: an unwatch meanwhile is owed to the new one.
    sub.exec = undefined;
    const existed = this.#find(sub.query, sub.argsKey, actorId) !== undefined;
    let to: Exec;
    try {
      to = await this.#ensure(sub.query, sub.args, sub.argsKey, actorId, count);
    } catch (error) {
      // Their new run failed. Not back on the old one: their answers no
      // longer match it, and it may hold rows they may not see now. Try again.
      sub.exec = undefined;
      this.#replace(actorId, sub, version);
      throw error;
    }
    if (fresh && !existed) this.#fresh.add(to);
    const on = this.#arrive(actorId, sub, to, count);
    if (!on) return;
    this.inspect?.({ type: "move", version, hash: from.hash, actorId, from: from.id, to: on.id });
    this.#deliver(actorId, on, resetMessage(on));
  }

  /**
   * A caller's watch reached `to`, the run it moved to, which counts them
   * `count` times. The move awaited the run, and the caller kept going
   * meanwhile:
   *  - unwatched it altogether: `to` lets go of them;
   *  - unwatched some of it: what they let go of was owed, since they were
   *    on no run, and `to` takes it off;
   *  - watched it again and was put on a run that way: their count goes
   *    there instead.
   * The move set the watch on no run for its duration. Without that, an
   * unwatch released the run they had already left, and the new run kept a
   * caller nobody watched for, re-running for good.
   * Returns the run they are on, or undefined.
   */
  #arrive(actorId: Id, sub: Sub, to: Exec, count: number): Exec | undefined {
    if (this.#subs.get(actorId)?.get(`${sub.query.hash}\u0000${sub.argsKey}`) !== sub) {
      this.#releaseFrom(to, actorId, count);
      return undefined;
    }
    if (sub.exec && sub.exec !== to) {
      this.#releaseFrom(to, actorId, count);
      sub.exec.actors.set(actorId, (sub.exec.actors.get(actorId) ?? 0) + count);
    } else {
      sub.exec = to;
    }
    if (sub.owed) {
      this.#releaseFrom(sub.exec, actorId, Math.min(sub.owed, count));
      sub.owed = 0;
    }
    return sub.exec;
  }

  /**
   * Run an execution again after a write at `version`. It is labelled with
   * the version it actually read: a re-run that waited its turn reads the
   * store as it is then, and labelled with the write that queued it, it went
   * out under an older version than one already sent, and clients dropped
   * it. One that finds the execution already re-run at or past `version`
   * (another write's re-run got there first) is skipped. `force` runs it
   * anyway: an actor change, or answers that changed, are not in the version.
   */
  async #rerun(exec: Exec, writtenAt: number, delta: Delta, force = false): Promise<void> {
    // Released while this re-run waited its turn.
    if (this.#execs.get(exec.id) !== exec) return;
    this.stats.runs++;
    const rerunAt = this.inspect ? performance.now() : 0;
    const profiling = profileOn();
    const actorId = actorFrom(exec);
    const pending = (exec.pending ??= new Map());
    for (const change of writeChanges(delta)) {
      let predicates = pending.get(change.entity);
      if (!predicates) pending.set(change.entity, (predicates = new Set()));
      predicates.add(change.attribute);
    }
    const executedAt = profiling ? performance.now() : 0;
    const out = await this.#execute(
      exec.query,
      exec.args,
      actorId,
      exec.cache,
      // Taken when the turn comes: every write queued for it until then.
      () => {
        const written = exec.pending ?? new Map<string, Set<string>>();
        exec.pending = undefined;
        if (exec.carried) {
          for (const [entity, predicates] of exec.carried) {
            let into = written.get(entity);
            if (!into) written.set(entity, (into = new Set()));
            for (const predicate of predicates) into.add(predicate);
          }
          exec.carried = undefined;
        }
        return written;
      },
      // Nothing waiting, and already read past this write: another re-run took it.
      force ? undefined : () => exec.pending === undefined && exec.version >= writtenAt,
    );
    // Already current when its turn came: another re-run read past this write.
    if (!out) {
      this.stats.skipped++;
      return;
    }
    if (force) this.stats.forced++;
    const version = out.version;
    if (profiling) profileAdd("execute", performance.now() - executedAt);
    // Released while it ran, or a later re-run has already been applied.
    if (this.#execs.get(exec.id) !== exec) return;
    // Strictly older only: a re-run at the same version can still be the one
    // that reloaded a write another re-run read past without reloading.
    if (version < exec.version) return;
    // The re-run may have asked other questions about its caller: a row only
    // its owner may see came in. Whoever answers them differently from the
    // caller it ran as is moved to a run of their own, before anyone is sent
    // this result.
    // The same facts object it was last filed with: nothing to refile.
    const movers = out.facts === exec.factsSource ? [] : this.#refile(exec, out.facts, actorId);
    exec.factsSource = out.facts;
    const diffedAt = profiling ? performance.now() : 0;
    // Only the keys that changed: a rename reads the same keys again, and
    // taking every key out of the index and putting it back was most of
    // what keeping the index cost.
    // The same key set as last time (a worker's unchanged keys): already indexed.
    if (out.read.keys !== exec.keysFrom) this.#reindexKeys(exec, out.read.keys);
    exec.keysFrom = out.read.keys;
    this.#unindexRanges(exec);
    exec.ranges = out.read.ranges;
    exec.widened = out.read.widened;
    if (out.read.exact) exec.exact = out.read.exact;
    else delete exec.exact;
    const resultChanged = out.resultJson !== exec.resultJson;
    const previousJson = exec.resultJson;
    const previousElements = exec.elements;
    // The exact difference, once: whether the facts changed, and what to send.
    // A sorted copy of the whole set just to compare it cost a sort per re-run.
    // A worker sends what changed since its last reply; that is this run's
    // difference only when its triples are that reply's.
    const diff = out.changes && out.changesFrom === exec.triples ? out.changes : diffTriples(exec.triples, out.triples);
    const factsChanged = diff.added.length > 0 || diff.removed.length > 0;
    const wasServerOnly = exec.serverOnly;
    exec.result = out.result;
    exec.resultJson = out.resultJson;
    exec.elements = out.elements;
    exec.triples = out.triples;
    exec.serverOnly = isServerOnly(out.triples, out.resultJson);
    if (out.hidden) exec.hidden = out.hidden;
    else delete exec.hidden;
    exec.version = version;
    exec.snapshot = undefined;
    if (factsChanged) {
      exec.history.push({ version, added: diff.added, removed: diff.removed });
      if (exec.history.length > FACT_HISTORY) exec.history.shift();
    }
    this.#indexRanges(exec);
    this.inspect?.({ type: "rerun", version, execution: exec.id, hash: exec.hash, ms: performance.now() - rerunAt, changed: resultChanged });
    // Server-only: the triples are not the client's, only a new result is news.
    const news = exec.serverOnly || wasServerOnly ? resultChanged || exec.serverOnly !== wasServerOnly : resultChanged || factsChanged;
    if (!news) {
      if (profiling) profileAdd("diffHash", performance.now() - diffedAt);
      await this.#rehome(exec, movers, version);
      return;
    }
    if (resultChanged) this.stats.delivered++;
    if (profiling) profileAdd("diffHash", performance.now() - diffedAt);
    // A run that stopped being server-only sends everything again, its
    // triples included; one that is server-only sends its result alone.
    const message: FnUpdateMessage =
      exec.serverOnly || wasServerOnly
        ? resetMessage(exec)
        : {
            kind: "fn",
            hash: exec.hash,
            argsKey: exec.argsKey,
            run: exec.seq,
            version,
            cursor: version,
            resultHash: hashResult(out.resultJson),
            covered: coverOf(exec),
            ...(exec.exact ? { exact: [...exec.exact] } : {}),
            reset: false,
            ...(resultChanged ? resultChange(previousJson, previousElements, out) : {}),
            ...(factsChanged ? { added: diff.added, removed: diff.removed } : {}),
          };
    // A board's read set is a few KB of keys and rarely changes: sent on
    // every update, it was most of each update's bytes.
    const cover = message.covered ? `${message.covered.join("\n")}\n\n${message.exact?.join("\n") ?? ""}` : undefined;
    const sameCover = cover !== undefined && cover === exec.sentCover;
    if (cover !== undefined) exec.sentCover = cover;
    this.#deliverAll(exec, message, undefined, sameCover);
    await this.#rehome(exec, movers, version);
  }

  /**
   * A write whose every row the run's caller may not see, before or after,
   * cannot change what the run shows them: their view of the data is the
   * same. A new urgent issue on team_7 woke every person's urgent list, one
   * run per set of teams, and each walked all its rows again to find it
   * hidden: 398 re-runs for one write at 1000 people.
   *
   * Instead, what a re-run would have learned about these rows is recorded:
   * the questions their visibility asked about the caller ("is team_7
   * mine?"), so callers who answer differently are moved to a run of their
   * own as after a re-run; the fields it read, as keys, so a write that makes
   * a row visible wakes the run; and the rows as hidden. Returns undefined,
   * and changes nothing, when a re-run is needed; otherwise the callers to
   * move.
   */
  #unseen(exec: Exec, delta: Delta, version: number): { movers: { actorId: Id; count: number }[] } | undefined {
    // Only a run that already decides rows one by one; one with a re-run
    // queued or already past this write is left to `#rerun`.
    if (!exec.hidden || exec.pending !== undefined || exec.version >= version) return undefined;
    // Past this many carried rows a re-run takes them all and starts over.
    if (exec.carried && exec.carried.size > 500) return undefined;
    if (this.#execs.get(exec.id) !== exec) return undefined;
    const changes = writeChanges(delta);
    if (changes.length === 0) return undefined;
    const written = new Map<string, Set<string>>();
    for (const change of changes) {
      let attributes = written.get(change.entity);
      if (!attributes) written.set(change.entity, (attributes = new Set()));
      attributes.add(change.attribute);
    }
    let shown = shownSubjects.get(exec.triples);
    if (!shown) shownSubjects.set(exec.triples, (shown = new Set(exec.triples.map((triple) => triple[0]))));
    const actorId = actorFrom(exec);
    // The run's questions are known; only new ones are recorded. Copying
    // every run's questions (hundreds, on an urgent list) for each of a
    // thousand runs was a 300 ms block of the main thread.
    const facts = new OverlayFacts(factKeysOf(exec.facts));
    const capture = new ReadCapture("unseen", this.#limits, performance.now());
    const access = this.#access(capture, actorId, facts);
    for (const [entity, attributes] of written) {
      if (shown.has(entity)) return undefined;
      if (access.canSee(entity)) return undefined;
      // Not visible now. Not visible before either: the row is new, or the
      // write changed nothing its visibility read.
      const before = this.server.storage.match([entity, undefined, undefined]).length;
      const added = delta.added.filter((triple) => triple[0] === entity).length;
      const removed = delta.removed.some((triple) => triple[0] === entity);
      const isNew = !removed && added === before;
      if (!isNew) {
        // The whole row read, or a field the write changed.
        if (capture.points.has(keyE(entity))) return undefined;
        for (const attribute of attributes) if (capture.points.has(keyEA(entity, attribute))) return undefined;
      }
    }
    const read = capture.seal(this.server.built, false);
    let movers: { actorId: Id; count: number }[] = [];
    if (facts.asked.size > 0) {
      const all = new CallerFacts();
      for (const fact of exec.facts) all.add(fact);
      for (const fact of facts.asked.values()) all.add(fact);
      movers = this.#refile(exec, all, actorId);
    }
    const keys = new Set(exec.pointKeys);
    for (const key of read.keys) keys.add(key);
    this.#reindexKeys(exec, keys);
    // Its keys are no longer a worker reply's: the next reply re-indexes.
    exec.keysFrom = undefined;
    const hidden = new Set(exec.hidden);
    for (const entity of written.keys()) hidden.add(entity);
    exec.hidden = hidden;
    const carried = (exec.carried ??= new Map());
    for (const [entity, attributes] of written) {
      let into = carried.get(entity);
      if (!into) carried.set(entity, (into = new Set()));
      for (const attribute of attributes) into.add(attribute);
    }
    exec.version = version;
    exec.snapshot = undefined;
    return { movers };
  }

  /**
   * File a re-run under the questions it asked this time. If they changed,
   * ask every other member; those who answer differently are taken off the
   * run (their watch counts returned) to be moved by `#rehome`.
   */
  #refile(exec: Exec, facts: CallerFacts, ranAs: Id): { actorId: Id; count: number }[] {
    const asked = [...facts.asked.values()];
    const shape = shapeOf(asked);
    const answers = answersOf(asked);
    if (shape === exec.shape && answers === exec.answers) return [];
    // Questions only added after the run's own, with its own answered as
    // before: its members gave those answers already (that is why they are
    // on it), so only the new ones are asked. Asking every member every
    // question of an urgent list, hundreds, for each of 780 lists, was most
    // of what a new urgent issue cost.
    const before = exec.facts;
    const appended =
      before.length < asked.length && answers.startsWith(exec.answers) && before.every((fact, index) => asked[index]!.key === fact.key)
        ? asked.slice(before.length)
        : undefined;
    const appendedAnswers = appended ? answersOf(appended) : undefined;
    this.#unfile(exec);
    exec.facts = asked;
    exec.shape = shape;
    exec.answers = answers;
    this.#file(exec);
    const movers: { actorId: Id; count: number }[] = [];
    for (const [member, count] of exec.actors) {
      // The caller it ran as gives these answers by construction; asking
      // records what their answers read, so a write that changes one of the
      // new ones finds them.
      // Asked even of the caller it ran as: asking is what records what the
      // answers read, so a later membership change finds them again.
      const differs = appended ? this.#answers(appended, member) !== appendedAnswers : this.#answers(asked, member) !== answers;
      if (differs && member !== ranAs) movers.push({ actorId: member, count });
    }
    for (const { actorId } of movers) {
      exec.actors.delete(actorId);
      this.#latest.delete(`${actorId}\u0000${exec.id}`);
    }
    return movers;
  }

  /** Put callers taken off a run onto runs whose answers are theirs, each sent its whole result. */
  async #rehome(from: Exec, movers: readonly { actorId: Id; count: number }[], version: number): Promise<void> {
    // Everyone on it answered differently and is moved off: it serves no one.
    // A run everyone left on their own is kept for a while (`#linger`), and
    // re-runs on writes meanwhile; this is not that.
    if (from.actors.size === 0 && movers.length > 0) this.#retire(from);
    for (const { actorId, count } of movers) {
      const sub = this.#subs.get(actorId)?.get(`${from.query.hash}\u0000${from.argsKey}`);
      if (!sub) continue;
      // `#refile` took them off `from`: on no run while it moves.
      sub.exec = undefined;
      try {
        const to = await this.#ensure(from.query, from.args, from.argsKey, actorId, count);
        const on = this.#arrive(actorId, sub, to, count);
        if (!on) continue;
        this.inspect?.({ type: "move", version, hash: from.hash, actorId, from: from.id, to: on.id });
        this.#deliver(actorId, on, resetMessage(on));
      } catch (error) {
        sub.exec = undefined;
        this.#replace(actorId, sub, version);
        this.#failed(undefined, error);
      }
    }
  }

  /** Put a caller whose move failed on a run again, after a pause, a few times. */
  #replace(actorId: Id, sub: Sub, version: number, attempt = 1): void {
    if (attempt > 3) return;
    this.hold();
    const timer = setTimeout(() => {
      this.unhold();
      if (this.#subs.get(actorId)?.get(`${sub.query.hash}\u0000${sub.argsKey}`) !== sub || sub.exec) return;
      const count = sub.count;
      this.#ensure(sub.query, sub.args, sub.argsKey, actorId, count).then(
        (to) => {
          const on = this.#arrive(actorId, sub, to, count);
          if (!on) return;
          this.inspect?.({ type: "move", version, hash: to.hash, actorId, from: "", to: on.id });
          this.#deliver(actorId, on, resetMessage(on));
        },
        (error: unknown) => {
          this.#failed(undefined, error);
          this.#replace(actorId, sub, version, attempt + 1);
        },
      );
    }, 250 * 2 ** (attempt - 1));
    void timer;
  }

  /**
   * A run failed after a write: over its time or read budget, or the query
   * threw. Its callers keep its last result; it is tried again from scratch
   * after a pause, a few times, since a time budget is mostly missed under
   * load. Counted in `stats.failed`.
   */
  #failed(exec: Exec | undefined, error: unknown): void {
    this.stats.failed++;
    const message = error instanceof Error ? error.message : String(error);
    this.inspect?.({ type: "fail", execution: exec?.id ?? "", hash: exec?.hash ?? "", message });
    if (!exec || this.#execs.get(exec.id) !== exec) return;
    const attempt = (this.#retries.get(exec) ?? 0) + 1;
    if (attempt > 3) {
      this.#retries.delete(exec);
      return;
    }
    this.#retries.set(exec, attempt);
    this.hold();
    const timer = setTimeout(() => {
      this.unhold();
      if (this.#execs.get(exec.id) !== exec) return;
      exec.cache = { lists: new Map(), rows: new Map() };
      this.#inflight++;
      void this.#rerun(exec, this.server.storage.version, { added: [], removed: [] }, true)
        .then(() => this.#retries.delete(exec))
        .catch((again: unknown) => this.#failed(exec, again))
        .finally(() => {
          this.#inflight--;
          if (this.#inflight === 0) {
            const resolve = this.#idleResolve;
            this.#idleResolve = undefined;
            resolve?.();
          }
        });
    }, 250 * 2 ** (attempt - 1));
    // Not unref'd: `idle()` waits for it, and it is bounded (three tries).
    void timer;
  }

  readonly #retries = new WeakMap<Exec, number>();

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
      // A find's own keys: a row it reached but its callers may not see
      // cannot change its result, so it does not wake it this way.
      for (const pair of pairsOf(change.entity)) {
        const split = pair.indexOf("\u0000");
        this.#collect(out, keyAVA(pair.slice(0, split), pair.slice(split + 1), change.attribute), change.entity);
      }
      const ranges = this.#ranges.get(change.attribute);
      if (!ranges) continue;
      for (const entry of ranges) {
        if (!change.values.some((value) => encodedInRange(value, entry.range))) continue;
        // A scoped range wakes only on a row that holds its scope equality.
        const scope = entry.range.scope;
        if (scope && !pairsOf(change.entity).has(`${scope.filter}\u0000${scope.value}`)) continue;
        if (scope && entry.exec.hidden?.has(change.entity)) continue;
        out.add(entry.exec);
      }
    }
    return out;
  }

  #collect(out: Set<Exec>, key: string, hiddenTo?: Id): void {
    const set = this.#byKey.get(key);
    if (!set) return;
    for (const exec of set) {
      if (hiddenTo !== undefined && exec.hidden?.has(hiddenTo)) continue;
      out.add(exec);
    }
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

  /** Point keys from `exec.pointKeys` to `next`: out the ones gone, in the new ones. */
  #reindexKeys(exec: Exec, next: ReadonlySet<string>): void {
    for (const key of exec.pointKeys) {
      if (next.has(key)) continue;
      const set = this.#byKey.get(key);
      if (!set) continue;
      set.delete(exec);
      if (set.size === 0) this.#byKey.delete(key);
    }
    for (const key of next) {
      let set = this.#byKey.get(key);
      if (!set) this.#byKey.set(key, (set = new Set()));
      set.add(exec);
    }
    exec.pointKeys = [...next];
  }

  #indexRanges(exec: Exec): void {
    for (const range of exec.ranges) {
      let list = this.#ranges.get(range.predicate);
      if (!list) this.#ranges.set(range.predicate, (list = []));
      list.push({ exec, range });
    }
  }

  #unindexRanges(exec: Exec): void {
    for (const range of exec.ranges) {
      const list = this.#ranges.get(range.predicate);
      if (!list) continue;
      const next = list.filter((entry) => entry.exec !== exec);
      if (next.length === 0) this.#ranges.delete(range.predicate);
      else this.#ranges.set(range.predicate, next);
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
   * The live run whose answers are this caller's, for this query and args. A
   * run that asked "who I am" is filed by whose it is: one lookup, where
   * answering every such run's questions was quadratic in the number of users.
   */
  /**
   * `run`: the run a reconnecting client's cursor is from. When it still
   * stands and the caller answers its questions as it was filed, it is
   * theirs: one run's questions asked, not every shape's in the group. In
   * the reconnect storm, every client asking again, finding a run asked
   * hundreds of urgent lists' questions per watch.
   */
  #find(query: AnyFunctionQuery, argsKeyValue: string, actorId: Id, run?: number): Exec | undefined {
    const group = this.#groups.get(groupKey(query.hash, argsKeyValue));
    if (!group) return undefined;
    const asker = this.#asker(actorId);
    try {
      if (run !== undefined) {
        const named = this.#execs.get(`${query.hash}\u0000${argsKeyValue}\u0000${run}`);
        if (named && named.filed && asker.answers(named.facts) === named.answers) return named;
      }
      const own = group.mine.get(actorId);
      if (own && asker.answers(own.facts) === own.answers) return own;
      // A run is shared to save work, not for correctness: asking a caller
      // every shape's questions, a thousand urgent lists' at 3000 people,
      // held the main thread for seconds when many callers needed a run at
      // once. The shapes that matched lately go first, then a bounded number
      // more; past that the caller gets a run of their own.
      const recent = (group.recent ??= []);
      const tried = new Set<string>();
      for (const key of recent) {
        const shape = group.shapes.get(key);
        if (!shape) continue;
        tried.add(key);
        const exec = shape.runs.get(asker.answers(shape.facts));
        if (exec) return this.#matched(group, key, exec);
      }
      let budget = FIND_SHAPES;
      for (const [key, shape] of group.shapes) {
        if (tried.has(key)) continue;
        if (budget-- <= 0) break;
        const exec = shape.runs.get(asker.answers(shape.facts));
        if (exec) return this.#matched(group, key, exec);
      }
      return undefined;
    } finally {
      asker.done();
    }
  }

  /** A shape that just matched a caller goes to the front of the group's recent ones. */
  #matched(group: RunGroup, key: string, exec: Exec): Exec {
    const recent = group.recent!;
    const at = recent.indexOf(key);
    if (at !== 0) {
      if (at > 0) recent.splice(at, 1);
      recent.unshift(key);
      if (recent.length > RECENT_SHAPES) recent.pop();
    }
    return exec;
  }

  #file(exec: Exec): void {
    const key = groupKey(exec.hash, exec.argsKey);
    let group = this.#groups.get(key);
    if (!group) this.#groups.set(key, (group = { shapes: new Map(), mine: new Map() }));
    const me = whose(exec);
    if (me !== undefined) {
      // A twin with the same answers keeps the place: newcomers join it, and
      // this run serves the callers it has.
      if (group.mine.has(me)) {
        exec.filed = false;
        return;
      }
      group.mine.set(me, exec);
      exec.filed = true;
      return;
    }
    let shape = group.shapes.get(exec.shape);
    if (!shape) group.shapes.set(exec.shape, (shape = { facts: exec.facts, runs: new Map() }));
    if (shape.runs.has(exec.answers)) {
      exec.filed = false;
      return;
    }
    shape.runs.set(exec.answers, exec);
    exec.filed = true;
  }

  #unfile(exec: Exec): void {
    if (!exec.filed) return;
    exec.filed = false;
    const key = groupKey(exec.hash, exec.argsKey);
    const group = this.#groups.get(key);
    if (!group) return;
    const me = whose(exec);
    if (me !== undefined) {
      if (group.mine.get(me) === exec) group.mine.delete(me);
    } else {
      const shape = group.shapes.get(exec.shape);
      if (!shape || shape.runs.get(exec.answers) !== exec) return;
      shape.runs.delete(exec.answers);
      if (shape.runs.size === 0) group.shapes.delete(exec.shape);
    }
    if (group.shapes.size === 0 && group.mine.size === 0) this.#groups.delete(key);
  }

  /**
   * The run this caller joins: a live one whose answers are theirs, or a new
   * one. A first run in flight for the same query and args may turn out to
   * be theirs, so it is waited for first; a query that reads `actor` is
   * nobody else's, and does not wait.
   */
  async #ensure(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    argsKeyValue: string,
    actorId: Id,
    add: number,
  ): Promise<Exec> {
    const group = groupKey(query.hash, argsKeyValue);
    for (;;) {
      const existing = this.#find(query, argsKeyValue, actorId);
      if (existing) {
        existing.actors.set(actorId, (existing.actors.get(actorId) ?? 0) + add);
        return existing;
      }
      const flights = query.readsMe ? undefined : this.#starting.get(group);
      if (!flights || flights.size === 0) break;
      await Promise.allSettled([...flights]);
    }
    let flights = this.#starting.get(group);
    if (!flights) this.#starting.set(group, (flights = new Set()));
    const own = flights;
    const flight: Promise<Exec> = this.#start(query, args, argsKeyValue, actorId, add).finally(() => {
      own.delete(flight);
      if (own.size === 0 && this.#starting.get(group) === own) this.#starting.delete(group);
    });
    own.add(flight);
    return flight;
  }

  async #start(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    argsKeyValue: string,
    actorId: Id,
    add: number,
  ): Promise<Exec> {
    const cache: FindCache = { lists: new Map(), rows: new Map() };
    const out = (await this.#execute(query, args, actorId, cache))!;
    const asked = [...out.facts.asked.values()];
    const shape = shapeOf(asked);
    const answers = answersOf(asked);
    // Another first run, finished meanwhile, asked the same and got the same.
    const group = this.#groups.get(groupKey(query.hash, argsKeyValue));
    const me = asked.find((fact) => fact.key === "me")?.answer;
    const twin = me !== undefined ? group?.mine.get(me) : group?.shapes.get(shape)?.runs.get(answers);
    if (twin) {
      twin.actors.set(actorId, (twin.actors.get(actorId) ?? 0) + add);
      this.#answers(asked, actorId);
      return twin;
    }
    const exec = this.#adopt(query, args, actorId, out, add, cache, asked, shape, answers);
    this.#file(exec);
    this.#index(exec);
    // Remember what this caller's answers read, so a write that changes one finds them.
    this.#answers(asked, actorId);
    return exec;
  }

  /** Take `count` of a caller's watches off a run, and end the run when nobody is left. */
  #releaseFrom(exec: Exec, actorId: Id, count: number): void {
    const next = (exec.actors.get(actorId) ?? 0) - count;
    if (next > 0) {
      exec.actors.set(actorId, next);
      return;
    }
    exec.actors.delete(actorId);
    exec.lastActor = actorId;
    this.#latest.delete(`${actorId}\u0000${exec.id}`);
    if (exec.actors.size === 0) this.#linger(exec);
  }

  /**
   * Keep a run everyone has left for a while (`fnLingerMs`, 5 s) before retiring it. A
   * dropped connection releases its watches, and the client is back a moment
   * later asking again with its cursor: kept, the run answers with what
   * changed since. Retired at once, every run of every client a network blip
   * touched was started again from scratch (1,800 at once in the simulator's
   * storm). Kept, it re-runs on writes as the last caller to leave, so its
   * answers are still theirs.
   */
  #linger(exec: Exec): void {
    if (this.#lingerMs <= 0) {
      this.#retire(exec);
      return;
    }
    if (exec.lingering) clearTimeout(exec.lingering);
    exec.lingering = setTimeout(() => {
      exec.lingering = undefined;
      if (exec.actors.size === 0) this.#retire(exec);
    }, this.#lingerMs);
    exec.lingering.unref?.();
  }

  #retire(exec: Exec): void {
    if (exec.lingering) {
      clearTimeout(exec.lingering);
      exec.lingering = undefined;
    }
    if (this.#execs.get(exec.id) !== exec) return;
    this.#unindex(exec);
    this.#unfile(exec);
    this.#execs.delete(exec.id);
  }

  #adopt(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    actorId: Id,
    out: RunOutcome,
    count: number,
    cache: FindCache,
    facts: CallerFact[],
    shape: string,
    answers: string,
  ): Exec {
    const key = argsKey(args);
    const seq = this.#nextExec++;
    const id = `${query.hash}\u0000${key}\u0000${seq}`;
    const exec: Exec = {
      id,
      seq,
      hash: query.hash,
      args,
      argsKey: key,
      query,
      facts,
      shape,
      answers,
      filed: false,
      pointKeys: [...out.read.keys],
      ranges: out.read.ranges,
      ...(out.read.exact ? { exact: out.read.exact } : {}),
      result: out.result,
      resultJson: out.resultJson,
      ...(out.elements ? { elements: out.elements } : {}),
      triples: out.triples,
      serverOnly: isServerOnly(out.triples, out.resultJson),
      ...(out.hidden ? { hidden: out.hidden } : {}),
      version: out.version,
      history: [{ version: out.version, added: [], removed: [] }],
      widened: out.read.widened,
      cache,
      actors: new Map([[actorId, count]]),
      factsSource: out.facts,
      keysFrom: out.read.keys,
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
   * current, so it goes ahead of a first run for a new watch that arrived up
   * to UPDATE_HEAD_START_MS before it: during a burst of connections, open
   * screens do not wait behind every newcomer's first load. Older than that,
   * the first run goes first. A fixed share of turns (one first run after
   * every 8 re-runs) starved new watches for half a minute when writes woke
   * hundreds of re-runs each.
   */
  #lanes: { update: { start: () => void; at: number }[]; first: { start: () => void; at: number }[] } = { update: [], first: [] };
  #running = false;

  #next(): void {
    if (this.#running) return;
    const lanes = this.#lanes;
    const first = lanes.first[0];
    const update = lanes.update[0];
    const takeFirst = first !== undefined && (update === undefined || first.at + UPDATE_HEAD_START_MS < update.at);
    const next = takeFirst ? lanes.first.shift() : lanes.update.shift();
    if (!next) return;
    this.#running = true;
    next.start();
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
    const queuedAt = tracing() ? performance.now() : 0;
    await new Promise<void>((start) => {
      this.#lanes[lane].push({ start, at: performance.now() });
      this.#next();
    });
    // How long it waited for its turn: queueing, not work.
    if (queuedAt) tracePhase(lane === "update" ? "waitUpdate" : "waitFirst", performance.now() - queuedAt);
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
    actorId: Id,
    cache?: FindCache,
    written?: ReadonlyMap<string, ReadonlySet<string>> | (() => ReadonlyMap<string, ReadonlySet<string>>),
    skip?: () => boolean,
  ): Promise<RunOutcome | null> {
    const pool = this.#workers();
    if (pool) return this.#executeOn(pool, query, args, actorId, cache, written, skip);
    let out: ExecutedQuery | null = null;
    // Every change taken so far: an attempt that is tried again keeps them.
    let taken: Map<string, Set<string>> | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      let version = 0;
      const facts = new CallerFacts();
      // A run with `written` is a re-run after a write, for a watch already open.
      out = await this.#inTurn(async () => {
        version = this.server.storage.version;
        // Decided when its turn comes, not when it was queued.
        if (skip?.()) return null;
        const now = typeof written === "function" ? written() : written;
        if (now) {
          taken ??= new Map();
          for (const [entity, predicates] of now) {
            const known = taken.get(entity);
            if (known) for (const predicate of predicates) known.add(predicate);
            else taken.set(entity, new Set(predicates));
          }
        }
        const writtenNow = taken;
        return executeFunctionQuery({
          query,
          args,
          store: this.server.storage,
          schema: this.server.built,
          limits: this.#limits,
          widen: true,
          access: (log) => this.#access(log, actorId, facts),
          actorId,
          cache,
          written: writtenNow,
        });
      }, written !== undefined ? "update" : "first");
      if (!out) return null;
      if (this.server.storage.version === version) return Object.assign(out, { facts, version });
    }
    throw new FnQueryError(
      "failed",
      `Function query "${query.hash}" did not settle; writes landed while it ran.`,
    );
  }

  #access(log: Parameters<typeof recordingReadable>[1], actorId: Id, facts?: CallerFacts) {
    const recording: Readable = recordingReadable(this.server.storage, log);
    return {
      actorId,
      ...(facts ? { facts } : {}),
      canSee: (subject: Id) => {
        const entity = this.server.built.entities[subjectEntityName(subject)];
        if (!entity) return false;
        return accessAllows(recording, entity, actorId, subject, facts);
      },
    };
  }

  #parse(message: FnRequestMessage) {
    this.#checkSchema(message.schema);
    const args = assertJsonArgs(message.args);
    const query = this.#require(message.hash);
    return { query, args, argsKey: argsKey(args) };
  }

  #handoff(exec: Exec, since?: number): FnResultMessage {
    const reply = this.#syncReply(exec, since);
    const known = reply === exec.snapshot?.message ? exec.snapshot.bytes : undefined;
    return this.#account(reply, known);
  }

  #require(hash: string): AnyFunctionQuery {
    const parsed = parseWireHash(hash);
    if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) {
      throw new SchemaMismatchError();
    }
    const query = this.#registry.get(parsed.ast);
    if (!query) {
      throw new FnQueryError(
        "unknown_query",
        `Unknown function query "${parsed.ast}". The server only runs queries registered at build time.`,
      );
    }
    return query;
  }

  #checkSchema(schema: string): void {
    if (!this.server.acceptedSchemas.has(schema)) throw new SchemaMismatchError();
  }

  #deliver(actorId: Id, exec: Exec, message: FnUpdateMessage): void {
    this.#deliverAll(exec, message, actorId);
  }

  /**
   * One JSON string for every subscriber of this execution. The transport
   * writes that string; it does not encode the message again per socket.
   */
  #deliverAll(exec: Exec, full: FnUpdateMessage, only?: Id, sameCover = false): void {
    const profiling = profileOn();
    const targets: Id[] = only ? [only] : [...exec.actors.keys()];
    const subKey = `${exec.query.hash}\u0000${exec.argsKey}`;
    // Without the read set when it is the one the last update carried: a
    // connection on this run has it. One that connects later is sent `full`.
    const message = sameCover ? withoutCover(full) : full;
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
    for (const actorId of targets) {
      const sends = this.#sends.get(actorId);
      if (!sends || sends.size === 0) {
        this.#latest.set(`${actorId}\u0000${exec.id}`, full.patch ? withoutPatch(full, exec.result) : full);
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
          actorId,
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
    if (exec.serverOnly) {
      const message: FnResultMessage = {
        kind: "fnResult",
        hash: exec.hash,
        argsKey: exec.argsKey,
        run: exec.seq,
        version: exec.version,
        cursor: exec.version,
        result: exec.result,
        resultHash: hashResult(exec.resultJson),
        reset: true,
        triples: [],
        serverOnly: true,
      };
      if (since === undefined) exec.snapshot = { message, bytes: JSON.stringify(message).length };
      return message;
    }
    const read = { keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened };
    const covered = coveredKeys(read);
    const base = {
      kind: "fnResult" as const,
      hash: exec.hash,
      argsKey: exec.argsKey,
      run: exec.seq,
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
    if (isServerOnly(out.triples, out.resultJson)) {
      return { kind: "fnResult", hash, argsKey: key, version, cursor: version, result: out.result, resultHash: hashResult(out.resultJson), reset: true, triples: [], serverOnly: true };
    }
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

/** Live runs of one query with one args. */
type RunGroup = {
  /** By the questions asked, then the answers. */
  shapes: Map<string, { facts: CallerFact[]; runs: Map<string, Exec> }>;
  /** Shapes that matched a caller lately, latest first: tried before the rest. */
  recent?: string[];
  /** Runs that asked "who I am", by whose they are. */
  mine: Map<Id, Exec>;
};

/** Whose a run is, when it asked "who I am". */
function whose(exec: Exec): Id | undefined {
  return exec.facts.find((fact) => fact.key === "me")?.answer;
}

/**
 * Whether a run's result goes out without its triples: when they are many,
 * and far more than the result they produce. A count over 1,300 issues sent
 * 2,500 triples (100 KB) to every client showing one number, and a diff of
 * them on every write. The client then shows the result as is, and never
 * runs that query itself.
 */
function isServerOnly(triples: readonly Triple[], resultJson: string): boolean {
  return triples.length > SERVER_ONLY_TRIPLES && triples.length * TRIPLE_BYTES > resultJson.length * SERVER_ONLY_RATIO;
}

const SERVER_ONLY_TRIPLES = 256;
const SERVER_ONLY_RATIO = 8;
/** A rough size of one triple on the wire, to weigh triples against the result. */
const TRIPLE_BYTES = 48;

/** A server-only run's whole answer: the result, and no triples (releasing any the client held). */
function serverOnlyFrame(exec: Exec): FnUpdateMessage {
  return {
    kind: "fn",
    hash: exec.hash,
    argsKey: exec.argsKey,
    run: exec.seq,
    version: exec.version,
    cursor: exec.version,
    resultHash: hashResult(exec.resultJson),
    result: exec.result,
    reset: true,
    triples: [],
    serverOnly: true,
  };
}

/** What a run's execution returned, what it asked about its caller, and the store version it read. */
type RunOutcome = ExecutedQuery & {
  facts: CallerFacts;
  version: number;
  /** From a worker: what changed in the triples since `changesFrom`, the triples of the reply before. */
  changes?: { added: Triple[]; removed: Triple[] };
  changesFrom?: Triple[];
};

/**
 * A query worker thread. Run from TypeScript source through tsx, the worker
 * registers tsx before loading anything: a loader on this thread does not
 * reach a worker, and Node's own type stripping does not take this source.
 */
function startWorker(workerData: { path: string; module: string; limits: FnLimits }): Worker {
  const source = import.meta.url.endsWith(".ts");
  const entry = new URL(source ? "./fnworker.ts" : "./fnworker.js", import.meta.url).href;
  let tsx: string | undefined;
  if (source) {
    try {
      tsx = import.meta.resolve("tsx/esm/api");
    } catch {
      tsx = undefined;
    }
  }
  if (!tsx) return new Worker(new URL(entry), { workerData });
  const boot = `import(${JSON.stringify(tsx)}).then(({ register }) => { register(); return import(${JSON.stringify(entry)}); });`;
  return new Worker(boot, { eval: true, workerData });
}

/** Worker threads that run queries: a module exporting `app` and `queries`, and how many. */
export type FnWorkerOptions = { count: number; module: string | URL };

/**
 * A cache's state as of the worker's last reply. What a reply leaves as it
 * was stays the same object: the triples array, a snapshot of the keys, the
 * facts, so a run can tell "unchanged" by identity.
 */
type Mirror = { seq: number; triples: Map<string, Triple>; keys: Set<string>; array: Triple[]; keysSnapshot: ReadonlySet<string>; facts?: CallerFacts };

type WorkerPool = {
  workers: Worker[];
  calls: Map<number, { resolve: (result: WorkerResult) => void; reject: (error: unknown) => void }>;
  next: number;
  handles: WeakMap<FindCache, number>;
  handle: number;
  /** Each cache's triples and keys as of the worker's last reply for it. */
  mirrors: WeakMap<FindCache, Mirror>;
  dropped: FinalizationRegistry<number>;
};

function groupKey(hash: string, argsKeyValue: string): string {
  return `${hash}\u0000${argsKeyValue}`;
}

/** The questions a run asked, in order: where it is filed. */
function shapeOf(facts: readonly CallerFact[]): string {
  return facts.map((fact) => fact.key).join("\u0001");
}

/** The answers it got, in the same order. */
function answersOf(facts: readonly CallerFact[]): string {
  return facts.map((fact) => fact.answer).join("\u0001");
}

/** The whole result, replacing what the client holds. */
function resetMessage(exec: Exec): FnUpdateMessage {
  if (exec.serverOnly) return serverOnlyFrame(exec);
  return {
    kind: "fn",
    hash: exec.hash,
    argsKey: exec.argsKey,
    run: exec.seq,
    version: exec.version,
    cursor: exec.version,
    resultHash: hashResult(exec.resultJson),
    result: exec.result,
    reset: true,
    triples: exec.triples,
    covered: coverOf(exec),
    ...(exec.exact ? { exact: [...exec.exact] } : {}),
  };
}

/**
 * A run's covered keys, as sent with an update: worked out once per key list
 * (replaced, not changed, when its keys change) when it has no ranges and is
 * not widened, the usual case; otherwise each time.
 */
function coverOf(exec: Exec): string[] {
  if (exec.ranges.length > 0 || exec.widened) return coveredKeys({ keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened });
  let cover = covers.get(exec.pointKeys);
  if (!cover) covers.set(exec.pointKeys, (cover = coveredKeys({ keys: new Set(exec.pointKeys), ranges: [], widened: false })));
  return cover;
}

const covers = new WeakMap<readonly string[], string[]>();

/** A run's question keys, by its facts array (replaced, not changed, when a run is refiled). */
const factKeySets = new WeakMap<readonly CallerFact[], ReadonlySet<string>>();

function factKeysOf(facts: readonly CallerFact[]): ReadonlySet<string> {
  let keys = factKeySets.get(facts);
  if (!keys) factKeySets.set(facts, (keys = new Set(facts.map((fact) => fact.key))));
  return keys;
}

/** Questions asked on top of ones already known: `asked` holds only the new. */
class OverlayFacts extends CallerFacts {
  readonly #known: ReadonlySet<string>;
  constructor(known: ReadonlySet<string>) {
    super();
    this.#known = known;
  }
  override has(key: string): boolean {
    return this.#known.has(key) || super.has(key);
  }
  override add(fact: CallerFact): void {
    if (!this.#known.has(fact.key)) super.add(fact);
  }
}

/** The rows a run has sent triples of: each one shown to its callers. */
const shownSubjects = new WeakMap<Triple[], Set<string>>();

/** The caller a run is re-run as. Everyone on it gives the same answers, so any of them. */
function actorFrom(exec: Exec): Id {
  return exec.actors.keys().next().value ?? exec.lastActor ?? "system";
}

/** Shapes of a group tried, past its recent ones, before a caller gets a run of their own. */
const FIND_SHAPES = 64;
/** Shapes that matched lately, tried first. */
const RECENT_SHAPES = 32;

/** How long a run everyone has left is kept, for them to come back to. */
const LINGER_MS = 5_000;

const FACT_HISTORY = 8;

const NO_CHANGE = { added: [] as Triple[], removed: [] as Triple[] };

/** The client's cursor, when it is one of this run's versions. */
function sinceFor(exec: Exec, message: FnRequestMessage): number | undefined {
  if (message.run !== undefined && message.run !== exec.seq) return undefined;
  return message.since;
}

/** The same update without its read set: the receiver keeps the one it has. */
function withoutCover(message: FnUpdateMessage): FnUpdateMessage {
  const { covered: _covered, exact: _exact, ...rest } = message;
  return rest;
}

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
  const splices = resultSplices(previousElements, out.elements);
  if (!splices) return { result: out.result };
  // Inserted rows are taken from the new list in order: each splice's rows
  // follow the rows kept before it.
  let bytes = 0;
  let shift = 0;
  const sent: { at: number; remove: number; insert: unknown[] }[] = [];
  for (const splice of splices) {
    const from = splice.at + shift;
    for (let i = from; i < from + splice.insert; i++) bytes += out.elements[i]!.length + 1;
    sent.push({ at: splice.at, remove: splice.remove, insert: out.result.slice(from, from + splice.insert) });
    shift += splice.insert - splice.remove;
  }
  if (bytes * 2 > out.resultJson.length) return { result: out.result };
  return { patch: { base: hashResult(previousJson), splices: sent } };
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
