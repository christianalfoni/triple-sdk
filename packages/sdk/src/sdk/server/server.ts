/**
 * The server half of the SDK.
 *
 * Deliberately transport-agnostic: it takes a message in and gives a message back.
 * Whether those arrive over HTTP, a WebSocket, or a function call in a test is not
 * its problem — see ./http.ts for the Node HTTP binding.
 */

import { assertRolePaths } from "../shared/access.ts";
import { rolesGuard, type Guard } from "./guard.ts";
import { isActorPredicate, isActorSubject, shareActorMemory } from "../shared/actor.ts";
import { ConnectionActor } from "./actor.ts";
import { mergeCollabUpdate, collabPlainText } from "../shared/collab.ts";
import {
  FieldBuilder,
  predicateOf,
  subjectEntityName,
  type AnyApp,
  type ActorOf,
  type BuiltSchema,
  type Schema,
} from "../shared/schema.ts";
import { MemoryStorage, type StorageAdapter } from "../shared/storage.ts";
import { compileOperations, Transaction } from "../shared/transaction.ts";
import type { Id } from "../shared/types.ts";
import {
  SchemaMismatchError,
} from "../shared/protocol.ts";
import type {
  AckMessage,
  CollabMessage,
  CollabResultMessage,
  RejectMessage,
  RoomMessage,
  StreamMessage,
  TransactMessage,
} from "../shared/protocol.ts";
import { withDelta } from "../shared/store.ts";
import { isEmptyDelta, type Delta, type LogEntry, type Readable, type Triple } from "../shared/types.ts";
import { tripleKey } from "../shared/value.ts";
import { profileAdd, profileOn } from "../shared/profile.ts";
import { tracePhase } from "./writetrace.ts";
import type { MutationRegistry } from "../shared/fnmutate.ts";
import { MutationHost } from "./fnmutate.ts";
import { FunctionQueryHost, type FnWorkerOptions } from "./fnquery.ts";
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
   * compaction never loses data — only history: `entriesSince` a version below
   * the floor answers null. Omit to retain the full log. Meaningless without an
   * adapter `compact`.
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
   * How long a function query's run is kept once everyone watching it has
   * left (ms, default 5,000): a client that drops its connection and comes
   * back gets what changed since, instead of the run starting over. 0
   * retires it at once.
   */
  fnLingerMs?: number;
  /**
   * Run function queries on worker threads, so the server uses more than one
   * core. Needs a database file (`SqliteStorage`), which each worker opens to
   * read, and a module exporting the app (`app`) and its query registry
   * (`queries`), which each worker imports. Off by default.
   */
  fnWorkers?: FnWorkerOptions;
  /**
   * Hear what the server does, for tools: commits, which runs a write woke,
   * re-runs, what each connection was sent. See `inspectState()` for a
   * snapshot. Off when omitted, at the cost of one check per hook.
   */
  inspect?: (event: InspectEvent) => void;
};

