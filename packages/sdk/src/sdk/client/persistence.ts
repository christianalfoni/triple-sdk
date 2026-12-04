/**
 * SPEC §13 — where a client keeps the cache across a reload.
 *
 * Reads never touch this. The in-memory store is the read path. `load` runs
 * once at boot; `client.ready` resolves when it finishes. Later flushes are
 * one transaction: per-triple puts and deletes, plus the outbox, cursors,
 * covered keys, and meta. Nothing stringifies the whole store.
 */

import type { MutationSeed } from "../shared/fnmutate.ts";
import type { Operation } from "../shared/protocol.ts";
import type { Delta, Triple } from "../shared/types.ts";
import { tripleKey } from "../shared/value.ts";

export type PersistedOutboxEntry = {
  mutationId: string;
  operations: Operation[];
  delta: Delta;
  /** Set when the queued write is a function mutation. Replay sends hash, args, and seed. */
  call?: { hash: string; args: Record<string, unknown>; seed: MutationSeed };
};

/** What `load` returns. Absent means nothing has been saved. */
export type PersistedSnapshot = {
  schema: string;
  /** Who the cache was filled for. A different caller does not inherit it. */
  actor?: string;
  epoch?: number;
  version: number;
  triples: Triple[];
  outbox: PersistedOutboxEntry[];
  cursors: [string, number][];
  covered: string[];
};

/**
 * One flush. Triples are incremental. `outbox`, `cursors`, and `covered` are
 * present only when that set changed, and then they replace the stored set.
 * `replaceTriples` clears every stored triple first (epoch change, or a schema
 * change that then puts back the triples that still validate).
 */
export type PersistenceBatch = {
  meta: { schema: string; actor?: string; epoch?: number; version: number };
  putTriples: Triple[];
  deleteTripleKeys: string[];
  outbox?: PersistedOutboxEntry[];
  cursors?: [string, number][];
  covered?: string[];
  replaceTriples?: boolean;
};

export interface ClientPersistence {
  load(): Promise<PersistedSnapshot | null>;
  write(batch: PersistenceBatch): Promise<void>;
}

type MemoryState = {
  schema: string;
  actor?: string;
  epoch?: number;
  version: number;
  triples: Map<string, Triple>;
  outbox: PersistedOutboxEntry[];
  cursors: Map<string, number>;
  covered: Set<string>;
};

export type MemoryPersistence = ClientPersistence & {
  /** Durable state after the last committed write, or the initial snapshot. */
  snapshot(): PersistedSnapshot | null;
  /** Committed `write` calls. */
  writes: number;
  /** The last committed batch, so a test can see that a flush was incremental. */
  lastBatch: PersistenceBatch | null;
};

function cloneSnapshot(state: MemoryState): PersistedSnapshot {
  return {
    schema: state.schema,
    ...(state.actor !== undefined ? { actor: state.actor } : {}),
    ...(state.epoch !== undefined ? { epoch: state.epoch } : {}),
    version: state.version,
    triples: [...state.triples.values()].map((triple) => structuredClone(triple)),
    outbox: structuredClone(state.outbox),
    cursors: [...state.cursors],
    covered: [...state.covered],
  };
}

function stateFromSnapshot(snapshot: PersistedSnapshot): MemoryState {
  return {
    schema: snapshot.schema,
    ...(snapshot.actor !== undefined ? { actor: snapshot.actor } : {}),
    ...(snapshot.epoch !== undefined ? { epoch: snapshot.epoch } : {}),
    version: snapshot.version,
    triples: new Map(snapshot.triples.map((triple) => [tripleKey(triple), structuredClone(triple)])),
    outbox: structuredClone(snapshot.outbox),
    cursors: new Map(snapshot.cursors),
    covered: new Set(snapshot.covered),
  };
}

