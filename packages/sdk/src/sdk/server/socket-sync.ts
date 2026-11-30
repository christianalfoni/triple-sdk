/**
 * Hibernating WebSocket fan-out for a Durable Object cell.
 *
 * The isolate does not keep a subscriber list. Each socket stores its actor,
 * its queries, and the stamp of the shared result it has applied. A write
 * encodes the diff once per result and sends that string to every socket on
 * the stamp it starts from. Sockets behind that stamp, and every socket after
 * the isolate is evicted, catch up from the stored cursor (a diff when the
 * cursor is still in the log, otherwise the cached reset) and then sit on
 * the shared stream.
 *
 * Accepts are drained in batches so a reconnect storm yields the thread.
 */

import type { SyncSubscribe } from "../shared/protocol.ts";
import type { SharedFrame, HeldQuery } from "./sync.ts";
import { encodeStreamMessage, rememberShared } from "./sync.ts";
import type { TripleServer } from "./server.ts";

/** The slice of a hibernatable WebSocket this fan-out uses. */
export type SyncSocket = {
  send(data: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  close?(code?: number, reason?: string): void;
};

type AttQuery = { name: string; version: number; stamp: number; key: string };

type Attachment = {
  actor: string;
  sync: SyncSubscribe;
  queries: AttQuery[];
};

const YIELD_EVERY = 32;
const BUSY_AFTER = 1024;

function yieldThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function snapshot(held: Map<string, HeldQuery>): AttQuery[] {
  return [...held.entries()].map(([name, value]) => ({ name, ...value }));
}

export function createSocketSync(
  server: TripleServer,
  sockets: () => readonly SyncSocket[],
  yieldEvery = YIELD_EVERY,
  busyAfter = BUSY_AFTER,
) {
  const queue: { socket: SyncSocket; actor: string; sync: SyncSubscribe }[] = [];
  let draining = false;
  let servingWrite = 0;
  let handed = 0;
  let peak = 0;

  const connect = (item: { socket: SyncSocket; actor: string; sync: SyncSubscribe }): void => {
    const sub = server.openSync(item.actor, (message) => {
      item.socket.send(encodeStreamMessage(message));
    }, item.sync);
    const attachment: Attachment = { actor: item.actor, sync: item.sync, queries: snapshot(sub.held) };
    item.socket.serializeAttachment(attachment);
  };

  const drain = async (): Promise<void> => {
    draining = true;
    // Let the rest of this turn's accepts land so they share one batch,
    // and so a write queued alongside them runs first.
    await yieldThread();
    try {
      while (queue.length > 0) {
        while (servingWrite > 0) await yieldThread();
        // The first sockets of a storm are one at a time, so a write that
        // arrives with them is not stuck behind a whole batch. After that,
        // yield between every socket while a write is in progress, and
        // otherwise every `yieldEvery` sockets.
        // One socket first, so a write is not stuck inside the opening batch.
        // After that, a write breaks the batch and the rest is put back.
        const batch = queue.splice(0, handed === 0 || servingWrite > 0 ? 1 : yieldEvery);
        for (let index = 0; index < batch.length; index++) {
          if (servingWrite > 0) {
            queue.unshift(...batch.slice(index).reverse());
            break;
          }
          connect(batch[index]!);
          handed++;
          if (servingWrite > 0) {
            queue.unshift(...batch.slice(index + 1).reverse());
            break;
          }
        }
        if (queue.length > 0) await yieldThread();
      }
    } finally {
      draining = false;
      if (queue.length > 0) void drain();
    }
  };

  const rejoinOne = (socket: SyncSocket, att: Attachment): void => {
    const request: SyncSubscribe = {
      ...att.sync,
      queries: att.sync.queries.map((query) => {
        const held = att.queries.find((item) => item.name === query.name);
        return held ? { ...query, cursor: held.version } : query;
      }),
    };
    const held = att.queries.map((query) => [query.name, { version: query.version, stamp: query.stamp, key: query.key }] as const);
    const sub = server.resumeSync(att.actor, (message) => {
      socket.send(encodeStreamMessage(message));
    }, request, held);
    socket.serializeAttachment({ actor: att.actor, sync: request, queries: snapshot(sub.held) } satisfies Attachment);
  };

  const rejoin = async (open: readonly SyncSocket[]): Promise<void> => {
    for (let index = 0; index < open.length; index += yieldEvery) {
      const batch = open.slice(index, index + yieldEvery);
      for (const socket of batch) {
        const att = socket.deserializeAttachment() as Attachment | null;
        if (att) rejoinOne(socket, att);
      }
      if (index + yieldEvery < open.length) await yieldThread();
    }
  };

  const apply = (socket: SyncSocket, frames: readonly SharedFrame[]): void => {
    const att = socket.deserializeAttachment() as Attachment | null;
    if (!att) return;
    let behind = false;
    for (const frame of frames) {
      for (const query of att.queries) {
        if (query.key !== frame.key) continue;
        if (query.stamp !== frame.fromStamp) {
          behind = true;
          continue;
        }
        const message = {
          kind: "diff" as const,
          query: query.name,
          version: frame.version,
          added: frame.added,
          removed: frame.removed,
        };
        rememberShared(message, frame.shared, frame.encoded);
        socket.send(encodeStreamMessage(message));
        query.stamp = frame.stamp;
        query.version = frame.version;
      }
    }
    if (behind) {
      rejoinOne(socket, att);
      return;
    }
    socket.serializeAttachment(att);
  };

  return {
    /** Queue a socket. Past `busyAfter` the socket is told to retry instead of joining. */
    accept(socket: SyncSocket, actor: string, sync: SyncSubscribe): void {
      if (queue.length >= busyAfter) {
        const afterMs = Math.min(5_000, 200 + queue.length);
        socket.send(`{"kind":"retry","afterMs":${afterMs}}`);
        socket.close?.(1013, "busy");
        return;
      }
      queue.push({ socket, actor, sync });
      if (queue.length > peak) peak = queue.length;
      if (!draining) void drain();
    },
    /**
     * Deliver one commit. After eviction there are no shared results yet, so
     * every socket catches up from its cursor instead of taking a frame that
     * was never built. A membership change does the same.
     */
    push(frames: readonly SharedFrame[], info: { membership: boolean }): void {
      const open = sockets();
      if (open.length === 0) return;
      servingWrite++;
      try {
      if (info.membership || server.syncGroups() === 0) {
        void rejoin(open);
        return;
      }
      for (const socket of open) apply(socket, frames);
      } finally {
        servingWrite--;
      }
    },
    queueStats(): { queued: number; peak: number } {
      return { queued: queue.length, peak };
    },
    resetPeak(): void {
      peak = queue.length;
      handed = 0;
    },
  };
}
