/**
 * SPEC §7 — the fetch-native transport binding: the same routes http.ts
 * serves with node:http, spoken in Request/Response — which is what a
 * Cloudflare Worker (or any WinterCG runtime) hands us. `TripleServer` stays
 * transport-agnostic; this file, like http.ts, only translates.
 *
 * The stream stays SSE (a streamed Response): it keeps the CLIENT identical
 * across node and workers — HttpTransport already speaks it.
 */

import type { TripleServer } from "./server.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import type {
  BroadcastMessage,
  CollabMessage,
  FnRequestMessage,
  FnUnwatchMessage,
  MutateMessage,
  RoomMessage,
  TransactMessage,
} from "../shared/protocol.ts";
import { FnQueryError } from "../shared/fnquery.ts";
import type { Id } from "../shared/types.ts";

export type ResolveFetchActor = (request: Request) => Id | null;

export function createFetchHandler(server: TripleServer, resolveActor: ResolveFetchActor) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = url.pathname.slice(url.pathname.lastIndexOf("/api/") + 4);
    const actorId = resolveActor(request);
    if (actorId === null) return json(401, { error: "Who are you?" });

    try {
      if (request.method === "POST" && route === "/fn/unwatch") {
        server.functions.unwatch((await request.json()) as FnUnwatchMessage, actorId);
        return json(200, { ok: true });
      }
      if (request.method === "POST" && route === "/fn") {
        const message = (await request.json()) as FnRequestMessage;
        return json(
          200,
          message.watch
            ? await server.functions.watch(message, actorId)
            : await server.functions.run(message, actorId),
        );
      }
      if (request.method === "POST" && route === "/collab") {
        return json(200, server.collab((await request.json()) as CollabMessage, actorId));
      }
      if (request.method === "POST" && route === "/presence") {
        const message = (await request.json()) as RoomMessage;
        return json(200, { peers: server.presence(actorId, message) });
      }
      if (request.method === "POST" && route === "/mutate") {
        return json(200, await server.mutations.run((await request.json()) as MutateMessage, actorId));
      }
      if (request.method === "POST" && route === "/transact") {
        return json(200, server.transact((await request.json()) as TransactMessage, actorId));
      }
      if (request.method === "POST" && route === "/broadcast") {
        const body = await request.text();
        if (body.length > 16_384) return json(413, { error: "Ephemeral payloads are capped at 16KB" });
        server.broadcast(actorId, (JSON.parse(body) as BroadcastMessage).payload,
          (JSON.parse(body) as BroadcastMessage).about);
        return json(200, { ok: true });
      }
      if (request.method === "GET" && route === "/subscribe") {
        return subscribe(server, actorId);
      }
    } catch (cause) {
      if (cause instanceof SchemaMismatchError) {
        return json(409, { error: cause.message });
      }
      if (cause instanceof FnQueryError) {
        return json(400, { error: cause.message, code: cause.code });
      }
      throw cause;
    }
    return json(404, { error: `No such route: ${route}` });
  };
}

/** SSE over a streamed Response. The DO stays pinned while the stream is open. */
function subscribe(server: TripleServer, actorId: Id): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (message: unknown): void => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
        } catch {
          unsubscribe?.();
          clearInterval(ping);
        }
      };
      unsubscribe = server.subscribe(actorId, send);
      ping = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          unsubscribe?.();
          clearInterval(ping);
        }
      }, 15_000);
    },
    cancel() {
      unsubscribe?.();
      clearInterval(ping);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
