/**
 * WebSocket binding for TripleServer.
 *
 * Same messages as http.ts. A shared function update is already one JSON
 * string; this writes that string inside one WebSocket frame buffer and
 * reuses the buffer for every socket on the execution.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FnRequestMessage, FnUnwatchMessage, MutateMessage, StreamMessage, TransactMessage } from "../shared/protocol.ts";
import { FnQueryError } from "../shared/fnquery.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import type { Id } from "../shared/types.ts";
import type { TripleServer } from "./server.ts";
import { resetWriteTrace, tracePhase, tracing, writeTraceSummary } from "./writetrace.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

type SocketSend = (
  message: StreamMessage,
  encoded?: string,
  whole?: () => { message: StreamMessage; encoded: string },
) => void;

/**
 * How far a connection may fall behind. Past `holdBytes` queued, live-query
 * updates for it are held, and only the newest per query is kept (as a whole
 * result, so no patch chain breaks); they go out when the socket drains. Past
 * `closeBytes` the connection is closed: its client reconnects with backoff
 * and its watches resume from their cursors, instead of the server buffering
 * for it without end.
 */
export type SocketLimits = { holdBytes: number; closeBytes: number };
const defaultLimits: SocketLimits = { holdBytes: 256 * 1024, closeBytes: 8 * 1024 * 1024 };

/** Counts of what the limits did, for tests and the bench. */
export type SocketStats = { held: number; replaced: number; closed: number };

export type TripleSocket = {
  actorId: Id;
  send: SocketSend;
  close: () => void;
};

function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

/** A server-to-client control frame (close, pong): unmasked, at most 125 bytes. */
function controlFrame(first: number, payload: Buffer): Buffer {
  const body = payload.subarray(0, 125);
  return Buffer.concat([Buffer.from([first, body.length]), body]);
}

/** One server-to-client text frame. The buffer is safe to write to many sockets. */
export function encodeServerText(text: string): Buffer {
  const payload = Buffer.from(text);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Listen on `port`. Each connection is `GET /api/ws?actorId=...` upgraded to a
 * WebSocket. The actor query is the bench's stand-in for the header the HTTP
 * binding uses: the transport authenticated the socket. After that check,
 * `server.actor.upsert(actorId, fields)` writes the actor row from the verified
 * token. A client transact or mutate that touches `$actor` is rejected.
 *
 * Client text frames:
 *   {"op":"subscribe"}
 *   {"op":"fn","id":number,"body":FnRequestMessage}
 *   {"op":"unwatch","body":FnUnwatchMessage}
 *   {"op":"transact","id":number,"body":TransactMessage}
 * Server text frames are StreamMessages, plus {"op":"reply","id","body"} and
 * {"op":"error","id","message","code"?}.
 */
export function listenTripleSockets(
  server: TripleServer,
  port: number,
  options?: { limits?: Partial<SocketLimits> },
): Promise<{ close: () => Promise<void>; stats: SocketStats }> {
  const limits: SocketLimits = { ...defaultLimits, ...options?.limits };
  const stats: SocketStats = { held: 0, replaced: 0, closed: 0 };
  /** Updates waiting for a slow socket to drain, newest per query. */
  const backlog = new WeakMap<Duplex, Map<string, { message: StreamMessage; encoded?: string }>>();
  /** Sockets corked this turn, uncorked on the next tick. */
  const corked = new WeakSet<Duplex>();
  const sockets = new Set<Duplex>();
  let sharedJson: string | undefined;
  let sharedFrame: Buffer | undefined;

  const http = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (req.url === "/stat" || req.url === "/stat?take=1") {
      const usage = process.memoryUsage();
      const cpu = process.cpuUsage();
      const trace = writeTraceSummary();
      if (req.url === "/stat?take=1") resetWriteTrace();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          heapMb: usage.heapUsed / 1024 / 1024,
          rssMb: usage.rss / 1024 / 1024,
          cpuMs: (cpu.user + cpu.system) / 1000,
          trace,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const actorId = url.searchParams.get("actorId");
    const key = req.headers["sec-websocket-key"];
    if (!actorId || typeof key !== "string") {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    sockets.add(socket);
    let unsubscribe: (() => void) | undefined;
    // One send per connection: it is how the server tells this connection's
    // watches from the actor's other connections.
    const send: SocketSend = (message, encoded, whole) => write(socket, message, encoded, whole);
    const parser = createParser(
      (text) => {
        void onClient(server, actorId, text, send, (stop) => {
          unsubscribe = stop;
        });
      },
      (opcode, payload) => {
        if (socket.destroyed) return;
        if (opcode === 0x9) {
          socket.write(controlFrame(0x8a, payload));
          return;
        }
        // Echo the status code and end: `close` then releases the watches.
        socket.end(controlFrame(0x88, payload.subarray(0, 2)));
      },
    );
    if (head.length > 0) parser(head);
    socket.on("data", (chunk: Buffer) => {
      // The synchronous part of every message in this chunk: parsing, and
      // subscribe or watch up to their first wait.
      const began = performance.now();
      const cpu = tracing() ? process.cpuUsage() : undefined;
      parser(chunk);
      const used = cpu ? process.cpuUsage(cpu) : undefined;
      tracePhase("socket", performance.now() - began, used ? (used.user + used.system) / 1000 : undefined);
    });
    // A client that goes away closes its side of the TCP connection, and the
    // socket allows half-open connections, so without this the server kept
    // the connection, and every query it watched, until its next write to it
    // failed.
    socket.on("end", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      unsubscribe?.();
    });
    socket.on("error", () => {
      sockets.delete(socket);
      unsubscribe?.();
    });
  });

  function write(
    socket: Duplex,
    message: StreamMessage,
    encoded?: string,
    whole?: () => { message: StreamMessage; encoded: string },
  ): void {
    if (socket.destroyed) return;
    if (socket.writableLength > limits.closeBytes) {
      stats.closed++;
      socket.destroy();
      return;
    }
    if (message.kind === "fn") {
      const held = backlog.get(socket);
      if (held || socket.writableLength > limits.holdBytes) {
        hold(socket, message, encoded, whole);
        return;
      }
    }
    put(socket, message, encoded);
  }

  function hold(
    socket: Duplex,
    message: StreamMessage,
    encoded?: string,
    whole?: () => { message: StreamMessage; encoded: string },
  ): void {
    let held = backlog.get(socket);
    if (!held) {
      backlog.set(socket, (held = new Map()));
      const flush = () => {
        const waiting = backlog.get(socket);
        backlog.delete(socket);
        if (!waiting) return;
        for (const item of waiting.values()) write(socket, item.message, item.encoded);
      };
      // A socket over its buffer has a drain coming; one that is not (it was
      // already holding) flushes on the next turn.
      if (socket.writableNeedDrain) socket.once("drain", flush);
      else setImmediate(flush);
    }
    const update = message as { hash: string; argsKey: string };
    const key = `${update.hash}\u0000${update.argsKey}`;
    if (held.has(key)) stats.replaced++;
    else stats.held++;
    // Held updates may replace each other, so a patch would lose its base:
    // keep the whole result.
    held.set(key, whole ? whole() : { message, encoded });
  }

  function put(socket: Duplex, message: StreamMessage, encoded?: string): void {
    // One system call per socket per turn: a write's updates for one client
    // leave together. At 1500 simulated users, a call per message was 9% of
    // the server's time.
    if (!corked.has(socket)) {
      corked.add(socket);
      socket.cork();
      process.nextTick(() => {
        corked.delete(socket);
        socket.uncork();
      });
    }
    if (encoded) {
      if (sharedJson !== encoded) {
        sharedJson = encoded;
        sharedFrame = encodeServerText(encoded);
      }
      socket.write(sharedFrame!);
      return;
    }
    socket.write(encodeServerText(JSON.stringify(message)));
  }

  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "0.0.0.0", () => {
      resolve({
        stats,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            http.close(() => done());
          }),
      });
    });
  });
}

