/**
 * SPEC §12 as a Cloudflare Worker: a CELL is a Durable Object.
 *
 * `idFromName(workspaceId)` replaces createCellHost — routing, placement,
 * elasticity and the single-writer invariant are the PLATFORM's job now. The
 * object builds the same TripleServer as the node demo, over the DurableStorage
 * adapter; the fetch binding serves the same four routes; the demo seed runs on
 * first touch of a fresh workspace. Everything above §5 is byte-identical.
 */

import type { DurableObjectState, DurableObjectNamespace } from "@cloudflare/workers-types";
import { TripleServer } from "../sdk/server/server.ts";
import { DurableStorage } from "../sdk/server/durable.ts";
import { createFetchHandler } from "../sdk/server/fetch.ts";
import { createSocketSync, type SyncSocket } from "../sdk/server/socket-sync.ts";
import type { SyncSubscribe } from "../sdk/shared/protocol.ts";
import { schema, DEMO_USER } from "../demo/shared/schema.ts";
import { policy } from "../demo/server/policy.ts";
import { seed } from "../demo/server/seed.ts";

type Env = { CELL: DurableObjectNamespace };

declare const WebSocketPair: {
  new (): { 0: WebSocket; 1: WebSocket };
};

// The demo trusts a header for identity; production would verify a token here.
const resolveActor = (request: Request): string =>
  request.headers.get("x-actor") ?? DEMO_USER;

export class WorkspaceCell {
  readonly #state: DurableObjectState;
  readonly #server: TripleServer;
  readonly #sockets: ReturnType<typeof createSocketSync>;
  readonly #handle: (request: Request) => Promise<Response>;

  constructor(state: DurableObjectState) {
    this.#state = state;
    let sockets!: ReturnType<typeof createSocketSync>;
    this.#server = new TripleServer({
      schema,
      policy,
      storage: new DurableStorage(state.storage),
      retainLog: 10_000,
      onRelevanceAlarm: (at) => {
        void state.storage.setAlarm(at);
      },
      onSyncFrames: (frames, info) => sockets.push(frames, info),
    });
    sockets = createSocketSync(this.#server, () => this.#hibernating());
    this.#sockets = sockets;
    if (this.#server.storage.version === 0) seed(this.#server);
    this.#handle = createFetchHandler(this.#server, resolveActor);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") === "websocket") return this.#socket(request);
    return this.#handle(request);
  }

  /** Storage alarm for time-based relevance. Node uses its own timer. */
  alarm(): void {
    this.#server.sweepRetention(Date.now());
  }

  webSocketMessage(): void {
    // Sync sockets only receive. A ping needs no answer; the alarm covers time.
  }

  webSocketClose(): void {
    // The platform drops the socket. Its attachment goes with it.
  }

  #hibernating(): readonly SyncSocket[] {
    return this.#state.getWebSockets() as unknown as SyncSocket[];
  }

  #socket(request: Request): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.#state.acceptWebSocket(server as never);
    const url = new URL(request.url);
    const raw = url.searchParams.get("sync");
    if (raw) {
      let sync: SyncSubscribe;
      try {
        sync = JSON.parse(raw) as SyncSubscribe;
      } catch {
        return new Response("Malformed sync subscribe", { status: 400 });
      }
      this.#sockets.accept(server as unknown as SyncSocket, resolveActor(request), sync);
    }
    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    // /w/<workspace>/api/* → that workspace's cell. One line of routing.
    const match = /^\/w\/([\w-]+)\/api\//.exec(new URL(request.url).pathname);
    if (!match) return new Response("expected /w/<workspace>/api/*", { status: 404 });
    const cell = env.CELL.get(env.CELL.idFromName(match[1]!));
    return cell.fetch(request as never) as unknown as Promise<Response>;
  },
};
