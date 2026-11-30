/**
 * How the client talks to the server. One interface, so realtime (SPEC §7) is a new
 * implementation rather than a rewrite of TripleClient.
 */

import {
  SchemaMismatchError,
  type AckMessage,
  type BroadcastMessage,
  type SyncSubscribe,
  type QueryMessage,
  type QueryResultMessage,
  type RejectMessage,
  type StreamMessage,
  type TransactMessage,
} from "../shared/protocol.ts";

export { SchemaMismatchError } from "../shared/protocol.ts";

export interface Transport {
  query(message: QueryMessage): Promise<QueryResultMessage>;
  transact(message: TransactMessage): Promise<AckMessage | RejectMessage>;
  broadcast(message: BroadcastMessage): Promise<void>;
  /**
   * Open a live delta stream (SPEC §7.7). `getSince` is consulted on every
   * (re)connect so a reconnect resumes from the client's current version (§7.3);
   * a client at version 0 subscribes live-only — state comes from queries, not
   * history. `getSync`, when it returns a subscribe payload, installs the
   * client's queries (§7.8) instead. Returns a disconnect function.
   */
  deltas(
    getSince: () => number,
    onMessage: (message: StreamMessage) => void,
    getSync?: () => SyncSubscribe | null,
  ): () => void;
}

/** How long to wait before the next reconnect. */
export type ReconnectPolicy = {
  /** Random delay is drawn from 0..this, doubled each failed attempt. Default 1000. */
  jitterMs?: number;
  /** Cap on that delay. Default 30_000. */
  maxMs?: number;
};

/**
 * Wait before retrying a dropped stream. The spread is `0..jitterMs`, doubled
 * on each consecutive failure and capped at `maxMs`. A server `retry-after`
 * is a floor: the client waits at least that long, and still jitters above it
 * when its own delay is longer.
 */
export function reconnectDelay(
  attempt: number,
  policy: ReconnectPolicy = {},
  retryAfterMs = 0,
  random: () => number = Math.random,
): number {
  const jitter = policy.jitterMs ?? 1_000;
  const max = policy.maxMs ?? 30_000;
  const scaled = Math.min(max, jitter * 2 ** Math.max(0, attempt));
  const spread = Math.min(scaled, Math.floor(Math.max(0, random()) * (scaled + 1)));
  return Math.max(spread, Math.max(0, retryAfterMs));
}

/** HTTP for request/response, Server-Sent Events for the delta stream. */
export class HttpTransport implements Transport {
  constructor(
    private readonly baseUrl = "/api",
    /** Sent with every request AND the delta stream — where auth rides. */
    private readonly headers: Record<string, string> = {},
    private readonly reconnect: ReconnectPolicy = {},
  ) {}

  async query(message: QueryMessage): Promise<QueryResultMessage> {
    const res = await fetch(`${this.baseUrl}/query`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 409) throw new SchemaMismatchError();
    if (!res.ok) throw new Error(`query failed: ${res.status}`);
    return (await res.json()) as QueryResultMessage;
  }

  async broadcast(message: BroadcastMessage): Promise<void> {
    await fetch(`${this.baseUrl}/broadcast`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
  }

  async transact(message: TransactMessage): Promise<AckMessage | RejectMessage> {
    const res = await fetch(`${this.baseUrl}/transact`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 409) throw new SchemaMismatchError();
    if (!res.ok) throw new Error(`transact failed: ${res.status}`);
    return (await res.json()) as AckMessage | RejectMessage;
  }

  deltas(
    getSince: () => number,
    onMessage: (message: StreamMessage) => void,
    getSync?: () => SyncSubscribe | null,
  ): () => void {
    let stopped = false;
    let controller = new AbortController();

    const run = async (): Promise<void> => {
      let attempt = 0;
      while (!stopped) {
        controller = new AbortController();
        let retryAfter = 0;
        let sawData = false;
        try {
          const sync = getSync?.() ?? null;
          const since = getSince();
          const query = sync
            ? `?sync=${encodeURIComponent(JSON.stringify(sync))}`
            : since > 0
              ? `?since=${since}`
              : "";
          const res = await fetch(`${this.baseUrl}/subscribe${query}`, {
            headers: { ...this.headers, accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (res.status === 429) {
            retryAfter = Number(res.headers.get("retry-after")) * 1000 || 1_000;
            throw new Error("busy");
          }
          if (!res.ok || !res.body) throw new Error(`subscribe failed: ${res.status}`);

          // Parse the SSE stream by hand: events are separated by a blank line,
          // payloads are `data: ` lines. ~15 lines beats a dependency.
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let retrying = false;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) !== -1) {
              const event = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of event.split("\n")) {
                if (!line.startsWith("data: ")) continue;
                const message = JSON.parse(line.slice(6)) as StreamMessage;
                if (message.kind === "retry") {
                  retryAfter = message.afterMs;
                  retrying = true;
                  break;
                }
                sawData = true;
                onMessage(message);
              }
              if (retrying) break;
            }
            if (retrying) break;
          }
        } catch {
          // Connection lost or aborted — fall through to the retry loop.
        }
        if (stopped) return;
        if (sawData) attempt = 0;
        const wait = reconnectDelay(attempt, this.reconnect, retryAfter);
        attempt++;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    };
    void run();

    return () => {
      stopped = true;
      controller.abort();
    };
  }
}