async function onClient(
  server: TripleServer,
  actorId: Id,
  text: string,
  send: SocketSend,
  setStop: (stop: () => void) => void,
): Promise<void> {
  let message: { op?: string; id?: number; body?: unknown };
  try {
    message = JSON.parse(text) as typeof message;
  } catch {
    return;
  }
  try {
    if (message.op === "subscribe") {
      const stop = server.subscribe(actorId, send);
      setStop(stop);
      return;
    }
    if (message.op === "fn") {
      const body = message.body as FnRequestMessage;
      const result = body.watch ? await server.functions.watch(body, actorId, send) : await server.functions.run(body, actorId);
      send({ op: "reply", id: message.id, body: result } as unknown as StreamMessage);
      return;
    }
    if (message.op === "unwatch") {
      server.functions.unwatch(message.body as FnUnwatchMessage, actorId, send);
      return;
    }
    if (message.op === "transact") {
      const result = await server.transactJoined(message.body as TransactMessage, actorId);
      send({ op: "reply", id: message.id, body: result } as unknown as StreamMessage);
      return;
    }
    if (message.op === "mutate") {
      const result = await server.mutations.run(message.body as MutateMessage, actorId);
      send({ op: "reply", id: message.id, body: result } as unknown as StreamMessage);
    }
  } catch (cause) {
    const code = cause instanceof SchemaMismatchError ? "schema-mismatch" : cause instanceof FnQueryError ? cause.code : undefined;
    send({
      op: "error",
      id: message.id,
      message: cause instanceof Error ? cause.message : String(cause),
      ...(code ? { code } : {}),
    } as unknown as StreamMessage);
  }
}

function createParser(onText: (text: string) => void, onControl: (opcode: number, payload: Buffer) => void): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0);
  let fragments = "";
  return (chunk) => {
    buffer = Buffer.from(buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]));
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0]! & 0x0f;
      const fin = (buffer[0]! & 0x80) !== 0;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (buffer[1]! & 0x80) !== 0;
      const maskLength = masked ? 4 : 0;
      if (buffer.length < offset + maskLength + length) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += maskLength;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      buffer = Buffer.from(buffer.subarray(offset + length));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
      // Close, and ping: answered, as the protocol requires. A close went
      // unanswered, so the client waited out its own timeout while the server
      // kept the connection, and every watch on it, live.
      if (opcode === 0x8) {
        onControl(opcode, payload);
        return;
      }
      if (opcode === 0x9) {
        onControl(opcode, payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        fragments += payload.toString("utf8");
        if (fin) {
          const text = fragments;
          fragments = "";
          onText(text);
        }
      }
    }
  };
}

