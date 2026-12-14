/**
 * The client half of the SDK.
 *
 * The query function is the unit of everything (SPEC §6.11): it decides what
 * syncs, what you can read, and what you get notified about. There is no
 * "fetch the whole store", and no client-wide change callback — both were
 * ways of pretending the client holds everything, which it does not.
 *
 *   const todos = client.watch(myTodos, { team })  // runs, then stays live
 *   todos.subscribe((result) => render(result))
 *   todos.data                                     // undefined until the first run
 *   todos.status                                   // "loading" | "local" | "confirmed" | ...
 *   todos.close()
 */

import {
  MutationRejected,
  executeMutation,
  type AnyFunctionMutation,
  type FunctionMutation,
  type MutationSeed,
} from "../shared/fnmutate.ts";
import {
  argsKey,
  coveredKeys,
  isFunctionQuery,
  keyAV,
  keyAVA,
  keyE,
  keyEA,
  keyMA,
  KEY_ALL,
  overlapsReadSet,
  parseWireHash,
  wireHash,
  writeChanges,
  type FunctionQuery,
  type SealedReadSet,
} from "../shared/fnquery.ts";
import {
  predicateOf,
  validateValue,
  type AnyApp,
  type BuiltSchema,
  type EntityDef,
  type Schema,
} from "../shared/schema.ts";
import { Store, withDelta } from "../shared/store.ts";
import { encodeValue, tripleKey } from "../shared/value.ts";
import { Transaction } from "../shared/transaction.ts";
import type { Delta, Id, Readable, Triple } from "../shared/types.ts";
import type { StreamMessage } from "../shared/protocol.ts";
import {
  indexedDbPersistence,
  memoryPersistence,
  type ClientPersistence,
  type PersistedOutboxEntry,
  type PersistedSnapshot,
  type PersistenceBatch,
} from "./persistence.ts";
import { reconnectDelay, SchemaMismatchError, type Transport } from "./transport.ts";
import { applyCollabUpdateTo, collabPlainText, localCollabEdit } from "../shared/collab.ts";
import { FunctionLive, type FnLiveHost, type FnSyncPatch } from "./fnlive.ts";
import { profileAdd, profileOn } from "../shared/profile.ts";

export { indexedDbPersistence, memoryPersistence, type ClientPersistence, type PersistedSnapshot, type PersistenceBatch };

export type TripleClientOptions = {
  /** The app — the same `Schema.configure(...).build({...})` the server holds (SPEC §10.1). */
  app: AnyApp;
  transport: Transport;
  persistence?: ClientPersistence;
  /** How long an unwatched triple stays before it is dropped. Default 200ms. */
  fnGraceMs?: number;
  /**
   * The signed-in caller's actor id, the `_id` a query sees as `actor._id`.
   * Local runs read the actor row through it, and the device cache is tied to
   * it. The server does not trust this. It uses the connection.
   */
  actor?: Id;
};

/**
 * The client does not tell the server who it is. The server derives that from
 * the authenticated connection (SPEC §7.4). `actorId` is only for local runs.
 */
export class TripleClient {
  /** The flat predicate map. The triple layer speaks predicates, not entities. */
  readonly schema: Schema;
  /** The entity registry, kept so a function query can run locally (§6.11). */
  readonly #app: BuiltSchema;

  /**
   * SPEC §8.1 — two layers, never merged.
   *
   * `#confirmed` holds only what the server has said: the triples query
   * functions read, and acks. `#pending` holds local mutations not yet answered, in order. Reads see
   * `confirmed + pending` layered on the fly, so dropping a pending delta — ack or
   * reject alike — is a clean discard, never an unwind.
   *
   * The confirmed layer is PARTIAL by construction (SPEC §7.6): read through a
   * query, not through this.
   */
  #confirmed = new Store();
  #pending: { mutationId: string; delta: Delta }[] = [];

  #transport: Transport;
  #mutationCounter = 0;
  #disconnect?: () => void;
  #epoch?: number;
  #ephemeralListeners = new Set<(actor: Id, payload: unknown) => void>();
  #presenceListeners = new Set<(online: Id[]) => void>();
  #syncListeners = new Set<(status: TripleClient["syncStatus"]) => void>();
  #collab = new Map<string, CollabText>();
  #rooms = new Map<string, Room>();
  #drainAttempt = 0;
  /** Distinct actors with an open stream on this cell (SPEC §13). */
  /** Actors with an open stream. The room API is `presence(room)`. */
  online: Id[] = [];
  /** Live stream, or waiting through backoff to resume it. */
  syncStatus: "offline" | "connecting" | "live" | "reconnecting" = "offline";
  readonly #schemaHash: string;
  #outdated = false;
  /** Serializes sends: one mutation in flight at a time, in order (§8.2). */
  #sendChain: Promise<unknown> = Promise.resolve();
  /**
   * SPEC §13 — writes that could not reach the server, as INTENT, in order. Intent
   * is what makes a queue correct after days offline: the server compiles it
   * against present truth on arrival; replaying stale deltas would not be.
   */
  #outbox: PersistedOutboxEntry[] = [];
  #draining = false;
  #drainTimer?: ReturnType<typeof setTimeout>;
  #persistence?: ClientPersistence;
  #saveTimer?: ReturnType<typeof setTimeout>;
  #rejectedListeners = new Set<(mutationId: string, reason: string) => void>();
  #undelivered: { mutationId: string; reason: string }[] = [];
  #coalesced = new Map<string, { payload: unknown; about?: Id }>();
  #flushTimer?: ReturnType<typeof setTimeout>;
  #fnLives = new Set<FunctionLive<any>>();
  #fnGraceMs: number;
  #actorId?: Id;
  /** triple key → holders. Count 0 is inside the grace window. */
  #factRefs = new Map<string, { triple: Triple; count: number; timer?: ReturnType<typeof setTimeout> }>();
  #covered = new Set<string>();
  #cursors = new Map<string, number>();
  /**
   * A closed watch's facts, kept with its cursor through the grace period. A
   * watch reopened on the same query and args sends that cursor, and the
   * server answers with only what changed since: it must hold these facts,
   * or they expire from under it and it shows nothing.
   */
  #parked = new Map<string, { facts: Triple[]; run?: number; timer: ReturnType<typeof setTimeout> }>();
  /** Keys whose last watch closed, kept until the grace timer so a re-watch is still local. */
  #graceKeys = new Set<string>();
  #seenHello = false;
  #byKey = new Map<string, Set<FunctionLive<any>>>();
  #ranged = new Set<FunctionLive<any>>();
  /** Resolves after the one persistence read. Already resolved when there is no adapter. */
  readonly ready: Promise<void>;
  #resolveReady!: () => void;
  #booted = false;
  #connectWhenReady = false;
  /** triple key → triple to put, or null to delete. Taken at flush time. */
  #tripleDiff = new Map<string, Triple | null>();
  #replaceTriples = false;
  #outboxDirty = false;
  #cursorsDirty = false;
  #coveredDirty = false;
  #metaDirty = false;
  /**
   * Triples kept across a schema hash change. They are in the store so a watch
   * can paint, and unconfirmed: the next full resync drops any this answer
   * does not include. A row the user can no longer read does not survive that.
   */
  #migrated = new Map<string, Triple>();
  #unconfirmed = false;
  #writing = false;
  #writeQueued = false;

