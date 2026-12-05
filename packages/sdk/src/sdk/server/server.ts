/**
 * The server half of the SDK.
 *
 * Deliberately transport-agnostic: it takes a message in and gives a message back.
 * Whether those arrive over HTTP, a WebSocket, or a function call in a test is not
 * its problem — see ./http.ts for the Node HTTP binding.
 */

import { assertRolePaths, flagFields } from "../shared/access.ts";
import { rolesGuard, type Guard } from "./guard.ts";
import { authSubject, isAuthPredicate, isAuthSubject, shareAuthMemory } from "../shared/auth.ts";
import { ConnectionAuth } from "./auth.ts";
import { mergeCollabUpdate, collabPlainText } from "../shared/collab.ts";
import {
  FieldBuilder,
  predicateOf,
  subjectEntityName,
  type AnyApp,
  type AuthOf,
  type BuiltSchema,
  type Schema,
} from "../shared/schema.ts";
import { MemoryStorage, type StorageAdapter } from "../shared/storage.ts";
import { collectPayloadTriples } from "../shared/query.ts";
import { compileOperations, Transaction } from "../shared/transaction.ts";
import type { Id } from "../shared/types.ts";
import {
  SchemaMismatchError,
} from "../shared/protocol.ts";
import type {
  AckMessage,
  CollabMessage,
  CollabResultMessage,
  QueryMessage,
  QueryResultMessage,
  RejectMessage,
  RoomMessage,
  StreamMessage,
  TransactMessage,
} from "../shared/protocol.ts";
import { withDelta } from "../shared/store.ts";
import { isEmptyDelta, type Delta, type LogEntry, type Readable, type Triple } from "../shared/types.ts";
import { tripleKey } from "../shared/value.ts";
import { profileAdd, profileCount, profileOn } from "../shared/profile.ts";
import { tracePhase } from "./writetrace.ts";
import type { MutationRegistry } from "../shared/fnmutate.ts";
import { MutationHost } from "./fnmutate.ts";
import { FunctionQueryHost } from "./fnquery.ts";
import type { InspectEvent, InspectState } from "./inspect.ts";
import type { QueryRegistry, FnLimits } from "../shared/fnquery.ts";

export type TripleServerOptions<A extends AnyApp = AnyApp> = {
  /** The app — `Schema.configure(...).build({...})`, the same object clients hold. */
  app: A;
  /** Defaults to in-memory. Swap for SQLite/Postgres behind the same interface (§5). */
  storage?: StorageAdapter;
  /**
   * The server's history+policy generation (SPEC §7.3). Clients that reconnect and
   * see a different epoch drop their cache and re-query. Defaults to process start,
   * so a restarted in-memory server (reseeded, versions reset) or a policy deploy
   * never leaves reconnecting clients on stale data. Pin it explicitly when the
   * storage is durable and the policy unchanged.
   */
  epoch?: number;
  /**
   * Prior schema generations this build still serves correctly (§7.3) — the expand
   * phase of a migration lists the pre-expand hash here so already-deployed clients
   * keep working; the contract phase drops it, freezing the stragglers. Empty means
   * hard-freeze on any change. The migration actor knows what broke; this is where
   * they say so.
   */
  compatibleSchemas?: string[];
  /**
   * §7.3 — the compaction POLICY: keep at least this many log entries; older ones
   * are forgotten once per that many commits. The store is the snapshot, so
   * compaction never loses data — only replayability: a subscriber whose cursor
   * predates the floor gets `resync` and re-queries from state (built, §7.4).
   * Omit to retain the full log. Meaningless without an adapter `compact`.
   */
  retainLog?: number;
  /**
   * §6.11 — functions this build may run, keyed by source hash. Omit and every
   * function-query request is an unknown hash. The client never sends code.
   */
  queries?: QueryRegistry;
  /** Registered mutations, keyed by source hash. Omit and every mutate is unknown. */
  mutations?: MutationRegistry;
  /** Per-run caps for function queries. Defaults are in `defaultFnLimits`. */
  fnLimits?: Partial<FnLimits>;
  /**
   * Hear what the server does, for tools: commits, which runs a write woke,
   * re-runs, what each connection was sent. See `inspectState()` for a
   * snapshot. Off when omitted, at the cost of one check per hook.
   */
  inspect?: (event: InspectEvent) => void;
};

type Subscriber = {
  actor: Id;
  /**
   * `encoded` is set when this message was JSON-encoded once for every
   * subscriber of a shared function execution. Write those bytes. Do not
   * stringify `message` again.
   */
  send: (message: StreamMessage, encoded?: string) => void;
};

/** A write waiting for the next flush. */
type QueuedWrite = {
  mutationId: string;
  actor: Id;
  delta: Delta;
  fanOut: { subscribers: [Subscriber, Delta][]; ackDelta?: Delta };
  resolve: (message: AckMessage | RejectMessage) => void;
  enqueuedAt: number;
  prepareMs: number;
};

export class TripleServer<A extends AnyApp = AnyApp> {
  /** The flat predicate map (`"todo/text" → Field`) the runtime layers consume. */
  schema!: Schema;
  /** The built schema: the entity registry function queries read rows through (§6.11). */
  built!: BuiltSchema;
  readonly storage: StorageAdapter;
  /** §6.11 — registered function queries. Always present; empty unless `queries` was passed. */
  readonly functions: FunctionQueryHost;
  /** Registered function mutations. Always present; empty unless `mutations` was passed. */
  readonly mutations: MutationHost;
  /** Auth rows for live connections, and `upsert` / `delete` from a verified token. */
  readonly auth: ConnectionAuth<AuthOf<A>>;
  /** Every access check: the roles and rules on the models. */
  #guard: Guard | undefined;

  /** The access checks this server makes. Undefined when the app has no rules. */
  get guard(): Guard | undefined {
    return this.#guard;
  }

