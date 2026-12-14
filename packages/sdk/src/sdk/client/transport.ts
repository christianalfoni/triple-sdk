/**
 * How the client talks to the server. One interface, so realtime (SPEC §7) is a new
 * implementation rather than a rewrite of TripleClient.
 */

import {
  SchemaMismatchError,
  type AckMessage,
  type BroadcastMessage,
  type CollabMessage,
  type CollabResultMessage,
  type FnRequestMessage,
  type FnResultMessage,
  type FnUnwatchMessage,
  type MutateMessage,
  type RoomMessage,
  type RejectMessage,
  type StreamMessage,
  type TransactMessage,
} from "../shared/protocol.ts";

/**
 * A request that got no answer because the connection went away (or was
 * never there). Nothing was decided: asked again once connected, it may
 * well succeed. Any other error is the server's answer.
 */
export class ConnectionLost extends Error {
  override readonly name = "ConnectionLost";
}

export { SchemaMismatchError } from "../shared/protocol.ts";

/**
 * Reconnect wait. Exponential, capped at 30s, with jitter so a blip doesn't
 * wake every client in the same millisecond. `attempt` starts at 0.
 */
export function reconnectDelay(attempt: number, random = Math.random()): number {
  const exp = Math.min(30_000, 200 * 2 ** Math.max(0, attempt));
  return Math.round(exp * (0.5 + random * 0.5));
}

export interface Transport {
  transact(message: TransactMessage): Promise<AckMessage | RejectMessage>;
  broadcast(message: BroadcastMessage): Promise<void>;
  /** §6.11 — run or watch a registered function. Optional so older transports still typecheck. */
  fn?(message: FnRequestMessage): Promise<FnResultMessage>;
  fnUnwatch?(message: FnUnwatchMessage): Promise<void>;
  /**
   * Which connection is open now: a number that changes each time a new one
   * opens. The server lets go of a connection's watches when it closes, so a
   * watch is unwatched only on the connection it was made on. Absent: one
   * connection for good.
   */
  connection?(): number;
  /** Run a registered mutation. Optional so older transports still typecheck. */
  mutate?(message: MutateMessage): Promise<AckMessage | RejectMessage>;
  collab?(message: CollabMessage): Promise<CollabResultMessage | RejectMessage>;
  presence?(message: RoomMessage): Promise<{ peers: { actor: string; state: unknown }[] }>;
  /**
   * Open the stream (SPEC §7.7): `hello` first, then query-function updates,
   * collaborative-text updates, presence rosters and ephemeral broadcasts. It
   * reconnects on its own; on each (re)connect the client's watches resume
   * from their cursors. Returns a disconnect function.
   */
  stream(
    onMessage: (message: StreamMessage) => void,
    onStatus?: (status: "live" | "reconnecting") => void,
  ): () => void;
}

/** HTTP for request/response, Server-Sent Events for the stream. */
export class HttpTransport implements Transport {
  constructor(
    private readonly baseUrl = "/api",
    /** Sent with every request AND the stream — where actor rides. */
    private readonly headers: Record<string, string> = {},
  ) {}

  async fn(message: FnRequestMessage): Promise<FnResultMessage> {
    const res = await fetch(`${this.baseUrl}/fn`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 409) throw new SchemaMismatchError();
    if (!res.ok) {
      const detail = (await res.json().catch(() => undefined)) as { error?: string; code?: string } | undefined;
      const error = new Error(detail?.error ?? `function query failed: ${res.status}`);
      (error as Error & { code?: string }).code = detail?.code;
      throw error;
    }
    return (await res.json()) as FnResultMessage;
  }

  async mutate(message: MutateMessage): Promise<AckMessage | RejectMessage> {
    const res = await fetch(`${this.baseUrl}/mutate`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 409) throw new SchemaMismatchError();
    if (!res.ok) throw new Error(`mutate failed: ${res.status}`);
    return (await res.json()) as AckMessage | RejectMessage;
  }