  constructor(options: TripleClientOptions) {
    this.#app = options.app.schema;
    this.schema = this.#app.flat;
    this.#schemaHash = this.#app.hash;
    this.#transport = options.transport;
    this.#persistence = options.persistence;
    this.#fnGraceMs = options.fnGraceMs ?? 200;
    this.#actorId = options.actor;
    this.ready = new Promise((resolve) => {
      this.#resolveReady = resolve;
    });
    if (this.#persistence) void this.#hydrate();
    else {
      this.#booted = true;
      this.#resolveReady();
    }
  }

  /** One read of the saved state. A failed read loses only the cache. */
  async #hydrate(): Promise<void> {
    try {
      const saved = await this.#persistence!.load();
      if (saved) this.#install(saved);
    } catch {
      // Corrupt state loses only a cache — the server has the truth.
    }
    this.#booted = true;
    this.#persist();
    if (this.#connectWhenReady) this.connect();
    this.#resolveReady();
  }

  #install(saved: PersistedSnapshot): void {
    // A cache saved before owners were recorded has none; it carries over once
    // and is stamped with this caller on the next flush.
    if (saved.actor !== undefined && saved.actor !== this.#actorId) {
      // Filled for someone else: their rows are not ours to show, and their
      // unsent writes must not go out on our connection. Start empty.
      for (const entry of saved.outbox) {
        this.#surfaceUndelivered(entry.mutationId, "Unsent change belonged to a different signed-in user.");
      }
      this.#replaceTriples = true;
      this.#outboxDirty = true;
      this.#cursorsDirty = true;
      this.#coveredDirty = true;
      this.#metaDirty = true;
      return;
    }
    if (saved.schema !== this.#schemaHash) {
      // The user's unsent WRITES carry over (§13). The cache keeps a triple
      // whose predicate still exists and whose value still validates. The
      // server may have migrated data or changed rules, so what we keep is
      // unconfirmed: show it, clear cursors and covered keys, and let the
      // next full resync replace or remove it.
      for (const queued of saved.outbox) {
        if (this.#carriable(queued)) {
          // A function call names the schema it was made under. Replayed with
          // that name, the server refuses it as a mismatch and the client
          // freezes with it stuck. Carried, it names this schema: the server
          // runs the function as built now, or answers why not.
          const entry = queued.call
            ? { ...queued, call: { ...queued.call, hash: wireHash(parseWireHash(queued.call.hash).ast, this.#schemaHash) } }
            : queued;
          this.#outbox.push(entry);
          this.#pending.push({ mutationId: entry.mutationId, delta: entry.delta });
        } else {
          this.#surfaceUndelivered(queued.mutationId, "Unsent change could not be carried across a schema update.");
        }
      }
      const kept = saved.triples.filter((triple) => this.#stillValid(triple));
      if (kept.length > 0) {
        this.#applyConfirmed({ added: kept, removed: [] });
        for (const triple of kept) this.#migrated.set(tripleKey(triple), triple);
        this.#unconfirmed = true;
      }
      // Rewrite storage to just the kept triples. Epoch, cursors, and
      // covered keys stay empty so every watch asks the server with no since.
      this.#replaceTriples = true;
      this.#outboxDirty = true;
      this.#cursorsDirty = true;
      this.#coveredDirty = true;
      this.#metaDirty = true;
      return;
    }
    this.#confirmed.apply({ added: saved.triples, removed: [] });
    this.#epoch = saved.epoch;
    for (const [key, cursor] of saved.cursors) this.#cursors.set(key, cursor);
    for (const key of saved.covered) this.#covered.add(key);
    for (const entry of saved.outbox) {
      this.#outbox.push(entry);
      this.#pending.push({ mutationId: entry.mutationId, delta: entry.delta });
    }
  }

  #surfaceUndelivered(mutationId: string, reason: string): void {
    if (this.#rejectedListeners.size === 0) {
      this.#undelivered.push({ mutationId, reason });
      return;
    }
    for (const listener of this.#rejectedListeners) listener(mutationId, reason);
  }

  /** Predicate still in the schema, and the value still matches the field type. */
  #stillValid(triple: Triple): boolean {
    const field = this.schema[triple[1]];
    if (!field) return false;
    try {
      validateValue(field, triple[2], triple[1]);
      return true;
    } catch {
      return false;
    }
  }

  #carriable(entry: PersistedOutboxEntry): boolean {
    return (
      entry.call !== undefined ||
      entry.operations.every((op) => (op.op === "delete" ? true : this.schema[op.predicate] !== undefined))
    );
  }

  /** Confirmed triples are what gets stored. Pending stays in the outbox. */
  #applyConfirmed(delta: Delta): Delta {
    const effective = this.#confirmed.apply(delta);
    for (const triple of effective.removed) this.#tripleDiff.set(tripleKey(triple), null);
    for (const triple of effective.added) this.#tripleDiff.set(tripleKey(triple), triple);
    if (effective.added.length > 0 || effective.removed.length > 0) this.#metaDirty = true;
    return effective;
  }

  #dirty(): boolean {
    return (
      this.#metaDirty ||
      this.#outboxDirty ||
      this.#cursorsDirty ||
      this.#coveredDirty ||
      this.#replaceTriples ||
      this.#tripleDiff.size > 0
    );
  }