  readonly epoch: number;
  /** This build's schema generation (§7.3). */
  schemaHash!: string;
  /** Generations this build accepts: its own plus `compatibleSchemas`. */
  acceptedSchemas!: ReadonlySet<string>;

  readonly #subscribers = new Set<Subscriber>();
  /** How many streams each actor has. Join and leave are O(1); they do not walk the set. */
  readonly #actorStreams = new Map<Id, number>();
  /** Ephemeral room presence. Not stored, not logged. */
  readonly #roomState = new Map<string, Map<Id, unknown>>();
  readonly #roomWatch = new Map<string, Set<Id>>();
  /** Per entity name, the predicates of its required fields (§4.5). */
  readonly #required = new Map<string, string[]>();
  readonly #retainLog: number | undefined;

  constructor(options: TripleServerOptions<A>) {
    this.storage = options.storage ?? new MemoryStorage();
    this.#retainLog = options.retainLog;
    this.epoch = options.epoch ?? this.storage.epoch ?? Date.now();
    this.#adopt(options);
    this.auth = new ConnectionAuth<AuthOf<A>>(this);
    this.functions = new FunctionQueryHost(this, options.queries, options.fnLimits);
    this.#inspect = options.inspect;
    this.functions.inspect = options.inspect;
    this.mutations = new MutationHost(this, options.mutations);
  }

  /**
   * §7.3 — swap the schema (and its rules) IN PLACE: the storage, the log, the
   * epoch and every open stream stay. Subscribers get a fresh `hello` naming the
   * new generation and what it still accepts, so a client on a compatible
   * generation keeps working and one that is not freezes (§7.3). This is how a
   * running server takes a new schema without a restart.
   */
  reload(options: Pick<TripleServerOptions<A>, "app" | "compatibleSchemas">): void {
    this.#adopt(options);
    for (const subscriber of this.#subscribers) {
      subscriber.send({
        kind: "hello",
        epoch: this.epoch,
        version: this.storage.version,
        schema: this.schemaHash,
        compatible: [...this.acceptedSchemas],
      });
    }
  }