type Subscriber = {
  actorId: Id;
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
  actorId: Id;
  delta: Delta;
  /** The author's view of `delta`, when rules may hide part of it. */
  ackDelta?: Delta;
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
  /** Actor rows for live connections, and `upsert` / `delete` from a verified token. */
  readonly actor: ConnectionActor<ActorOf<A>>;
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
    this.actor = new ConnectionActor<ActorOf<A>>(this);
    this.functions = new FunctionQueryHost(this, options.queries, options.fnLimits, options.fnLingerMs, options.fnWorkers);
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
   * SPEC §7.2 — server authority. The client proposes; we decide.
   *
   * `actorId` is supplied by the transport, which authenticated the connection — it
   * is NOT read off the message, because the client controls that (SPEC §7.4).
   */
  transact(message: TransactMessage, actorId: Id): AckMessage | RejectMessage {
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
    return this.#transact(message, actorId);
  }

  /** A raw write the server itself makes (collaborative text), whatever `rawWrites` says. */
  #transact(message: TransactMessage, actorId: Id): AckMessage | RejectMessage {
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

    if ([...delta.added, ...delta.removed].some((triple) => isActorSubject(triple[0]) || isActorPredicate(triple[1]))) {
      return {
        kind: "reject",
        mutationId: message.mutationId,
        reason: "Clients cannot write $actor.",
      };
    }

    if (this.#guard) {
      // Checked AFTER §9.1 normalization, so the server-derived removes are
      // authorized too. Per subject, per verb, all-or-nothing (§10.4).
      const reason = this.#guard.checkWrite(this.storage, actorId, delta, deleted);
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

    const ackDelta = this.#authorView(delta, actorId);

    const entry = this.#applyNow(delta, actorId);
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

    // The ack is the commit. Watched query functions re-run on it; other
    // clients see the change through their updates.
    this.functions.afterWrite(entry.delta, entry.version);

    // The ack's delta is the ACTOROR's visible view, including any visibility diffs
    // their own write caused (§10.6) — give an entity away and the ack carries the
    // removes that clean it out of your own cache.
    return {
      kind: "ack",
      mutationId: message.mutationId,
      version: entry.version,
      delta: ackDelta ?? entry.delta,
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

  transactJoined(message: TransactMessage, actorId: Id): Promise<AckMessage | RejectMessage> {
    const prepareStarted = performance.now();
    const prepared = this.#prepareTransact(message, actorId);
    const prepareMs = performance.now() - prepareStarted;
    if (prepared.kind === "reject") return Promise.resolve(prepared);
    return new Promise((resolve) => {
      this.#group.push({
        mutationId: message.mutationId,
        actorId,
        delta: prepared.delta,
        ...(prepared.ackDelta ? { ackDelta: prepared.ackDelta } : {}),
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
  #deliver: { version: number; delta: Delta } | undefined;
  #walkArmed = false;

  #pendingView(): Readable {
    return this.#group.reduce((view, item) => withDelta(view, item.delta), this.storage as Readable);
  }

  #prepareTransact(
    message: TransactMessage,
    actorId: Id,
  ): { kind: "ok"; delta: Delta; ackDelta?: Delta } | RejectMessage {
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
      const reason = this.#guard.checkWrite(view, actorId, delta, deleted);
      if (reason) return { kind: "reject", mutationId: message.mutationId, reason };
    }
    const required = this.#checkRequired(delta, view);
    if (required) return { kind: "reject", mutationId: message.mutationId, reason: required };
    const ackDelta = this.#authorView(delta, actorId, view);
    return { kind: "ok", delta, ...(ackDelta ? { ackDelta } : {}) };
  }

  readonly #inspect: ((event: InspectEvent) => void) | undefined;

  #inspectCommit(entry: LogEntry): void {
    this.#inspect?.({
      type: "commit",
      version: entry.version,
      actorId: entry.actorId,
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

  #applyNow(delta: Delta, actorId: Id): LogEntry | null {
    const entry = this.storage.apply(delta, actorId);
    if (entry) this.#inspectCommit(entry);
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
            batch.map((item) => ({ delta: item.delta, actorId: item.actorId })),
            defer ? { defer: true } : undefined,
          )
        : batch.map((item) => this.storage.apply(item.delta, item.actorId));
      for (const entry of applied) if (entry) this.#inspectCommit(entry);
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
      if (!isEmptyDelta(merged)) {
        // Acks below are the WAL flush. The walk waits until after the next
        // poll, so writes that arrive on the ack join this re-run instead of
        // each forcing their own.
        this.#queueDeliver({ version: last.version, delta: merged });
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
        delta: item.ackDelta ?? entry.delta,
      });
    }
  }

  #queueDeliver(part: { version: number; delta: Delta }): void {
    if (this.#deliver) {
      this.#deliver = { version: part.version, delta: mergeDeltas([this.#deliver.delta, part.delta]) };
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

  /** Re-run what the flushes queued, then walk again if more is waiting. */
  #release(): void {
    const queued = this.#deliver;
    this.#deliver = undefined;
    if (queued) {
      // One re-run for every commit that landed before the walk.
      this.functions.afterWrite(queued.delta, queued.version);
      this.functions.unhold();
    }
    if (this.#deliver || this.#group.length > 0) this.#armWalk();
  }

  /**
   * SPEC §7.7 — open a connection's stream. It carries `hello` first, then
   * this connection's query-function updates, collaborative-text updates,
   * presence rosters and ephemeral broadcasts. It carries no row changes:
   * a client sees writes through the query functions it watches.
   */
  subscribe(actorId: Id, send: (message: StreamMessage, encoded?: string) => void): () => void {
    const subscriber: Subscriber = { actorId, send };
    this.#subscribers.add(subscriber);
    this.actor.attach(subscriber);
    this.#actorStreams.set(actorId, (this.#actorStreams.get(actorId) ?? 0) + 1);

    // The greeting names the store's version. While a flush is in flight the
    // store holds commits that are not on disk yet, so the greeting waits for it.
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
      this.functions.attach(actorId, send);

      // A connection join is not broadcast. Telling every existing subscriber
      // about every join is O(N²), and it is not presence: room presence notifies
      // only the people in that room. The newcomer can read `online` if it asks;
      // nobody else is woken.
    };
    if (this.#syncing) {
      this.#afterSync.push(() => {
        if (this.#subscribers.has(subscriber)) greet();
      });
    } else {
      greet();
    }

    return () => {
      this.functions.detach(actorId, send);
      this.#unsubscribe(subscriber);
    };
  }

  #unsubscribe(subscriber: Subscriber): void {
    this.actor.detach(subscriber);
    this.#subscribers.delete(subscriber);
    const left = (this.#actorStreams.get(subscriber.actorId) ?? 1) - 1;
    if (left > 0) {
      this.#actorStreams.set(subscriber.actorId, left);
      return;
    }
    this.#actorStreams.delete(subscriber.actorId);
    this.#dropRooms(subscriber.actorId);
  }

  /**
   * Merge one collaborative-text update. The Yjs bytes are not a log entry;
   * the merged document replaces the field's triple, so a watch of that one
   * field wakes and every other field stays last-write-wins.
   */
  collab(message: CollabMessage, actorId: Id): CollabResultMessage | RejectMessage {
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
        actorId,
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
      actorId,
    );
    if (committed.kind === "reject") return committed;
    const notice: StreamMessage = {
      kind: "collab",
      actor: actorId,
      subject: message.subject,
      field: message.field,
      update: message.update,
      version: committed.version,
    };
    for (const subscriber of this.#subscribers) {
      if (guard && !guard.canSee(this.storage, subscriber.actorId, message.subject)) continue;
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
  presence(actorId: Id, message: RoomMessage): { actor: Id; state: unknown }[] {
    let watchers = this.#roomWatch.get(message.room);
    if (!watchers) this.#roomWatch.set(message.room, (watchers = new Set()));
    let states = this.#roomState.get(message.room);
    if (!states) this.#roomState.set(message.room, (states = new Map()));
    if (message.watch) watchers.add(actorId);
    if (message.state === null) {
      states.delete(actorId);
      watchers.delete(actorId);
    } else if (message.state !== undefined) {
      states.set(actorId, message.state);
      watchers.add(actorId);
    }
    const peers = [...states].map(([id, state]) => ({ actor: id, state }));
    this.#sendRoom(message.room, peers);
    return peers;
  }

  #sendRoom(room: string, peers: { actor: Id; state: unknown }[]): void {
    const watchers = this.#roomWatch.get(room);
    if (!watchers || watchers.size === 0) return;
    const message: StreamMessage = { kind: "room", room, peers };
    for (const subscriber of this.#subscribers) {
      if (watchers.has(subscriber.actorId)) subscriber.send(message);
    }
  }

  #dropRooms(actorId: Id): void {
    for (const [room, watchers] of this.#roomWatch) {
      const states = this.#roomState.get(room);
      const watched = watchers.delete(actorId);
      const stated = states?.delete(actorId) ?? false;
      if (!watched && !stated) continue;
      const peers = [...(states ?? [])].map(([id, state]) => ({ actor: id, state }));
      this.#sendRoom(room, peers);
    }
  }

  /**
   * SPEC §13 — fan an ephemeral payload. Never logged, never versioned. With
   * `about`, only subscribers whose read policy admits that subject receive it —
   * transient activity honors the same visibility as the data it concerns.
   */
  broadcast(actorId: Id, payload: unknown, about?: Id): void {
    const visible =
      about !== undefined && this.#guard
        ? (subscriberActor: Id) => this.#guard!.canSee(this.storage, subscriberActor, about)
        : () => true;
    const verdicts = new Map<Id, boolean>();
    for (const subscriber of this.#subscribers) {
      let ok = verdicts.get(subscriber.actorId);
      if (ok === undefined) verdicts.set(subscriber.actorId, (ok = visible(subscriber.actorId)));
      if (ok) subscriber.send({ kind: "ephemeral", actor: actorId, payload });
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
   * The author's view of their own write, computed BEFORE it is applied (§10.6):
   * the delta's own triples — removed filtered by the state before, added by the
   * state after — plus the visibility diffs for every row whose rules this write
   * touches. Give a row away and the ack carries the removes that clean it out
   * of the author's cache. Undefined when the app has no rules: the ack is the
   * delta as committed.
   */
  #authorView(delta: Delta, actorId: Id, base: Readable = this.storage): Delta | undefined {
    const guard = this.#guard;
    if (!guard) return undefined;
    const post = withDelta(base, delta);
    // A write that touches no actor row leaves the author's actor row as it is:
    // the state after it shares the connection's remembered row.
    if (![...delta.added, ...delta.removed].some((triple) => isActorSubject(triple[0]))) {
      shareActorMemory(post, base);
    }
    const preFilter = guard.filterFactory(base)(actorId);
    const postFilter = guard.filterFactory(post)(actorId);
    const added = new Map<string, Triple>();
    const removed = new Map<string, Triple>();
    for (const triple of delta.added) if (postFilter(triple)) added.set(tripleKey(triple), triple);
    for (const triple of delta.removed) if (preFilter(triple)) removed.set(tripleKey(triple), triple);
    for (const subject of guard.affected(delta, base, post)) {
      const before = new Map(
        base.match([subject, undefined, undefined]).filter(preFilter).map((t) => [tripleKey(t), t] as const),
      );
      const after = new Map(
        post.match([subject, undefined, undefined]).filter(postFilter).map((t) => [tripleKey(t), t] as const),
      );
      for (const [key, t] of before) if (!after.has(key)) removed.set(key, t);
      for (const [key, t] of after) if (!before.has(key)) added.set(key, t);
    }
    return { added: [...added.values()], removed: [...removed.values()] };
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
  commit(transaction: Transaction, actorId: Id = "system") {
    // Server-side transactions read the LIVE store, so their compiled delta is
    // already authoritative — no re-compile needed on this trusted path.
    const { delta } = transaction.build();
    // Write checks are bypassed — this is the server — but read rules are not:
    // watched query functions re-run on the commit, each caller seeing only
    // what they may. A migration or seed lands live on connected clients.
    const profiling = profileOn();
    const appliedAt = profiling ? performance.now() : 0;
    const entry = this.storage.apply(delta, actorId);
    if (profiling) profileAdd("storageApply", performance.now() - appliedAt);
    if (entry) {
      this.#inspectCommit(entry);
      this.#compactIfDue(entry.version);
      const kickedAt = profiling ? performance.now() : 0;
      this.functions.afterWrite(entry.delta, entry.version);
      if (profiling) profileAdd("afterWriteKick", performance.now() - kickedAt);
    }
    return entry;
  }

  /** Commit writes that queued while queries were re-running. */
  flushPending(): void {
    if (this.#group.length === 0) return;
    // With a deferred flush, waiting writes go in the next walk rather than
    // committing here and waiting for the disk on this thread.
    if (this.storage.sync) this.#armWalk();
    else this.#flushGroup()?.();
  }

  /**
   * §7.3 — opportunistic compaction: once every `retainLog` commits, forget
   * everything older than the last `retainLog` entries. Deterministic (a pure
   * function of version), so restarts change nothing.
   */
  #compactIfDue(version: number): void {
    const retain = this.#retainLog;
    if (retain === undefined || !this.storage.compact) return;
    if (version % retain === 0) this.storage.compact(version - retain);
  }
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