  #persist(): void {
    if (!this.#persistence || !this.#booted || !this.#dirty()) return;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.#flushPersistence();
    }, 100);
    this.#saveTimer.unref?.();
  }

  #takeBatch(): PersistenceBatch {
    const putTriples: Triple[] = [];
    const deleteTripleKeys: string[] = [];
    for (const [key, triple] of this.#tripleDiff) {
      if (triple) putTriples.push(triple);
      else deleteTripleKeys.push(key);
    }
    this.#tripleDiff.clear();
    const batch: PersistenceBatch = {
      meta: {
        schema: this.#schemaHash,
        ...(this.#actorId !== undefined ? { actor: this.#actorId } : {}),
        ...(this.#epoch !== undefined ? { epoch: this.#epoch } : {}),
      },
      putTriples,
      deleteTripleKeys,
      ...(this.#replaceTriples ? { replaceTriples: true } : {}),
    };
    this.#replaceTriples = false;
    if (this.#outboxDirty) batch.outbox = this.#outbox.map((entry) => ({ ...entry }));
    this.#outboxDirty = false;
    if (this.#cursorsDirty) batch.cursors = [...this.#cursors];
    this.#cursorsDirty = false;
    if (this.#coveredDirty) batch.covered = [...this.#covered, ...this.#graceKeys];
    this.#coveredDirty = false;
    this.#metaDirty = false;
    return batch;
  }

  async #flushPersistence(): Promise<void> {
    if (!this.#persistence || this.#writing) {
      this.#writeQueued = true;
      return;
    }
    if (!this.#dirty()) return;
    this.#writing = true;
    const batch = this.#takeBatch();
    try {
      await this.#persistence.write(batch);
    } catch {
      this.#restoreBatch(batch);
    } finally {
      this.#writing = false;
      if (this.#writeQueued || this.#dirty()) {
        this.#writeQueued = false;
        this.#persist();
      }
    }
  }

  #restoreBatch(batch: PersistenceBatch): void {
    if (batch.replaceTriples) this.#replaceTriples = true;
    for (const key of batch.deleteTripleKeys) {
      if (!this.#tripleDiff.has(key)) this.#tripleDiff.set(key, null);
    }
    for (const triple of batch.putTriples) {
      const key = tripleKey(triple);
      if (!this.#tripleDiff.has(key)) this.#tripleDiff.set(key, triple);
    }
    if (batch.outbox) this.#outboxDirty = true;
    if (batch.cursors) this.#cursorsDirty = true;
    if (batch.covered) this.#coveredDirty = true;
    this.#metaDirty = true;
  }

  /** Notified when a QUEUED write is finally rejected by the server (§13). */
  onRejected(listener: (mutationId: string, reason: string) => void): () => void {
    this.#rejectedListeners.add(listener);
    for (const undelivered of this.#undelivered.splice(0)) {
      listener(undelivered.mutationId, undelivered.reason);
    }
    return () => this.#rejectedListeners.delete(listener);
  }

  get outboxCount(): number {
    return this.#outbox.length;
  }

  /**
   * True once the server is known to run a different schema generation (§7.3).
   * From then on EVERY read and write throws, watches flip to "outdated",
   * and the stream is closed — the only way forward is a refresh, so the app is
   * frozen loudly instead of showing quietly-wrong emptiness.
   */
  get outdated(): boolean {
    return this.#outdated;
  }

  #outdate(): void {
    if (this.#outdated) return;
    this.#outdated = true;
    this.disconnect();
    for (const live of this.#fnLives) live.markOutdated();
  }

  #assertCurrent(): void {
    if (this.#outdated) {
      throw new SchemaMismatchError();
    }
  }

  /** Local mutations awaiting the server's answer (SPEC §8.2). */
  get pendingCount(): number {
    return this.#pending.length;
  }

  /**
   * Mutations the server has not acknowledged. `queued` means the call is in
   * the outbox and will be retried with the same seed, so a shaky connection
   * cannot apply it twice.
   */
  get pendingMutations(): { id: string; queued: boolean }[] {
    const queued = new Set(this.#outbox.map((entry) => entry.mutationId));
    return this.#pending.map((entry) => ({ id: entry.mutationId, queued: queued.has(entry.mutationId) }));
  }

  onSyncStatus(listener: (status: TripleClient["syncStatus"]) => void): () => void {
    this.#syncListeners.add(listener);
    listener(this.syncStatus);
    return () => this.#syncListeners.delete(listener);
  }

  /** How many triples reads currently see. For the demo's inspector, not for reading. */
  get size(): number {
    return this.snapshot().length;
  }

  /** Every triple reads currently see — confirmed + pending. Inspection only. */
  snapshot(): Triple[] {
    return this.#view().match([undefined, undefined, undefined]);
  }

  /**
   * What reads resolve against: the confirmed store with every pending delta
   * layered over it (SPEC §8.1). Rebuilt per read — the layers are lazy wrappers,
   * and pending is rarely more than a delta or two deep.
   */
  #view(): Readable {
    let view: Readable = this.#confirmed;
    for (const mutation of this.#pending) view = withDelta(view, mutation.delta);
    return view;
  }

  // ---------------------------------------------------------------------------
  // Live sync (SPEC §7.7)
  // ---------------------------------------------------------------------------

  /**
   * Open the stream. From here on, a watched query function whose answer
   * changes on the server arrives as an update — no refresh. Collaborative
   * text, presence rooms and ephemeral broadcasts ride the same stream.
   */
  connect(): void {
    if (!this.#booted) {
      this.#connectWhenReady = true;
      return;
    }
    if (this.#disconnect) return;
    // Set before stream() so a hello that arrives inside the handshake cannot
    // re-enter connect. The real disconnect replaces this placeholder.
    this.#disconnect = () => {};
    this.#setSync("connecting");
    const stop = this.#transport.stream(
      (message) => this.#onStream(message),
      (status) => this.#setSync(status),
    );
    this.#disconnect = stop;
    this.#scheduleDrain();
  }

  disconnect(): void {
    this.#connectWhenReady = false;
    this.#disconnect?.();
    this.#disconnect = undefined;
    this.#setSync("offline");
  }

  #setSync(status: TripleClient["syncStatus"]): void {
    if (this.syncStatus === status) return;
    this.syncStatus = status;
    // Connected again: send what queued up now. The drain's backoff grew
    // while the connection was down, and a write made after reconnecting
    // queued behind it, waiting out seconds of a backoff meant for a
    // connection that is back.
    if (status === "live" && this.#outbox.length > 0) {
      if (this.#drainTimer) {
        clearTimeout(this.#drainTimer);
        this.#drainTimer = undefined;
      }
      this.#drainAttempt = 0;
      void this.#drain();
    }
    for (const listener of this.#syncListeners) listener(status);
  }

  /**
   * SPEC §13 — the multiplayer fast path. Send transient state (cursor, drag in
   * progress, typing preview) to everyone connected, at whatever frequency the UI
   * wants. Never logged, never versioned, LOSSY BY DESIGN — commit the settled
   * value through `transact` when the interaction ends.
   */
  broadcast(payload: unknown, options?: { about?: Id; key?: string }): void {
    this.#assertCurrent();
    // Coalesced (§13): within each ~33ms window only the LATEST payload per key is
    // sent — a 60Hz drag costs ≤30 requests/sec, and dropping stale frames is the
    // point of an ephemeral channel.
    const key = options?.key ?? "";
    this.#coalesced.set(key, { payload, about: options?.about });
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      const batch = [...this.#coalesced.values()];
      this.#coalesced.clear();
      for (const entry of batch) {
        void this.#transport
          .broadcast({ kind: "broadcast", payload: entry.payload, about: entry.about })
          .catch(() => {
            // Ephemeral means ephemeral: a lost cursor frame is not worth an error.
          });
      }
    }, 33);
    this.#flushTimer.unref?.();
  }

  /**
   * The Yjs document for one collabText field. Local inserts merge with other
   * clients; the server stores the merged document as that field's one triple.
   */
  collabText<E extends EntityDef>(entity: E, id: Id, field: keyof E & string): CollabText {
    const key = `${id}\u0000${field}`;
    const existing = this.#collab.get(key);
    if (existing) return existing;
    const predicate = predicateOf(entity, field);
    const handle = new CollabText({
      read: () => {
        const value = this.#view().match([id, predicate, undefined])[0]?.[2];
        return typeof value === "string" ? value : undefined;
      },
      send: async (update) => {
        const send = this.#transport.collab;
        if (!send) throw new Error("This transport cannot sync collaborative text.");
        const result = await send.call(this.#transport, {
          kind: "collab",
          schema: this.#schemaHash,
          subject: id,
          field,
          update,
        });
        if (result.kind === "reject") throw new Error(result.reason);
      },
    });
    this.#collab.set(key, handle);
    return handle;
  }

  /**
   * Who's here, and whatever small state they publish (a cursor, a name).
   * Ephemeral: nothing is written to the log, and a disconnect drops it.
   */
  presence<S>(room: string): Room<S> {
    const existing = this.#rooms.get(room);
    if (existing) return existing as Room<S>;
    const handle = new Room<S>(room, async (message) => {
      const send = this.#transport.presence;
      if (!send) throw new Error("This transport has no presence channel.");
      const result = await send.call(this.#transport, message);
      handle.apply(result.peers);
    });
    this.#rooms.set(room, handle as Room<unknown>);
    return handle;
  }

  /** Ephemeral payloads from other clients (and echoes of our own). */
  onEphemeral(listener: (actor: Id, payload: unknown) => void): () => void {
    this.#ephemeralListeners.add(listener);
    return () => this.#ephemeralListeners.delete(listener);
  }

  onPresence(listener: (online: Id[]) => void): () => void {
    this.#presenceListeners.add(listener);
    if (this.online.length > 0) listener(this.online);
    return () => this.#presenceListeners.delete(listener);
  }

  #onStream(message: StreamMessage): void {
    if (message.kind === "ephemeral") {
      for (const listener of this.#ephemeralListeners) listener(message.actor, message.payload);
      return;
    }
    if (message.kind === "presence") {
      if (message.online) this.online = message.online;
      else if (message.joined && !this.online.includes(message.joined))
        this.online = [...this.online, message.joined];
      else if (message.left)
        this.online = this.online.filter((id) => id !== message.left);
      for (const listener of this.#presenceListeners) listener(this.online);
      return;
    }
    if (message.kind === "fn") {
      const profiling = profileOn();
      const started = profiling ? performance.now() : 0;
      for (const live of this.#fnLives) live.onServer(message);
      if (profiling) profileAdd("clientFn", performance.now() - started);
      return;
    }
    if (message.kind === "collab") {
      this.#collab.get(`${message.subject}\u0000${message.field}`)?.applyRemote(message.update);
      return;
    }
    if (message.kind === "room") {
      this.#rooms.get(message.room)?.apply(message.peers);
      return;
    }
    if (message.kind === "hello") {
      // §7.3 — freeze unless this client's generation is one the server accepts.
      const accepted =
        message.schema === this.#schemaHash ||
        (message.compatible?.includes(this.#schemaHash) ?? false);
      if (!accepted) {
        this.#outdate();
        return;
      }
      // A different epoch means the server's history or policy is not the
      // one this cache was built against: drop everything and re-query.
      if (this.#epoch !== undefined && this.#epoch !== message.epoch) {
        this.#epoch = message.epoch;
        this.#metaDirty = true;
        this.#dropCache();
      } else {
        if (this.#epoch !== message.epoch) {
          this.#epoch = message.epoch;
          this.#metaDirty = true;
          this.#persist();
        }
        if (this.#seenHello) {
          // After the handshake returns. Refreshing inline re-enters connect.
          queueMicrotask(() => {
            if (!this.#disconnect) return;
            for (const live of this.#fnLives) {
              // A watch whose first request the old connection cut off has
              // no cursor, and asks again too.
              if (live.cursor !== undefined || live.awaitingConnection) void live.refresh();
            }
          });
        }
      }
      this.#seenHello = true;
    }
  }

  /** Forget every cached triple and cursor, and re-run every watch from the server. */
  #dropCache(): void {
    for (const slot of this.#factRefs.values()) {
      if (slot.timer) clearTimeout(slot.timer);
    }
    this.#factRefs.clear();
    this.#covered.clear();
    this.#graceKeys.clear();
    this.#cursors.clear();
    this.#confirmed = new Store();
    this.#migrated.clear();
    this.#unconfirmed = false;
    this.#tripleDiff.clear();
    this.#replaceTriples = true;
    this.#cursorsDirty = true;
    this.#coveredDirty = true;
    this.#metaDirty = true;
    for (const live of this.#fnLives) {
      live.facts = [];
      live.syncedKeys = [];
      live.cursor = undefined;
    }
    for (const live of this.#fnLives) void live.refresh();
    this.#persist();
  }

  // ---------------------------------------------------------------------------
  // Watching
  // ---------------------------------------------------------------------------

  /**
   * Start watching a query function: run it, then keep its result current as
   * local writes land and the server sends updates. Returns immediately with
   * `status: "loading"`.
   *
   * It takes its arguments, never the caller: `client.watch(openForMe)`. The
   * caller is the connection.
   */
  watch<Args extends object, Result>(
    query: FunctionQuery<Args, Result>,
    ...rest: Record<string, never> extends Args ? [args?: Args] : [args: Args]
  ): FunctionLive<Result>;
  watch(query: FunctionQuery<object, unknown>, args?: object): FunctionLive<unknown> {
    this.#assertCurrent();
    if (!isFunctionQuery(query)) throw new Error("watch() takes a query function: app.query(async (db, ctx, args) => ...).");
    const live = new FunctionLive(this.#fnHost(), query, args ?? {});
    this.#fnLives.add(live as FunctionLive<any>);
    return live;
  }

  /** Ask the server to run a query function once (§6.11): `await client.run(openForMe)`. */
  run<Args extends object, Result>(
    query: FunctionQuery<Args, Result>,
    ...rest: Record<string, never> extends Args ? [args?: Args] : [args: Args]
  ): Promise<Result>;
  run(query: FunctionQuery<object, unknown>, args?: object): Promise<unknown> {
    this.#assertCurrent();
    if (!isFunctionQuery(query)) throw new Error("run() takes a query function: app.query(async (db, ctx, args) => ...).");
    return this.#runFunction(query, args ?? {});
  }

  async #runFunction(query: FunctionQuery<object, unknown>, args: object): Promise<unknown> {
    const send = this.#transport.fn;
    if (!send) throw new Error("This transport cannot run function queries.");
    const response = await send.call(this.#transport, {
      kind: "fn",
      schema: this.#schemaHash,
      hash: wireHash(query.hash, this.#schemaHash),
      args: args as Record<string, unknown>,
    });
    return response.result;
  }

  #fnHost(): FnLiveHost {
    return {
      schema: this.#app,
      schemaHash: this.#schemaHash,
      actorId: this.#actorId,
      booted: () => this.#booted,
      whenReady: () => this.ready,
      view: () => this.#view(),
      empty: () => this.#confirmed.size === 0 && this.#pending.length === 0,
      pendingCount: () => this.#pending.length,
      pendingOverlaps: (read) =>
        this.#pending.some((entry) =>
          overlapsReadSet(read, entry.delta, (entity, predicate) =>
            this.#view().match([entity, predicate, undefined]).map((triple) => encodeValue(triple[2])),
          ),
        ),
      connect: () => this.connect(),
      request: (message) => {
        const send = this.#transport.fn;
        if (!send) return Promise.reject(new Error("This transport cannot run function queries."));
        return send.call(this.#transport, message);
      },
      connected: () => this.syncStatus === "live",
      connection: () => this.#transport.connection?.() ?? 0,
      unwatch: (message) => {
        const send = this.#transport.fnUnwatch;
        if (!send) return Promise.resolve();
        return send.call(this.#transport, message);
      },
      applySync: (live, patch) => this.#applyFnSync(live as FunctionLive<any>, patch),
      covers: (read) =>
        coveredKeys(read).every((key) => this.#covered.has(key) || this.#graceKeys.has(key)),
      knows: (key) => this.#covered.has(key) || this.#graceKeys.has(key),
      unconfirmed: () => this.#unconfirmed,
      noteCovered: () => {
        this.#rebuildCovered();
        this.#coveredDirty = true;
        this.#persist();
      },
      cursorFor: (hash, argsKey) => this.#cursors.get(`${hash}\u0000${argsKey}`),
      adoptParked: (hash, argsKey) => {
        const key = `${hash}\u0000${argsKey}`;
        const parked = this.#parked.get(key);
        if (!parked) return undefined;
        clearTimeout(parked.timer);
        this.#parked.delete(key);
        this.#holdFacts(parked.facts);
        return { facts: parked.facts, ...(parked.run !== undefined ? { run: parked.run } : {}) };
      },
      rememberCursor: (hash, argsKey, cursor) => {
        this.#cursors.set(`${hash}\u0000${argsKey}`, cursor);
        this.#cursorsDirty = true;
        this.#persist();
      },
      reindex: (live, read) => this.#reindexFn(live as FunctionLive<any>, read),
      release: (live) => {
        const fn = live as FunctionLive<any>;
        const keys = fn.syncedKeys;
        this.#releaseFacts(fn.facts, true);
        this.#park(`${fn.query.hash}\u0000${argsKey(fn.args)}`, fn.facts, fn.run);
        fn.facts = [];
        fn.syncedKeys = [];
        this.#fnLives.delete(fn);
        this.#rebuildCovered();
        this.#graceCovered(keys);
      },
    };
  }

  /**
   * Keep a closed watch's facts for the grace period, for a watch reopened
   * with its cursor to take over. Unclaimed, they expire with the grace, and
   * so does the cursor: a later watch asks for the whole result.
   */
  #park(key: string, facts: Triple[], run?: number): void {
    const previous = this.#parked.get(key);
    if (previous) clearTimeout(previous.timer);
    if (!this.#cursors.has(key)) {
      this.#parked.delete(key);
      return;
    }
    const timer = setTimeout(() => {
      if (this.#parked.get(key)?.timer !== timer) return;
      this.#parked.delete(key);
      this.#cursors.delete(key);
      this.#cursorsDirty = true;
      this.#persist();
    }, this.#fnGraceMs);
    timer.unref?.();
    this.#parked.set(key, { facts, timer, ...(run !== undefined ? { run } : {}) });
  }

  #rebuildCovered(): void {
    this.#covered.clear();
    for (const live of this.#fnLives) {
      for (const key of live.syncedKeys) this.#covered.add(key);
    }
  }

  /** A closed watch's keys stay covered until the triple grace expires. */
  #graceCovered(keys: readonly string[]): void {
    const extra = keys.filter((key) => !this.#covered.has(key));
    if (extra.length === 0) return;
    for (const key of extra) this.#graceKeys.add(key);
    this.#coveredDirty = true;
    this.#persist();
    const timer = setTimeout(() => {
      for (const key of extra) {
        if (!this.#covered.has(key)) this.#graceKeys.delete(key);
      }
      this.#coveredDirty = true;
      this.#persist();
    }, this.#fnGraceMs);
    timer.unref?.();
  }

  #reindexFn(live: FunctionLive<any>, read: SealedReadSet | undefined): void {
    for (const key of live.indexedKeys) this.#byKey.get(key)?.delete(live);
    this.#ranged.delete(live);
    live.indexedKeys = read ? [...read.keys] : [];
    for (const key of live.indexedKeys) {
      let set = this.#byKey.get(key);
      if (!set) this.#byKey.set(key, (set = new Set()));
      set.add(live);
    }
    if (read && read.ranges.length > 0) this.#ranged.add(live);
  }

  #applyFnSync(live: FunctionLive<any>, patch: FnSyncPatch): void {
    // A full resync is the server's answer for the unconfirmed cache. A kept
    // triple this set does not include is removed, including a row the user
    // can no longer read. Triples the answer does include stay, and the hold
    // below refcounts them.
    if (patch.triples && this.#migrated.size > 0) {
      const affirmed = new Set(patch.triples.map((triple) => tripleKey(triple)));
      const dropped: Triple[] = [];
      for (const [key, triple] of this.#migrated) {
        if (affirmed.has(key)) this.#migrated.delete(key);
        else dropped.push(triple);
      }
      for (const triple of dropped) this.#migrated.delete(tripleKey(triple));
      if (dropped.length > 0) this.#applyConfirmed({ added: [], removed: dropped });
      if (this.#migrated.size === 0) this.#unconfirmed = false;
    }
    if (patch.reset || patch.triples) {
      const next = patch.triples ?? [];
      const prevKeys = factIndexes.get(live.facts) ?? indexFacts(live.facts);
      const nextKeys = indexFacts(next);
      const release: Triple[] = [];
      for (const [key, triple] of prevKeys) if (!nextKeys.has(key)) release.push(triple);
      this.#releaseFacts(release, false);
      const hold: Triple[] = [];
      for (const [key, triple] of nextKeys) if (!prevKeys.has(key)) hold.push(triple);
      this.#holdFacts(hold);
      live.facts = next;
    } else {
      const diff = diffFacts(live.facts, patch.added ?? [], patch.removed ?? []);
      this.#releaseFacts(diff.release, false);
      this.#holdFacts(diff.hold);
      live.facts = diff.next;
    }
    this.#persist();
  }

  #holdFacts(triples: Triple[]): void {
    for (const triple of triples) {
      const key = tripleKey(triple);
      const slot = this.#factRefs.get(key);
      if (slot) {
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = undefined;
        }
        slot.count++;
        continue;
      }
      this.#factRefs.set(key, { triple, count: 1 });
      this.#applyConfirmed({ added: [triple], removed: [] });
    }
  }

  #releaseFacts(triples: Triple[], grace: boolean): void {
    const dropped: Triple[] = [];
    for (const triple of triples) {
      const key = tripleKey(triple);
      const slot = this.#factRefs.get(key);
      if (!slot) continue;
      slot.count--;
      if (slot.count > 0) continue;
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      if (!grace) {
        this.#factRefs.delete(key);
        dropped.push(slot.triple);
        continue;
      }
      slot.timer = setTimeout(() => {
        if (slot.count > 0) return;
        this.#factRefs.delete(key);
        this.#applyConfirmed({ added: [], removed: [slot.triple] });
        this.#notify({ added: [], removed: [slot.triple] });
        this.#persist();
      }, this.#fnGraceMs);
      slot.timer.unref?.();
    }
    if (dropped.length > 0) this.#applyConfirmed({ added: [], removed: dropped });
  }

  // ---------------------------------------------------------------------------
  // Writing
  // ---------------------------------------------------------------------------

  /**
   * SPEC §8.2 — an optimistic write.
   *
   * The delta becomes visible SYNCHRONOUSLY: it is pushed onto the pending layer
   * and affected queries re-run before the network is touched. Everything after the
   * `await` is bookkeeping:
   *
   *   ack     confirmed absorbs the server's effective delta, pending entry dropped
   *   reject  pending entry dropped — reads recompute, so the UI reverts on its own
   *   network failure  same as reject; there is no offline queue (§11.1)
   *
   * There is no replay of the mutation FUNCTION, only of its delta (§8.1): `build`
   * runs exactly once, against confirmed + pending at that moment.
   *
   * Sends are SERIALIZED — one mutation in flight at a time, in the order written.
   * Concurrent HTTP requests can arrive at the server out of order, and a delta
   * built on an earlier optimistic write is only valid after that write landed
   * (the server would otherwise see, say, an update to a todo that does not exist
   * yet and derive the wrong verb). The optimistic layer keeps the UI instant; only
   * the wire waits.
   */
  async transact(build: (tx: Transaction) => void): Promise<"committed" | "queued"> {
    if (!this.#app.rawWrites) {
      // The server would refuse it after the paint. Say so before anything moves.
      throw new MutationRejected(
        "access",
        "This app does not accept raw writes. Use a registered mutation, or Schema.configure({ rawWrites: true }).",
      );
    }
    if (!this.#booted) await this.ready;
    this.#assertCurrent();
    const tx = new Transaction(this.schema, this.#view());
    build(tx);
    const { operations, delta } = tx.build();
    // Unique within this client only — that is all it needs to be, since the
    // client matches acks against its own pending list (SPEC §8.2).
    const mutationId = `m${++this.#mutationCounter}`;

    this.#pending.push({ mutationId, delta });
    this.#notify(delta);

    // Order is sacred: while queued writes exist, new ones join the queue rather
    // than overtaking it (§13).
    if (this.#outbox.length > 0) {
      this.#outbox.push({ mutationId, operations, delta });
      this.#outboxDirty = true;
      this.#persist();
      this.#scheduleDrain();
      return "queued";
    }

    const send = this.#sendChain.then(() =>
      this.#transport.transact({
        kind: "transact",
        schema: this.#schemaHash,
        mutationId,
        operations,
      }),
    );
    // The chain must survive a failed send — the NEXT mutation still goes out.
    this.#sendChain = send.catch(() => {});

    let response;
    try {
      response = await send;
    } catch (cause) {
      if (cause instanceof SchemaMismatchError) {
        this.#drop(mutationId);
        this.#outdate();
        throw cause;
      }
      // Network trouble (§13): keep the optimistic layer, queue the INTENT, and
      // resolve — the write is durable locally and will land when the wire heals.
      this.#outbox.push({ mutationId, operations, delta });
      this.#outboxDirty = true;
      this.#persist();
      this.#scheduleDrain();
      return "queued";
    }

    if (response.kind === "reject") {
      this.#drop(mutationId);
      throw new Error(`Transaction rejected: ${response.reason}`);
    }

    // The server's delta, not ours: §9.1 may have derived removes we could not
    // see, and §10.6 may have appended visibility diffs our write caused — so
    // notify for ITS predicates too, not only the pending delta's.
    this.#applyConfirmed(response.delta);
    this.#notify(response.delta);
    this.#drop(mutationId);
    return "committed";
  }

  /**
   * Run a registered mutation. The local function applies first and live
   * queries re-run before the server answers. The server runs it again inside
   * one transaction; its result replaces the optimistic one. A rejection rolls
   * the optimistic delta back and throws `MutationRejected`. A network failure
   * queues `{ hash, args, seed }` and replays it on reconnect.
   */
  async mutate<Args extends object, Result>(fn: FunctionMutation<Args, Result, any>, args: Args): Promise<Result> {
    if (!this.#booted) await this.ready;
    this.#assertCurrent();
    const seed: MutationSeed = {
      now: Date.now(),
      nonce: mintNonce(),
    };
    const mutationId = `m${++this.#mutationCounter}`;
    let local: Awaited<ReturnType<typeof executeMutation>> | undefined;
    // The local write check runs on a partial cache: the membership row that
    // grants a write may never have been synced here. A local denial only
    // means "do not paint it first". The write still goes to the server,
    // which decides.
    let paint = true;
    const run = (actorId: Id | undefined) =>
      executeMutation({
        mutation: fn as AnyFunctionMutation,
        args,
        store: this.#view(),
        schema: this.#app,
        seed,
        ...(actorId !== undefined ? { actorId } : {}),
      });
    try {
      try {
        local = await run(this.#actorId);
      } catch (cause) {
        if (!(cause instanceof MutationRejected) || cause.code !== "access") throw cause;
        local = await run(undefined);
        paint = false;
      }
    } catch (cause) {
      if (cause instanceof MutationRejected) throw cause;
      throw new MutationRejected("failed", cause instanceof Error ? cause.message : String(cause));
    }
    if (paint) {
      this.#pending.push({ mutationId, delta: local.delta });
      this.#notify(local.delta);
    }

    const call = {
      hash: wireHash(fn.hash, this.#schemaHash),
      args: args as Record<string, unknown>,
      seed,
    };
    if (this.#outbox.length > 0) {
      this.#outbox.push({ mutationId, operations: local.operations, delta: local.delta, call });
      this.#outboxDirty = true;
      this.#persist();
      this.#scheduleDrain();
      return local.result as Result;
    }

    const sendFn = this.#transport.mutate;
    if (!sendFn) {
      this.#drop(mutationId);
      throw new Error("This transport cannot run function mutations.");
    }
    const message = {
      kind: "mutate" as const,
      schema: this.#schemaHash,
      hash: call.hash,
      args: call.args,
      seed,
      mutationId,
    };
    // The next call may send as soon as this frame is written. Waiting for
    // the ack here is what kept a single writer at one batch per fsync.
    let pending: ReturnType<typeof sendFn> | undefined;
    const handed = this.#sendChain.then(() => {
      pending = sendFn.call(this.#transport, message);
    });
    this.#sendChain = handed.then(
      () => undefined,
      () => undefined,
    );

    let response;
    try {
      await handed;
      response = await pending!;
    } catch (cause) {
      if (cause instanceof SchemaMismatchError) {
        this.#drop(mutationId);
        this.#outdate();
        throw cause;
      }
      this.#outbox.push({ mutationId, operations: local.operations, delta: local.delta, call });
      this.#outboxDirty = true;
      this.#persist();
      this.#scheduleDrain();
      return local.result as Result;
    }

    if (response.kind === "reject") {
      this.#drop(mutationId);
      throw new MutationRejected(response.code ?? "failed", response.reason);
    }
    this.#rebase(mutationId, response);
    return (response.result === undefined ? local.result : response.result) as Result;
  }

  /**
   * Swap the optimistic overlay for the server's post-state of the subjects
   * the function touched, and re-run the watches those subjects affect. One
   * notification, so a no-op on the server does not flash the stale value.
   */
  #rebase(mutationId: string, ack: { delta: Delta; touched?: string[]; subjects?: Triple[] }): void {
    const index = this.#pending.findIndex((entry) => entry.mutationId === mutationId);
    const pending = index === -1 ? undefined : this.#pending.splice(index, 1)[0];
    const ids = new Set<string>(ack.touched ?? []);
    for (const triple of ack.subjects ?? []) ids.add(triple[0]);
    if (ids.size > 0) {
      // The touched rows' triples, by subject: a copy of the whole store,
      // filtered, cost every triple the client holds on every write's ack.
      const removed: Triple[] = [];
      for (const id of ids) for (const triple of this.#confirmed.match([id, undefined, undefined])) removed.push(triple);
      this.#applyConfirmed({ added: ack.subjects ?? [], removed });
      this.#notify({
        added: [...(pending?.delta.added ?? []), ...(ack.subjects ?? [])],
        removed: [...(pending?.delta.removed ?? []), ...removed],
      });
      return;
    }
    this.#applyConfirmed(ack.delta);
    this.#notify({
      added: [...(pending?.delta.added ?? []), ...ack.delta.added],
      removed: [...(pending?.delta.removed ?? []), ...ack.delta.removed],
    });
  }

  #scheduleDrain(): void {
    // Nothing queued: a timer per connection just to notice an empty outbox
    // piles up on a shared event loop. A later enqueue schedules the drain.
    if (this.#outbox.length === 0 || this.#drainTimer || this.#draining) return;
    this.#drainTimer = setTimeout(() => {
      this.#drainTimer = undefined;
      void this.#drain();
    }, reconnectDelay(this.#drainAttempt));
    this.#drainAttempt++;
    this.#drainTimer.unref?.();
  }

  /** Replay the outbox serially; stop on network trouble and retry later (§13). */
  async #drain(): Promise<void> {
    if (this.#draining || this.#outdated) return;
    this.#draining = true;
    let retry = false;
    try {
      while (this.#outbox.length > 0) {
        const entry = this.#outbox[0]!;
        let response;
        try {
          response = entry.call
            ? await this.#transport.mutate?.call(this.#transport, {
                kind: "mutate",
                schema: this.#schemaHash,
                hash: entry.call.hash,
                args: entry.call.args,
                seed: entry.call.seed,
                mutationId: entry.mutationId,
              })
            : await this.#transport.transact({
                kind: "transact",
                schema: this.#schemaHash,
                mutationId: entry.mutationId,
                operations: entry.operations,
              });
          if (!response) throw new Error("This transport cannot run function mutations.");
        } catch (cause) {
          if (cause instanceof SchemaMismatchError) this.#outdate();
          // Scheduled once the drain has finished: scheduled here, it found
          // the drain still running and did nothing, and the outbox waited
          // for the next write or a `connect()` to be sent at all.
          else retry = true;
          return;
        }
        this.#outbox.shift();
        this.#outboxDirty = true;
        if (response.kind === "reject") {
          for (const listener of this.#rejectedListeners) {
            listener(entry.mutationId, response.reason);
          }
          this.#drop(entry.mutationId);
        } else if (entry.call) {
          this.#rebase(entry.mutationId, response);
        } else {
          this.#applyConfirmed(response.delta);
          this.#notify(response.delta);
          this.#drop(entry.mutationId);
        }
        this.#persist();
      }
      this.#drainAttempt = 0;
    } finally {
      this.#draining = false;
      if (retry) this.#scheduleDrain();
    }
  }

  /** Remove one pending delta and re-run the queries it touched (SPEC §8.2). */
  #drop(mutationId: string): void {
    const index = this.#pending.findIndex((m) => m.mutationId === mutationId);
    if (index === -1) return;
    const [dropped] = this.#pending.splice(index, 1);
    this.#notify(dropped!.delta);
  }

  /** Keys for "this attribute, on rows that match an equality". */
  #avaKeys(entity: string, attribute: string, delta: Delta): string[] {
    const keys: string[] = [];
    const seen = new Set<string>();
    const add = (predicate: string, value: string) => {
      const key = keyAVA(predicate, value, attribute);
      if (seen.has(key)) return;
      seen.add(key);
      keys.push(key);
    };
    for (const [, predicate, value] of this.#view().match([entity, undefined, undefined])) {
      add(predicate, encodeValue(value));
    }
    for (const triple of [...delta.added, ...delta.removed]) {
      if (triple[0] === entity) add(triple[1], encodeValue(triple[2]));
    }
    return keys;
  }

  /**
   * SPEC §6.4 — route a delta to the watches it can possibly affect: the ones
   * whose read set holds one of its keys. An unrelated write costs a few map
   * lookups, not a re-run.
   */
  #notify(delta: Delta): void {
    this.#persist();
    const hit = new Set<FunctionLive<any>>();
    const profiling = profileOn();
    for (const change of writeChanges(delta)) {
      const avaAt = profiling ? performance.now() : 0;
      const ava = this.#avaKeys(change.entity, change.attribute, delta);
      if (profiling) profileAdd("clientAva", performance.now() - avaAt);
      const keys = [
        KEY_ALL,
        keyE(change.entity),
        keyEA(change.entity, change.attribute),
        keyMA(change.attribute),
        ...change.values.map((value) => keyAV(change.attribute, value)),
        ...ava,
      ];
      for (const key of keys) {
        for (const live of this.#byKey.get(key) ?? []) hit.add(live);
      }
    }
    for (const live of this.#ranged) {
      const read = live.readSet();
      if (read && overlapsReadSet(read, delta)) hit.add(live);
    }
    for (const live of hit) live.onLocal(delta);
  }
}

export class CollabText {
  text: string;
  #stored: string | undefined;
  #listeners = new Set<(text: string) => void>();

  constructor(
    private readonly host: {
      read: () => string | undefined;
      send: (update: string) => Promise<void>;
    },
  ) {
    this.#stored = host.read();
    this.text = collabPlainText(this.#stored);
  }

  insert(index: number, text: string): void {
    this.#edit({ insert: { index, text } });
  }

  delete(index: number, length: number): void {
    this.#edit({ delete: { index, length } });
  }

  subscribe(listener: (text: string) => void): () => void {
    this.#listeners.add(listener);
    listener(this.text);
    return () => this.#listeners.delete(listener);
  }

  /** A broadcast update from someone else. Applying our own echo twice is a no-op. */
  applyRemote(update: string): void {
    const next = applyCollabUpdateTo(this.#stored, update);
    this.#stored = next.stored;
    if (next.text === this.text) return;
    this.text = next.text;
    for (const listener of this.#listeners) listener(this.text);
  }

  #edit(edit: Parameters<typeof localCollabEdit>[1]): void {
    const next = localCollabEdit(this.#stored, edit);
    this.#stored = next.stored;
    this.text = next.text;
    for (const listener of this.#listeners) listener(this.text);
    void this.host.send(next.update);
  }
}

export class Room<S = unknown> {
  peers: { actor: string; state: S }[] = [];
  #listeners = new Set<(peers: { actor: string; state: S }[]) => void>();

  constructor(
    readonly room: string,
    private readonly send: (message: { kind: "room"; room: string; state?: unknown; watch?: boolean }) => Promise<void>,
  ) {}

  set(state: S): void {
    void this.send({ kind: "room", room: this.room, state, watch: true });
  }

  /** Drop our state. The server forgets it, and so does a disconnect. */
  leave(): void {
    void this.send({ kind: "room", room: this.room, state: null });
  }

  watch(listener: (peers: { actor: string; state: S }[]) => void): () => void {
    this.#listeners.add(listener);
    listener(this.peers);
    void this.send({ kind: "room", room: this.room, watch: true });
    return () => this.#listeners.delete(listener);
  }

  apply(peers: { actor: string; state: unknown }[]): void {
    this.peers = peers as { actor: string; state: S }[];
    for (const listener of this.#listeners) listener(this.peers);
  }
}

/**
 * Each facts array's facts by key. An update diffed every fact the watch held,
 * writing out each one's key, though it changes a few: on a busy board, a
 * large share of what a client spent. An array's index moves to the next one.
 */
const factIndexes = new WeakMap<Triple[], Map<string, Triple>>();

function indexFacts(facts: Triple[]): Map<string, Triple> {
  const index = new Map<string, Triple>();
  for (const triple of facts) index.set(tripleKey(triple), triple);
  factIndexes.set(facts, index);
  return index;
}

function diffFacts(
  current: Triple[],
  added: Triple[],
  removed: Triple[],
): { next: Triple[]; hold: Triple[]; release: Triple[] } {
  const index = factIndexes.get(current) ?? indexFacts(current);
  factIndexes.delete(current);
  const release: Triple[] = [];
  for (const triple of removed) {
    const key = tripleKey(triple);
    const had = index.get(key);
    if (had === undefined) continue;
    index.delete(key);
    release.push(had);
  }
  const hold: Triple[] = [];
  for (const triple of added) {
    const key = tripleKey(triple);
    if (index.has(key)) continue;
    index.set(key, triple);
    hold.push(triple);
  }
  const next = [...index.values()];
  factIndexes.set(next, index);
  return { next, hold, release };
}

/** 12 hex chars from Web Crypto. Same call in the browser and in Node. */
function mintNonce(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}