/** In-memory adapter for Node and tests. Same batch shape as IndexedDB. */
export function memoryPersistence(initial?: PersistedSnapshot | null): MemoryPersistence {
  let state: MemoryState | null = initial ? stateFromSnapshot(initial) : null;
  const adapter: MemoryPersistence = {
    writes: 0,
    lastBatch: null,
    async load() {
      return state ? cloneSnapshot(state) : null;
    },
    async write(batch) {
      const next: MemoryState = state ?? {
        schema: batch.meta.schema,
        version: batch.meta.version,
        triples: new Map(),
        outbox: [],
        cursors: new Map(),
        covered: new Set(),
      };
      if (batch.meta.epoch !== undefined) next.epoch = batch.meta.epoch;
      else delete next.epoch;
      if (batch.meta.actor !== undefined) next.actor = batch.meta.actor;
      else delete next.actor;
      next.schema = batch.meta.schema;
      next.version = batch.meta.version;
      if (batch.replaceTriples) next.triples.clear();
      for (const key of batch.deleteTripleKeys) next.triples.delete(key);
      for (const triple of batch.putTriples) next.triples.set(tripleKey(triple), structuredClone(triple));
      if (batch.outbox) next.outbox = structuredClone(batch.outbox);
      if (batch.cursors) next.cursors = new Map(batch.cursors);
      if (batch.covered) next.covered = new Set(batch.covered);
      state = next;
      adapter.writes += 1;
      adapter.lastBatch = structuredClone(batch);
    },
    snapshot() {
      return state ? cloneSnapshot(state) : null;
    },
  };
  return adapter;
}

const STORES = ["triples", "meta", "outbox", "cursors", "covered"] as const;

type MetaRecord = { schema: string; version: number; epoch?: number; actor?: string };

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const store of STORES) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
}

/**
 * Browser adapter. One database, one transaction per flush.
 * `name` is the IndexedDB database name, so two apps do not share a cache.
 */
export function indexedDbPersistence(options?: { name?: string }): ClientPersistence {
  const name = options?.name ?? "triple-sdk";
  let opening: Promise<IDBDatabase> | undefined;
  const db = () => (opening ??= openDatabase(name));

  return {
    async load() {
      const database = await db();
      const tx = database.transaction([...STORES], "readonly");
      const done = transactionDone(tx);
      const metaReq = tx.objectStore("meta").get("meta");
      const triplesReq = tx.objectStore("triples").getAll();
      const outboxReq = tx.objectStore("outbox").get("outbox");
      const cursorKeysReq = tx.objectStore("cursors").getAllKeys();
      const cursorValuesReq = tx.objectStore("cursors").getAll();
      const coveredReq = tx.objectStore("covered").getAllKeys();
      await done;
      const meta = metaReq.result as MetaRecord | undefined;
      if (!meta || typeof meta.schema !== "string" || typeof meta.version !== "number") return null;
      const triples: Triple[] = [];
      for (const value of triplesReq.result as unknown[]) {
        if (Array.isArray(value) && value.length === 3) triples.push(value as Triple);
      }
      const rawOutbox = outboxReq.result;
      const outbox = Array.isArray(rawOutbox) ? (rawOutbox as PersistedOutboxEntry[]) : [];
      const keys = cursorKeysReq.result as IDBValidKey[];
      const values = cursorValuesReq.result as unknown[];
      const cursors: [string, number][] = [];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = values[i];
        if (typeof key === "string" && typeof value === "number") cursors.push([key, value]);
      }
      const covered = (coveredReq.result as IDBValidKey[]).filter((key): key is string => typeof key === "string");
      return {
        schema: meta.schema,
        ...(typeof meta.actor === "string" ? { actor: meta.actor } : {}),
        ...(meta.epoch !== undefined ? { epoch: meta.epoch } : {}),
        version: meta.version,
        triples,
        outbox,
        cursors,
        covered,
      };
    },

    async write(batch) {
      const database = await db();
      const tx = database.transaction([...STORES], "readwrite");
      const done = transactionDone(tx);
      const triples = tx.objectStore("triples");
      if (batch.replaceTriples) triples.clear();
      for (const key of batch.deleteTripleKeys) triples.delete(key);
      for (const triple of batch.putTriples) triples.put(triple, tripleKey(triple));
      const meta: MetaRecord = { schema: batch.meta.schema, version: batch.meta.version };
      if (batch.meta.epoch !== undefined) meta.epoch = batch.meta.epoch;
      if (batch.meta.actor !== undefined) meta.actor = batch.meta.actor;
      tx.objectStore("meta").put(meta, "meta");
      if (batch.outbox) tx.objectStore("outbox").put(batch.outbox, "outbox");
      if (batch.cursors) {
        const cursors = tx.objectStore("cursors");
        cursors.clear();
        for (const [key, cursor] of batch.cursors) cursors.put(cursor, key);
      }
      if (batch.covered) {
        const covered = tx.objectStore("covered");
        covered.clear();
        for (const key of batch.covered) covered.put(true, key);
      }
      await done;
    },
  };
}