  async collab(message: CollabMessage): Promise<CollabResultMessage | RejectMessage> {
    const res = await fetch(`${this.baseUrl}/collab`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (res.status === 409) throw new SchemaMismatchError();
    if (!res.ok) throw new Error(`collab failed: ${res.status}`);
    return (await res.json()) as CollabResultMessage | RejectMessage;
  }

  async presence(message: RoomMessage): Promise<{ peers: { actor: string; state: unknown }[] }> {
    const res = await fetch(`${this.baseUrl}/presence`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (!res.ok) throw new Error(`presence failed: ${res.status}`);
    return (await res.json()) as { peers: { actor: string; state: unknown }[] };
  }

  async fnUnwatch(message: FnUnwatchMessage): Promise<void> {
    await fetch(`${this.baseUrl}/fn/unwatch`, {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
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

  stream(
    onMessage: (message: StreamMessage) => void,
    onStatus?: (status: "live" | "reconnecting") => void,
  ): () => void {
    let stopped = false;
    let controller = new AbortController();
    let attempt = 0;

    const run = async (): Promise<void> => {
      while (!stopped) {
        controller = new AbortController();
        try {
          const res = await fetch(`${this.baseUrl}/subscribe`, {
            headers: { ...this.headers, accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`subscribe failed: ${res.status}`);
          attempt = 0;
          onStatus?.("live");

          // Parse the SSE stream by hand: events are separated by a blank line,
          // payloads are `data: ` lines. ~15 lines beats a dependency.
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) !== -1) {
              const event = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of event.split("\n")) {
                if (line.startsWith("data: ")) {
                  onMessage(JSON.parse(line.slice(6)) as StreamMessage);
                }
              }
            }
          }
        } catch {
          // Connection lost or aborted — fall through to the retry loop.
        }
        if (!stopped) {
          onStatus?.("reconnecting");
          const delay = reconnectDelay(attempt);
          attempt++;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    };
    void run();

    return () => {
      stopped = true;
      controller.abort();
    };
  }
}

/**
 * One WebSocket per client. Requests are `{op,id,body}`. Pushes are the same
 * stream messages the SSE binding carries, including a function update that
 * was encoded once on the server.
 */
/** The next turn of the event loop: `setImmediate` in Node, which browsers lack. */
const nextTurn: (run: () => void) => void =
  typeof setImmediate === "function" ? (run) => setImmediate(run) : (run) => setTimeout(run, 0);

export class WebSocketTransport implements Transport {
  #socket?: WebSocket;
  #opening?: Promise<WebSocket>;
  #next = 1;
  /** Requests waiting for a reply, each with the socket it went out on. */
  #pending = new Map<number, { socket: WebSocket; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #onMessage?: (message: StreamMessage) => void;
  #onStatus?: (status: "live" | "reconnecting") => void;
  /** The app asked to be offline (`client.disconnect()`): send nothing until `stream` again. */
  #stopped = false;
  #attempt = 0;
  #retry?: ReturnType<typeof setTimeout>;
  /** Counts the sockets opened: which one is open now. */
  #connection = 0;

  constructor(private readonly url: string) {}

  connection(): number {
    return this.#connection;
  }

  async transact(message: TransactMessage): Promise<AckMessage | RejectMessage> {
    return (await this.#rpc("transact", message)) as AckMessage | RejectMessage;
  }

  async broadcast(): Promise<void> {}

  async fn(message: FnRequestMessage): Promise<FnResultMessage> {
    return (await this.#rpc("fn", message)) as FnResultMessage;
  }

  async fnUnwatch(message: FnUnwatchMessage): Promise<void> {
    // Offline, the server released every watch when the socket closed. So
    // does a socket that fails: there is nothing to unwatch on, and no reason
    // to fail the caller.
    // Only on a socket open now: a watch lives on the socket it was made on,
    // and with none open the server has let go of them all. Waiting for the
    // next socket sent it where it took away a newer watch of the same query.
    if (this.#stopped) return;
    const socket = this.#socket;
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "unwatch", body: message }));
  }

  mutate(message: MutateMessage): Promise<AckMessage | RejectMessage> {
    // Send before yielding when the socket is already open, so a caller that
    // does not wait for the ack can put the next mutation on the wire.
    return this.#rpc("mutate", message) as Promise<AckMessage | RejectMessage>;
  }

  stream(
    onMessage: (message: StreamMessage) => void,
    onStatus?: (status: "live" | "reconnecting") => void,
  ): () => void {
    this.#onMessage = onMessage;
    this.#onStatus = onStatus;
    this.#stopped = false;
    this.#attempt = 0;
    this.#subscribe();
    return () => {
      this.#stopped = true;
      if (this.#retry) clearTimeout(this.#retry);
      this.#retry = undefined;
      // Let go now, not when the close handshake finishes: a `connect()`
      // right after must open a fresh socket, not reuse one that is closing.
      const socket = this.#socket;
      this.#opening = undefined;
      if (socket) {
        this.#forget(socket);
        socket.close();
      }
    };
  }

  /** Open (or reuse) the socket and ask for the stream. The server greets with `hello`. */
  #subscribe(): void {
    this.#open().then(
      (socket) => {
        if (this.#stopped) return;
        this.#attempt = 0;
        this.#onStatus?.("live");
        socket.send(JSON.stringify({ op: "subscribe" }));
      },
      () => this.#reconnect(),
    );
  }

  /** The connection dropped without the app asking: try again, backing off. */
  #reconnect(): void {
    if (this.#stopped || this.#retry || !this.#onMessage) return;
    this.#onStatus?.("reconnecting");
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (!this.#stopped) this.#subscribe();
    }, reconnectDelay(this.#attempt++));
  }

  #rpc(op: string, body: unknown): Promise<unknown> {
    // Offline by request: fail now. A mutation goes to the client's outbox
    // and is sent when it connects again.
    if (this.#stopped) return Promise.reject(new ConnectionLost("WebSocket transport is offline"));
    const open = this.#socket;
    if (open && open.readyState === WebSocket.OPEN) return this.#sendNow(open, op, body);
    return this.#open().then((socket) => this.#sendNow(socket, op, body));
  }

  #sendNow(socket: WebSocket, op: string, body: unknown): Promise<unknown> {
    const id = this.#next++;
    const result = new Promise((resolve, reject) => {
      this.#pending.set(id, { socket, resolve, reject });
    });
    socket.send(JSON.stringify({ op, id, body }));
    return result;
  }

  /**
   * Stop using a socket: the next request opens a new one (it was kept, and
   * every request after a reconnect went into a closed socket), and what went
   * out on it fails, so a mutation falls back to the outbox instead of
   * waiting for a reply that will not come.
   */
  #forget(socket: WebSocket): void {
    if (this.#socket === socket) this.#socket = undefined;
    const lost = new ConnectionLost("WebSocket closed before the reply");
    for (const [id, entry] of this.#pending) {
      if (entry.socket !== socket) continue;
      this.#pending.delete(id);
      entry.reject(lost);
    }
  }

  #open(): Promise<WebSocket> {
    if (this.#socket && this.#socket.readyState === WebSocket.OPEN) return Promise.resolve(this.#socket);
    if (this.#opening) return this.#opening;
    const opening = new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(this.url);
      let opened = false;
      socket.addEventListener("open", () => {
        // Abandoned while it was opening (`disconnect()` let go of it).
        if (this.#opening !== opening) {
          socket.close();
          reject(new ConnectionLost("WebSocket transport is offline"));
          return;
        }
        opened = true;
        this.#connection++;
        this.#socket = socket;
        resolve(socket);
      });
      socket.addEventListener("error", () => {
        if (!opened) reject(new ConnectionLost(`WebSocket failed: ${this.url}`));
      });
      socket.addEventListener("message", (event) => {
        const data = typeof event.data === "string" ? event.data : "";
        let message: { op?: string; id?: number; message?: string; code?: string; body?: unknown; kind?: string };
        try {
          message = JSON.parse(data) as typeof message;
        } catch {
          return;
        }
        if (message.op === "reply" && message.id !== undefined) {
          this.#pending.get(message.id)?.resolve(message.body);
          this.#pending.delete(message.id);
          return;
        }
        if (message.op === "error" && message.id !== undefined) {
          const error = new Error(message.message ?? "WebSocket request failed");
          (error as Error & { code?: string }).code = message.code;
          if (message.code === "schema-mismatch") {
            this.#pending.get(message.id)?.reject(new SchemaMismatchError());
          } else {
            this.#pending.get(message.id)?.reject(error);
          }
          this.#pending.delete(message.id);
          return;
        }
        if (message.kind) {
          // The ack is a reply on this same turn. Apply the stream on the
          // next turn so a writer is not stuck behind a local re-run of the
          // list it just changed.
          const stream = message as StreamMessage;
          nextTurn(() => this.#onMessage?.(stream));
        }
      });
      socket.addEventListener("close", () => {
        if (this.#opening === opening) this.#opening = undefined;
        const current = this.#socket === socket;
        if (!opened) reject(new ConnectionLost(`WebSocket closed: ${this.url}`));
        this.#forget(socket);
        // Dropped under us, not replaced or stopped: come back.
        if (opened && current) this.#reconnect();
      });
    });
    // Whoever asked handles a failure; this keeps one nobody waits on from
    // becoming an unhandled rejection, which ends a Node process. A failed
    // attempt is let go of whatever ended it: Node's WebSocket can fire
    // `error` and never `close`, and every later attempt was handed this
    // rejected one again without opening a socket, reconnecting for good.
    opening.catch(() => {
      if (this.#opening === opening) this.#opening = undefined;
    });
    this.#opening = opening;
    return opening;
  }
}