  #adopt(options: Pick<TripleServerOptions<A>, "app" | "compatibleSchemas">): void {
    const app = options.app.schema;
    this.built = app;
    this.schema = app.flat;
    // One guard answers every path.
    this.#guard = rolesGuard(app);
    this.schemaHash = app.hash;
    assertRolePaths(app.entities);
    this.acceptedSchemas = new Set([this.schemaHash, ...(options.compatibleSchemas ?? [])]);
    this.#required.clear();
    for (const [name, entity] of Object.entries(app.entities)) {
      const required = Object.entries(entity)
        .filter((entry): entry is [string, FieldBuilder<never, boolean, boolean>] => entry[1] instanceof FieldBuilder)
        .filter(([, builder]) => !builder.field.multiple && !builder.field.optional)
        .map(([field]) => `${name}/${field}`);
      this.#required.set(name, required);
    }
  }

  /**
   * SPEC §7.5 — answer a query with the triples needed to evaluate it locally,
   * filtered to what this actor may read (§10).
   *
   * The filter is pushed INTO the scan rather than applied to the result, so an
   * entity you cannot see never becomes a root and never leaks through a count.
   */
  query(message: QueryMessage, actor: Id): QueryResultMessage {
    if (!this.acceptedSchemas.has(message.schema)) throw new SchemaMismatchError();
    const canRead = this.#guard?.filterFactory(this.storage)(actor);

    return {
      kind: "queryResult",
      version: this.storage.version,
      triples: collectPayloadTriples(this.storage, message.payload, canRead),
    };
  }

  /**
   * SPEC §7.2 — server authority. The client proposes; we decide.
   *
   * `actor` is supplied by the transport, which authenticated the connection — it
   * is NOT read off the message, because the client controls that (SPEC §7.4).
   */
  transact(message: TransactMessage, actor: Id): AckMessage | RejectMessage {
    // Only registered mutations write unless the app opted in: an invariant a
    // mutation checks in code must not be skippable by sending operations.
    if (!this.built.rawWrites) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        code: "access",
        reason: "This app does not accept raw writes. Use a registered mutation, or Schema.configure({ rawWrites: true }).",
      };
    }
    return this.#transact(message, actor);
  }

  /** A raw write the server itself makes (collaborative text), whatever `rawWrites` says. */
  #transact(message: TransactMessage, actor: Id): AckMessage | RejectMessage {
    if (!this.acceptedSchemas.has(message.schema)) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: new SchemaMismatchError().message,
      };
    }
    let delta, deleted;
    try {
      // SPEC §9.1 — the wire carried intent; compile it against the truth.
      ({ delta, deleted } = compileOperations(this.storage, this.schema, message.operations));
    } catch (cause) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: cause instanceof Error ? cause.message : String(cause),
      };
    }

    if ([...delta.added, ...delta.removed].some((triple) => isAuthSubject(triple[0]) || isAuthPredicate(triple[1]))) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: "Clients cannot write $Auth.",
      };
    }

    if (this.#guard) {
      // Checked AFTER §9.1 normalization, so the server-derived removes are
      // authorized too. Per subject, per verb, all-or-nothing (§10.4).
      const reason = this.#guard.checkWrite(this.storage, actor, delta, deleted);
      if (reason) {
        return { kind: "reject", mutationId: message.mutationId, reason };
      }
    }

    {
      // §4.5 — required fields are a schema guarantee, so the types can claim
      // presence. Enforced here, after authorization, even with no policy set.
      const reason = this.#checkRequired(delta);
      if (reason) {
        return { kind: "reject", mutationId: message.mutationId, reason };
      }
    }

    const fanOut = this.#prepareFanOut(delta, actor);

    const entry = this.#applyNow(delta, actor);
    if (entry) this.#compactIfDue(entry.version);

    if (!entry) {
      // Nothing changed — every added triple was already present and every removed
      // one already absent. Still an ack: from the client's point of view its
      // intent holds, so it should drop the pending delta (SPEC §8.2).
      return {
        kind: "ack",
        mutationId: message.mutationId,
        version: this.storage.version,
        delta: { added: [], removed: [] },
      };
    }

    // The ack is the commit. Subscribers are pushed on the next turn, and
    // several commits in this turn share one frame per subscriber.
    this.functions.afterWrite(entry.delta, entry.version);
    this.#enqueueSend(fanOut.subscribers, entry.version, actor, entry.delta);

    // The ack's delta is the AUTHOR's visible view, including any visibility diffs
    // their own write caused (§10.6) — give an entity away and the ack carries the
    // removes that clean it out of your own cache.
    return {
      kind: "ack",
      mutationId: message.mutationId,
      version: entry.version,
      delta: fanOut.ackDelta ?? entry.delta,
    };
  }

  /**
   * Same authority as `transact`, but commits that arrive before the next turn
   * share one storage transaction and one query re-run. Each caller still waits
   * until that flush has landed, and each mutation still has its own version.
   */
  /** Committed store plus writes already queued for the next flush. */
  pendingReadable(): Readable {
    return this.#pendingView();
  }

  transactJoined(message: TransactMessage, actor: Id): Promise<AckMessage | RejectMessage> {
    const prepareStarted = performance.now();
    const prepared = this.#prepareTransact(message, actor);
    const prepareMs = performance.now() - prepareStarted;
    if (prepared.kind === "reject") return Promise.resolve(prepared);
    return new Promise((resolve) => {
      this.#group.push({
        mutationId: message.mutationId,
        actor,
        delta: prepared.delta,
        fanOut: prepared.fanOut,
        resolve,
        enqueuedAt: performance.now(),
        prepareMs,
      });
      // Flush at the end of this turn. Writes that arrive while a flush and
      // its re-runs are working queue up and share the next one, so batches
      // grow with load instead of every write waiting out a fixed window.
      this.#armWalk();
    });
  }

  #group: QueuedWrite[] = [];
  /** One re-run for every flush that landed before the walk starts. */
  #deliver: { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] } | undefined;
  #walkArmed = false;
  /**
   * Delta fan-out waiting for the next turn. Commits that land before it
   * runs collapse to one frame per subscriber at the latest version.
   */
  #outbound: { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] } | undefined;
  #outboundArmed = false;

  #pendingView(): Readable {
    return this.#group.reduce((view, item) => withDelta(view, item.delta), this.storage as Readable);
  }

  #prepareTransact(
    message: TransactMessage,
    actor: Id,
  ): { kind: "ok"; delta: Delta; fanOut: { subscribers: [Subscriber, Delta][]; ackDelta?: Delta } } | RejectMessage {
    if (!this.acceptedSchemas.has(message.schema)) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: new SchemaMismatchError().message,
      };
    }
    const view = this.#pendingView();
    let delta, deleted;
    try {
      ({ delta, deleted } = compileOperations(view, this.schema, message.operations));
    } catch (cause) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: cause instanceof Error ? cause.message : String(cause),
      };
    }
    if (this.#guard) {
      const reason = this.#guard.checkWrite(view, actor, delta, deleted);
      if (reason) return { kind: "reject", mutationId: message.mutationId, reason };
    }
    const required = this.#checkRequired(delta, view);
    if (required) return { kind: "reject", mutationId: message.mutationId, reason: required };
    return { kind: "ok", delta, fanOut: this.#prepareFanOut(delta, actor) };
  }

  readonly #inspect: ((event: InspectEvent) => void) | undefined;

  #inspectCommit(entry: LogEntry): void {
    this.#inspect?.({
      type: "commit",
      version: entry.version,
      actor: entry.actor,
      at: entry.at,
      added: entry.delta.added,
      removed: entry.delta.removed,
    });
  }

  /**
   * A snapshot for tools: every triple, every live execution with its read
   * set and who shares it, and every connection with what it watches.
   */
  inspectState(): InspectState {
    const { version, triples } = this.storage.snapshot();
    return { version, triples, ...this.functions.inspectState() };
  }

  #applyNow(delta: Delta, actor: Id): LogEntry | null {
    const entry = this.storage.apply(delta, actor);
    if (entry) {
      this.#guard?.applied?.(entry.delta);
      this.#inspectCommit(entry);
    }
    return entry;
  }

  /**
   * Commit the queued writes. Returns the step that acks them and queues their
   * delivery, which the caller runs once the commit is durable: at once for a
   * commit that flushed inline, after `storage.sync()` for a deferred one.
   */
  #flushGroup(defer = false): ((failed?: string) => void) | undefined {
    const batch = this.#group.splice(0);
    if (batch.length === 0) return undefined;
    const started = performance.now();
    const queueMs = batch.reduce((max, item) => Math.max(max, started - item.enqueuedAt), 0);
    const prepareMs = batch.reduce((sum, item) => sum + item.prepareMs, 0);
    tracePhase("queue", queueMs);
    tracePhase("prepare", prepareMs);
    tracePhase("batch", batch.length);
    let applied: (LogEntry | null)[];
    try {
      applied = this.storage.applyMany
        ? this.storage.applyMany(
            batch.map((item) => ({ delta: item.delta, actor: item.actor })),
            defer ? { defer: true } : undefined,
          )
        : batch.map((item) => this.storage.apply(item.delta, item.actor));
      for (const entry of applied) {
        if (!entry) continue;
        this.#guard?.applied?.(entry.delta);
        this.#inspectCommit(entry);
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      for (const item of batch) {
        item.resolve({ kind: "reject", mutationId: item.mutationId, reason });
      }
      return undefined;
    }
    return (failed) => this.#finishGroup(batch, applied, failed);
  }

  #finishGroup(batch: QueuedWrite[], applied: (LogEntry | null)[], failed?: string): void {
    if (failed !== undefined) {
      for (const item of batch) item.resolve({ kind: "reject", mutationId: item.mutationId, reason: failed });
      return;
    }
    const committed = applied.filter((entry): entry is LogEntry => entry !== null);
    for (const entry of committed) this.#compactIfDue(entry.version);
    if (committed.length > 0) {
      const merged = mergeDeltas(committed.map((entry) => entry.delta));
      const last = committed[committed.length - 1]!;
      const fan = this.#batchFanOut(batch, applied);
      if (fan && !isEmptyDelta(merged)) {
        // Acks below are the WAL flush. The walk waits until after the next
        // poll, so writes that arrive on the ack join this re-run instead of
        // each forcing their own.
        this.#queueDeliver({
          version: last.version,
          actor: fan.actor,
          delta: merged,
          subscribers: fan.subscribers,
        });
      } else if (fan) {
        // Nothing changed, but every subscriber's cursor still moves. That
        // frame joins any real push already waiting for this turn.
        this.#enqueueSend(fan.subscribers, last.version, fan.actor, merged);
      }
    }
    for (let index = 0; index < batch.length; index++) {
      const entry = applied[index];
      const item = batch[index]!;
      if (!entry) {
        item.resolve({
          kind: "ack",
          mutationId: item.mutationId,
          version: this.storage.version,
          delta: { added: [], removed: [] },
        });
        continue;
      }
      item.resolve({
        kind: "ack",
        mutationId: item.mutationId,
        version: entry.version,
        delta: item.fanOut.ackDelta ?? entry.delta,
      });
    }
  }

  #queueDeliver(part: { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] }): void {
    if (this.#deliver) {
      this.#deliver = mergeDeliver(this.#deliver, part);
      return;
    }
    this.#deliver = part;
    this.functions.hold();
  }

  /**
   * Schedule the walk on the far side of a poll. `setTimeout(0)` lands in the
   * next timers phase, and the `setImmediate` it queues runs in the check
   * phase after that iteration's poll has read the writes the acks unblocked.
   */
  #armWalk(): void {
    if (this.#walkArmed) return;
    this.#walkArmed = true;
    setImmediate(() => this.#walk());
  }

  /**
   * A deferred flush is on the disk's thread. Until it lands, no further walk
   * starts (writes that arrive queue up and share the next flush), no query
   * run starts, and a new subscriber is greeted only afterwards.
   */
  #syncing = false;
  /** Greetings for subscribers that connected while a flush was in flight. */
  #afterSync: (() => void)[] = [];

  #walk(): void {
    const began = performance.now();
    try {
      this.#walkOnce();
    } finally {
      tracePhase("walk", performance.now() - began);
    }
  }

  #walkOnce(): void {
    this.#walkArmed = false;
    if (this.#syncing) return;
    const defer = this.storage.sync !== undefined;
    const finishes: ((failed?: string) => void)[] = [];
    while (this.#group.length > 0) {
      const finish = this.#flushGroup(defer);
      if (finish) finishes.push(finish);
    }
    if (!defer || finishes.length === 0) {
      for (const finish of finishes) finish();
      this.#release();
      return;
    }
    this.#syncing = true;
    const durable = this.storage.sync!();
    this.functions.waitFor(durable);
    durable.then(
      () => {
        const began = performance.now();
        this.#syncing = false;
        for (const finish of finishes) finish();
        for (const greet of this.#afterSync.splice(0)) greet();
        this.#release();
        tracePhase("finish", performance.now() - began);
      },
      (cause: unknown) => {
        // The commits are in SQLite but not known to be on disk. Reject them
        // to their writers instead of acking, and keep serving.
        this.#syncing = false;
        console.error("triple-sdk: the WAL flush failed", cause);
        const reason = `The write could not be flushed to disk: ${cause instanceof Error ? cause.message : String(cause)}`;
        for (const finish of finishes) finish(reason);
        for (const greet of this.#afterSync.splice(0)) greet();
        this.#release();
      },
    );
  }

  /** Re-run and push what the flushes queued, then walk again if more is waiting. */
  #release(): void {
    const queued = this.#deliver;
    this.#deliver = undefined;
    if (queued) {
      // Queries first, then one push. A commit that landed during the walk
      // joins that push instead of going out ahead of it.
      this.functions.afterWrite(queued.delta, queued.version);
      this.#enqueueSend(queued.subscribers, queued.version, queued.actor, queued.delta);
      this.functions.unhold();
    }
    if (this.#deliver || this.#group.length > 0) this.#armWalk();
  }

  /**
   * SPEC §7.7 — register a live subscriber. Every committed delta is pushed to it,
   * filtered to what its actor may read. With `since` set, the log backlog after
   * that version is replayed first (§7.3) — filtered against the CURRENT state,
   * which is the best a replay can do (§10.6).
   */
  subscribe(
    actor: Id,
    send: (message: StreamMessage, encoded?: string) => void,
    since?: number,
  ): () => void {
    const subscriber: Subscriber = { actor, send };
    this.#subscribers.add(subscriber);
    this.auth.attach(subscriber);
    this.#actorStreams.set(actor, (this.#actorStreams.get(actor) ?? 0) + 1);

    // Greeting reads the log and the store. While a flush is in flight those
    // hold commits that are not on disk yet, so the greeting waits for it.
    const greet = () => {
      // §7.3 — HELLO IS ALWAYS FIRST on a stream: the epoch/schema handshake must be
      // settled before anything else is interpreted.
      send({
        kind: "hello",
        epoch: this.epoch,
        version: this.storage.version,
        schema: this.schemaHash,
        compatible: [...this.acceptedSchemas],
      });
      // §6.11 — function-query updates ride this stream, after hello.
      this.functions.attach(actor, send);

      // A connection join is not broadcast. Telling every existing subscriber
      // about every join is O(N²), and it is not presence: room presence notifies
      // only the people in that room. The newcomer can read `online` if it asks;
      // nobody else is woken.

      if (since !== undefined) {
        const entries = this.storage.entriesSince(since);
        if (entries === null) {
          // §7.3 — the cursor predates the retention floor. The gap cannot be
          // replayed, so the client must rebuild from state.
          send({ kind: "resync" });
          return;
        }
        const guard = this.#guard;
        const canRead = guard?.filterFactory(this.storage)(actor);
        for (const entry of entries) {
          const visible = canRead
            ? {
                added: entry.delta.added.filter(canRead),
                removed: entry.delta.removed.filter(canRead),
              }
            : entry.delta;
          send({
            kind: "delta",
            version: entry.version,
            ...(isEmptyDelta(visible) ? {} : { auth: entry.actor }),
            delta: visible,
          });
        }

        // §10.6 — visibility REPAIR: the backlog above was filtered by CURRENT
        // readability, so a policy change that happened while this client was
        // away is invisible in it (it may not even see the revoking triple). Walk
        // the backlog's policy-relevant subjects once: now-invisible ones are
        // EVICTED by id (ids only — the values may no longer be its to see);
        // still-visible ones get their current readable triples re-sent, which an
        // up-to-date cache absorbs as no-ops. Idempotent by construction.
        if (guard && canRead && entries.length > 0) {
          const aggregate = {
            added: entries.flatMap((entry) => entry.delta.added),
            removed: entries.flatMap((entry) => entry.delta.removed),
          };
          const evict: Id[] = [];
          const refresh: Triple[] = [];
          for (const subject of this.#affectedSubjects(aggregate, this.storage)) {
            if (guard.canSee(this.storage, actor, subject)) {
              for (const triple of this.storage.match([subject, undefined, undefined])) {
                if (canRead(triple)) refresh.push(triple);
              }
            } else {
              evict.push(subject);
            }
          }
          if (evict.length > 0 || refresh.length > 0) {
            send({ kind: "repair", evict, refresh: { added: refresh, removed: [] } });
          }
        }
      }
    };
    if (this.#syncing) {
      this.#afterSync.push(() => {
        if (this.#subscribers.has(subscriber)) greet();
      });
    } else {
      greet();
    }

    return () => {
      this.functions.detach(actor, send);
      this.#unsubscribe(subscriber);
    };
  }

  #unsubscribe(subscriber: Subscriber): void {
    this.auth.detach(subscriber);
    this.#subscribers.delete(subscriber);
    const left = (this.#actorStreams.get(subscriber.actor) ?? 1) - 1;
    if (left > 0) {
      this.#actorStreams.set(subscriber.actor, left);
      return;
    }
    this.#actorStreams.delete(subscriber.actor);
    this.#dropRooms(subscriber.actor);
  }

  /**
   * Merge one collaborative-text update. The Yjs bytes are not a log entry;
   * the merged document replaces the field's triple, so a watch of that one
   * field wakes and every other field stays last-write-wins.
   */
  collab(message: CollabMessage, actor: Id): CollabResultMessage | RejectMessage {
    if (!this.acceptedSchemas.has(message.schema)) {
      return { kind: "reject", mutationId: "collab", reason: new SchemaMismatchError().message, code: "schema_mismatch" };
    }
    const name = subjectEntityName(message.subject);
    const entity = this.built.entities[name];
    const builder = entity?.[message.field];
    if (!entity || !(builder instanceof FieldBuilder) || builder.field.type !== "collab") {
      return { kind: "reject", mutationId: "collab", reason: `${message.field} is not collaborative text.`, code: "invalid" };
    }
    // Checked before the merge, so a refused write costs no Yjs work. `transact`
    // below checks again against the same state: one rule, both places.
    const guard = this.#guard;
    if (guard) {
      const reason = guard.checkWrite(
        this.storage,
        actor,
        { added: [[message.subject, predicateOf(entity, message.field), ""]], removed: [] },
        new Set(),
      );
      if (reason) return { kind: "reject", mutationId: "collab", reason, code: "access" };
    }
    const predicate = predicateOf(entity, message.field);
    const current = this.storage.match([message.subject, predicate, undefined])[0]?.[2];
    const stored = typeof current === "string" ? current : undefined;
    let next: string;
    try {
      next = mergeCollabUpdate(stored, message.update);
    } catch (cause) {
      return { kind: "reject", mutationId: "collab", reason: cause instanceof Error ? cause.message : String(cause), code: "invalid" };
    }
    const committed = this.#transact(
      {
        kind: "transact",
        schema: message.schema,
        mutationId: `collab:${message.subject}:${message.field}`,
        operations: [{ op: "set", subject: message.subject, predicate, value: next }],
      },
      actor,
    );
    if (committed.kind === "reject") return committed;
    const notice: StreamMessage = {
      kind: "collab",
      auth: actor,
      subject: message.subject,
      field: message.field,
      update: message.update,
      version: committed.version,
    };
    for (const subscriber of this.#subscribers) {
      if (guard && !guard.canSee(this.storage, subscriber.actor, message.subject)) continue;
      subscriber.send(notice);
    }
    return {
      kind: "collabResult",
      subject: message.subject,
      field: message.field,
      text: collabPlainText(next),
      version: committed.version,
    };
  }

  /**
   * Ephemeral presence for a room (cursors, who's viewing). Memory only.
   * A disconnect drops the actor from every room.
   */
  presence(actor: Id, message: RoomMessage): { auth: Id; state: unknown }[] {
    let watchers = this.#roomWatch.get(message.room);
    if (!watchers) this.#roomWatch.set(message.room, (watchers = new Set()));
    let states = this.#roomState.get(message.room);
    if (!states) this.#roomState.set(message.room, (states = new Map()));
    if (message.watch) watchers.add(actor);
    if (message.state === null) {
      states.delete(actor);
      watchers.delete(actor);
    } else if (message.state !== undefined) {
      states.set(actor, message.state);
      watchers.add(actor);
    }
    const peers = [...states].map(([id, state]) => ({ auth: id, state }));
    this.#sendRoom(message.room, peers);
    return peers;
  }

  #sendRoom(room: string, peers: { auth: Id; state: unknown }[]): void {
    const watchers = this.#roomWatch.get(room);
    if (!watchers || watchers.size === 0) return;
    const message: StreamMessage = { kind: "room", room, peers };
    for (const subscriber of this.#subscribers) {
      if (watchers.has(subscriber.actor)) subscriber.send(message);
    }
  }

  #dropRooms(actor: Id): void {
    for (const [room, watchers] of this.#roomWatch) {
      const states = this.#roomState.get(room);
      const watched = watchers.delete(actor);
      const stated = states?.delete(actor) ?? false;
      if (!watched && !stated) continue;
      const peers = [...(states ?? [])].map(([id, state]) => ({ auth: id, state }));
      this.#sendRoom(room, peers);
    }
  }

  /**
   * SPEC §13 — fan an ephemeral payload. Never logged, never versioned. With
   * `about`, only subscribers whose read policy admits that subject receive it —
   * transient activity honors the same visibility as the data it concerns.
   */
  broadcast(actor: Id, payload: unknown, about?: Id): void {
    const visible =
      about !== undefined && this.#guard
        ? (subscriberActor: Id) => this.#guard!.canSee(this.storage, subscriberActor, about)
        : () => true;
    const verdicts = new Map<Id, boolean>();
    for (const subscriber of this.#subscribers) {
      let ok = verdicts.get(subscriber.actor);
      if (ok === undefined) verdicts.set(subscriber.actor, (ok = visible(subscriber.actor)));
      if (ok) subscriber.send({ kind: "ephemeral", auth: actor, payload });
    }
  }

  /**
   * §4.5 — no surviving subject may be left without a required field.
   *
   * Covers creates that omit one, updates that remove one, AND deletes of an entity
   * that something else required a ref to — referential integrity as a side effect
   * (delete a user and any todo still requiring `owner` blocks it: reassign or
   * delete the todos first). A fully deleted subject is exempt. `commit()` bypasses
   * this like everything else — migrations need to write transitional states.
   */
  #checkRequired(delta: Delta, base: Readable = this.storage): string | null {
    const after = withDelta(base, delta);
    const seen = new Set<string>();

    for (const [subject, predicate] of [...delta.removed, ...delta.added]) {
      const slash = predicate.indexOf("/");
      const entityName = slash === -1 ? "" : predicate.slice(0, slash);
      const key = `${subject}|${entityName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const required = this.#required.get(entityName);
      if (!required || required.length === 0) continue;
      if (after.match([subject, undefined, undefined]).length === 0) continue;

      for (const requiredPredicate of required) {
        if (after.match([subject, requiredPredicate, undefined]).length === 0) {
          return `"${requiredPredicate}" is required — ${subject} cannot be left without it.`;
        }
      }
    }
    return null;
  }

  /**
   * Everything the fan-out needs, computed BEFORE the delta is applied.
   *
   * Per subscriber (§7.7): the delta's own triples — removed filtered by the
   * pre-state, added by the post-state — plus the §10.6 visibility diffs for every
   * subject whose policy context this delta touches.
   *
   * Three layers of sharing keep this O(distinct actors), not O(subscribers):
   * policy CONTEXTS are actor-independent, so one filter factory per state shares
   * one context cache across all actors; the per-subject before/after triple
   * lists are computed once; and the final visible delta is memoized per AUTHOR —
   * five hundred subscribers signed in as twenty users cost twenty evaluations.
   */
  #prepareFanOut(
    delta: Delta,
    ackActor?: Id,
  ): { subscribers: [Subscriber, Delta][]; ackDelta?: Delta } {
    const guard = this.#guard;
    // Nobody to send to but, maybe, the author: skip the visibility walks.
    if (guard && this.#subscribers.size === 0) {
      if (ackActor === undefined) return { subscribers: [] };
      const post = withDelta(this.storage, delta);
      const pre = guard.filterFactory(this.storage)(ackActor);
      const after = guard.filterFactory(post)(ackActor);
      return {
        subscribers: [],
        ackDelta: { added: delta.added.filter(after), removed: delta.removed.filter(pre) },
      };
    }
    if (!guard) {
      return {
        subscribers: [...this.#subscribers].map((subscriber) => [subscriber, delta]),
        ...(ackActor !== undefined ? { ackDelta: delta } : {}),
      };
    }

    const post = withDelta(this.storage, delta);
    // A write that touches no auth row leaves every caller's auth row as it
    // is: the state after it shares the connections' remembered rows.
    if (![...delta.added, ...delta.removed].some((triple) => isAuthSubject(triple[0]))) {
      shareAuthMemory(post, this.storage);
    }
    const affected = this.#affectedSubjects(delta, post);

    // Every row this write's subscribers might see change: its own, and the
    // ones whose visibility it moved.
    const touched = [...new Set([...delta.added, ...delta.removed].map((triple) => triple[0]).concat([...affected]))];
    const fan = guard.fanOut?.(this.storage, post, touched, delta);
    // Shared across every actor: filter factories (one fields cache per state)…
    const preFilterFor = fan?.before ?? guard.filterFactory(this.storage);
    const postFilterFor = fan?.after ?? guard.filterFactory(post);
    // …and the affected subjects' triples, listed once.
    const subjectTriples = [...affected].map((subject) => ({
      before: this.storage.match([subject, undefined, undefined]),
      after: post.match([subject, undefined, undefined]),
    }));

    // Memoized per caller, or per signature when the guard can tell which
    // callers see the same thing: 1,000 callers on one team are two answers.
    const byActor = new Map<Id, Delta>();
    const visible = (actor: Id): Delta => {
      const memo = fan ? fan.signature(actor) : actor;
      const cached = byActor.get(memo);
      if (cached) return cached;

      const preFilter = preFilterFor(actor);
      const postFilter = postFilterFor(actor);

      const added = new Map<string, Triple>();
      const removed = new Map<string, Triple>();
      for (const triple of delta.added) {
        if (postFilter(triple)) added.set(tripleKey(triple), triple);
      }
      for (const triple of delta.removed) {
        if (preFilter(triple)) removed.set(tripleKey(triple), triple);
      }

      for (const { before, after } of subjectTriples) {
        const visibleBefore = new Map(
          before.filter(preFilter).map((t) => [tripleKey(t), t] as const),
        );
        const visibleAfter = new Map(
          after.filter(postFilter).map((t) => [tripleKey(t), t] as const),
        );
        for (const [key, t] of visibleBefore) if (!visibleAfter.has(key)) removed.set(key, t);
        for (const [key, t] of visibleAfter) if (!visibleBefore.has(key)) added.set(key, t);
      }

      const result = { added: [...added.values()], removed: [...removed.values()] };
      byActor.set(memo, result);
      return result;
    };

    return {
      subscribers: [...this.#subscribers].map((subscriber) => [
        subscriber,
        visible(subscriber.actor),
      ]),
      ...(ackActor !== undefined ? { ackDelta: visible(ackActor) } : {}),
    };
  }

  /**
   * §10.6 — which subjects' VISIBILITY may this delta change?
   *
   * For each touched predicate, the policy's dependency map lists the ref paths
   * from a context root to that predicate. The empty path means the triple's own
   * subject; a non-empty one is walked BACKWARDS through the ref triples (in both
   * pre- and post-state, since the delta may add or remove the refs themselves).
   */
  #affectedSubjects(delta: Delta, post: Readable): Set<Id> {
    return this.#guard ? this.#guard.affected(delta, this.storage, post) : new Set();
  }




  /** Build a delta against server state — used for seeding (see demo/server/seed.ts). */
  transaction(): Transaction {
    return new Transaction(this.schema, this.storage);
  }

  /**
   * Commit a transaction directly, bypassing the wire — and therefore bypassing
   * both §9.1 and the policy (§10). Server-side writes only: seeding, migrations,
   * background jobs. Anything originating from a client must go through `transact`,
   * where the actor comes from the authenticated connection (§7.4).
   *
   * There is no connection here to derive an actor from, so the log records the
   * server itself — `"system"` — unless the write should be attributed differently.
   */
  commit(transaction: Transaction, actor: Id = "system") {
    // Server-side transactions read the LIVE store, so their compiled delta is
    // already authoritative — no re-compile needed on this trusted path.
    const { delta } = transaction.build();
    // Write checks are bypassed — this is the server — but fan-out READ filtering
    // is not (§7.7): a migration or seed reaches every subscriber, each seeing only
    // what they may. This is what makes a data migration land live on connected
    // clients instead of waiting for their next reconnect.
    const profiling = profileOn();
    const preparedAt = profiling ? performance.now() : 0;
    const fanOut = this.#prepareFanOut(delta);
    if (profiling) profileAdd("prepareFanOut", performance.now() - preparedAt);
    const appliedAt = profiling ? performance.now() : 0;
    const entry = this.storage.apply(delta, actor);
    if (profiling) profileAdd("storageApply", performance.now() - appliedAt);
    if (entry) {
      this.#guard?.applied?.(entry.delta);
      this.#inspectCommit(entry);
      this.#compactIfDue(entry.version);
      const kickedAt = profiling ? performance.now() : 0;
      this.functions.afterWrite(entry.delta, entry.version);
      if (profiling) profileAdd("afterWriteKick", performance.now() - kickedAt);
      this.#enqueueSend(fanOut.subscribers, entry.version, actor, entry.delta);
    }
    return entry;
  }

  /**
   * §7.3 — opportunistic compaction: once every `retainLog` commits, forget
   * everything older than the last `retainLog` entries. Deterministic (a pure
   * function of version), so restarts change nothing.
   */
  /** Commit writes that queued while queries were re-running. */
  flushPending(): void {
    if (this.#group.length === 0) return;
    // With a deferred flush, waiting writes go in the next walk rather than
    // committing here and waiting for the disk on this thread.
    if (this.storage.sync) this.#armWalk();
    else this.#flushGroup()?.();
  }

  #compactIfDue(version: number): void {
    const retain = this.#retainLog;
    if (retain === undefined || !this.storage.compact) return;
    if (version % retain === 0) this.storage.compact(version - retain);
  }

  /**
   * One frame for the whole batch. Per-commit deltas to the same subscriber
   * collapse to their net effect at the batch's last version. With no policy
   * every subscriber gets that same delta, encoded once.
   */
  #batchFanOut(
    batch: { actor: Id; delta: Delta; fanOut: { subscribers: [Subscriber, Delta][] } }[],
    applied: (LogEntry | null)[],
  ): { subscribers: [Subscriber, Delta][]; actor?: Id } | undefined {
    const items: { actor: Id; delta: Delta; fanOut: { subscribers: [Subscriber, Delta][] } }[] = [];
    for (let index = 0; index < batch.length; index++) {
      if (!applied[index]) continue;
      items.push(batch[index]!);
    }
    if (items.length === 0) return undefined;
    const actors = new Set(items.map((item) => item.actor));
    const actor = actors.size === 1 ? items[0]!.actor : undefined;
    if (!this.#guard) {
      const merged = mergeDeltas(items.map((item) => item.delta));
      return { subscribers: [...this.#subscribers].map((subscriber) => [subscriber, merged]), actor };
    }
    const lists = new Map<Subscriber, Delta[]>();
    for (const item of items) {
      for (const [subscriber, delta] of item.fanOut.subscribers) {
        const list = lists.get(subscriber);
        if (list) list.push(delta);
        else lists.set(subscriber, [delta]);
      }
    }
    return {
      subscribers: [...lists].map(([subscriber, deltas]) => [subscriber, mergeDeltas(deltas)]),
      actor,
    };
  }

  /**
   * Push after the commit returns. `setImmediate` is the check phase, so the
   * function re-run's microtasks (the watch update) finish before any subscriber
   * applies the raw delta. Permission filtering already happened in
   * `#prepareFanOut`: each pair is that subscriber's own visible delta.
   */
  #enqueueSend(
    subscribers: [Subscriber, Delta][],
    version: number,
    actor: Id | undefined,
    delta: Delta,
  ): void {
    const part = { version, actor, delta, subscribers };
    this.#outbound = this.#outbound ? mergeDeliver(this.#outbound, part) : part;
    if (this.#outboundArmed) return;
    this.#outboundArmed = true;
    setImmediate(() => this.#flushOutbound());
  }

  #flushOutbound(): void {
    const queued = this.#outbound;
    this.#outbound = undefined;
    this.#outboundArmed = false;
    if (!queued) return;
    const live: [Subscriber, Delta][] = [];
    for (const pair of queued.subscribers) {
      if (this.#subscribers.has(pair[0])) live.push(pair);
    }
    this.#send(live, queued.version, queued.actor);
    this.#resyncFlagged(queued.delta);
    if (this.#outbound) this.#armOutbound();
  }

  /**
   * A caller whose own `$Auth` flag changed (made an admin, say) may now see,
   * or no longer see, rows anywhere in the app. That is not a diff worth
   * computing: their stream is told to rebuild from state. Function queries
   * already move them to their new access class.
   */
  #resyncFlagged(delta: Delta): void {
    if (this.#guard?.kind !== "roles") return;
    const flags = flagFields(this.built.entities);
    if (flags.size === 0) return;
    const changed = new Set<Id>();
    for (const [subject, predicate] of [...delta.added, ...delta.removed]) {
      if (!isAuthSubject(subject)) continue;
      if (flags.has(predicate.slice(predicate.indexOf("/") + 1))) changed.add(subject);
    }
    if (changed.size === 0) return;
    for (const subscriber of this.#subscribers) {
      if (changed.has(authSubject(subscriber.actor))) subscriber.send({ kind: "resync" });
    }
  }

  #armOutbound(): void {
    if (this.#outboundArmed) return;
    this.#outboundArmed = true;
    setImmediate(() => this.#flushOutbound());
  }

  #send(outgoing: [Subscriber, Delta][], version: number, actor?: Id): void {
    const started = performance.now();
    const profiling = profileOn();
    let encoded: string | undefined;
    let encodedDelta: Delta | undefined;
    let encodeMs = 0;
    let callbackMs = 0;
    let encodes = 0;
    for (const [subscriber, visible] of outgoing) {
      // An invisible commit still moves the cursor — but names no author: who
      // wrote something you cannot see is not yours to know either.
      const message = {
        kind: "delta" as const,
        version,
        ...(isEmptyDelta(visible) || actor === undefined ? {} : { auth: actor }),
        delta: visible,
      };
      if (encodedDelta !== visible || encoded === undefined) {
        encodedDelta = visible;
        const encodeStarted = performance.now();
        encoded = JSON.stringify(message);
        encodeMs += performance.now() - encodeStarted;
        encodes++;
      }
      if (profiling) {
        const callbackStarted = performance.now();
        subscriber.send(message, encoded);
        callbackMs += performance.now() - callbackStarted;
      } else {
        subscriber.send(message, encoded);
      }
    }
    tracePhase("encode", encodeMs);
    tracePhase("send", performance.now() - started - encodeMs);
    tracePhase("sendN", outgoing.length);
    if (profiling) {
      profileAdd("deltaEncode", encodeMs);
      profileAdd("deltaCallbacks", callbackMs);
      profileCount("deltaEncodeN", encodes);
      profileCount("deltaCallbackN", outgoing.length);
    }
  }
}

function mergeDeliver(
  previous: { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] },
  next: { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] },
): { version: number; actor?: Id; delta: Delta; subscribers: [Subscriber, Delta][] } {
  const bySubscriber = new Map<Subscriber, Delta[]>();
  for (const [subscriber, delta] of [...previous.subscribers, ...next.subscribers]) {
    const list = bySubscriber.get(subscriber);
    if (list) list.push(delta);
    else bySubscriber.set(subscriber, [delta]);
  }
  return {
    version: next.version,
    actor: previous.actor !== undefined && previous.actor === next.actor ? next.actor : undefined,
    delta: mergeDeltas([previous.delta, next.delta]),
    subscribers: [...bySubscriber].map(([subscriber, deltas]) => [subscriber, mergeDeltas(deltas)]),
  };
}

/** Net effect of several ordered commits, so one re-run sees the batch. */
function mergeDeltas(deltas: Delta[]): Delta {
  const removed = new Map<string, Triple>();
  const added = new Map<string, Triple>();
  for (const delta of deltas) {
    for (const triple of delta.removed) {
      const key = tripleKey(triple);
      if (added.has(key)) added.delete(key);
      else removed.set(key, triple);
    }
    for (const triple of delta.added) {
      const key = tripleKey(triple);
      if (removed.has(key)) removed.delete(key);
      else added.set(key, triple);
    }
  }
  return { added: [...added.values()], removed: [...removed.values()] };
}
