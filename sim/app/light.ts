/**
 * A lightweight simulated person: the same watches, writes and reconnects as
 * the product's client, spoken straight over the WebSocket protocol, without
 * the SDK client's store. It asks the server for exactly what a full client
 * asks (patches, the cursor it last saw on reconnect), so the server does the
 * same work for it; it keeps only each view's cursor and the board's rows,
 * which it needs to pick what to write. Most of a large run is these, so the
 * load generators fit on one machine; the full clients alongside them are
 * the ones that measure what people see and are checked against the server.
 */

import { applyResultPatch, argsKey as argsKeyOf, wireHash } from "../../packages/sdk/src/sdk/shared/fnquery.ts";
import type { ClientApp, View, ViewKind } from "./client.ts";
import { createIssue, issueDetail, myIssues, reassign, renameIssue, setStatus, teamCount, teamIssues, urgent } from "./queries.ts";
import { app } from "./schema.ts";
// The hashes the build stamped: the registry stamps each query and mutation
// with its key. A hash computed here can differ (another tsx, another
// output), and the server knows only the build's.
import "./registry.ts";

const QUERIES: Record<ViewKind, { hash: string }> = { board: teamIssues, count: teamCount, mine: myIssues, detail: issueDetail, urgent };
const schema = app.schema.hash;

type Watch = { kind: ViewKind; args: Record<string, unknown>; key: string; cursor?: number; run?: number; registered: boolean; data?: unknown };
type Call = { resolve: (value: unknown) => void; reject: (error: Error) => void };

const RECONNECT_MS = 250;
let nonces = 0;

/** What lightweight clients were answered, across this process: a reject is not a write. */
export const lightStats = { acks: 0, rejects: 0, errors: 0, results: 0, emptyResults: 0, samples: [] as string[] };
const note = (text: string) => {
  if (lightStats.samples.length < 6) lightStats.samples.push(text.slice(0, 300));
};

/** 12 hex chars, as the SDK client mints them: the server keys a write's retries by it. */
function nonce(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function startLightClient(options: { url: string; actorId: string }): ClientApp {
  const url = `${options.url}?actorId=${encodeURIComponent(options.actorId)}`;
  const slots = new Map<string, Watch>();
  const byKey = new Map<string, Watch>();
  const calls = new Map<number, Call>();
  /** Writes not yet acknowledged, re-sent on the next socket if this one closes. */
  const writes = new Map<number, string>();
  let next = 1;
  let socket: WebSocket | undefined;
  let open = false;
  let wanted = true;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const keyOf = (kind: ViewKind, args: Record<string, unknown>) => `${QUERIES[kind].hash}\u0000${argsKeyOf(args)}`;

  function connect(): void {
    if (!wanted || socket) return;
    const current = new WebSocket(url);
    socket = current;
    current.addEventListener("open", () => {
      if (socket !== current) return;
      open = true;
      current.send(JSON.stringify({ op: "subscribe" }));
      for (const watch of slots.values()) request(watch);
      for (const text of writes.values()) current.send(text);
    });
    current.addEventListener("message", (event) => receive(typeof event.data === "string" ? event.data : ""));
    const lost = () => {
      if (socket !== current) return;
      dropped();
      if (wanted && !retry) retry = setTimeout(() => {
        retry = undefined;
        connect();
      }, RECONNECT_MS);
    };
    current.addEventListener("close", lost);
    current.addEventListener("error", lost);
  }

  /** The socket is gone: the server let go of every watch, and only writes are re-sent. */
  function dropped(): void {
    socket = undefined;
    open = false;
    for (const watch of slots.values()) watch.registered = false;
    for (const [id, call] of calls) {
      if (writes.has(id)) continue;
      call.reject(new Error("connection lost"));
      calls.delete(id);
    }
  }

  function send(op: string, body: unknown, keep = false): Promise<unknown> {
    const id = next++;
    const text = JSON.stringify({ op, id, body });
    const done = new Promise((resolve, reject) => calls.set(id, { resolve, reject }));
    if (keep) writes.set(id, text);
    if (open && socket) socket.send(text);
    else if (!keep) calls.get(id)?.reject(new Error("offline"));
    return done;
  }

  function request(watch: Watch): void {
    const since = watch.cursor;
    send("fn", {
      kind: "fn",
      schema,
      hash: wireHash(QUERIES[watch.kind].hash, schema),
      args: watch.args,
      watch: true,
      patches: true,
      ...(since !== undefined ? { since } : {}),
      ...(since !== undefined && watch.run !== undefined ? { run: watch.run } : {}),
    }).then(
      (reply) => {
        if (byKey.get(watch.key) !== watch) {
          // Closed while the request was out: let go of what it made.
          if (open && socket) socket.send(JSON.stringify({ op: "unwatch", body: unwatchBody(watch) }));
          return;
        }
        watch.registered = true;
        take(watch, reply as Update);
      },
      () => {},
    );
  }

  type Update = { hash?: string; argsKey?: string; result?: unknown; patch?: { splices: { at: number; remove: number; insert: unknown[] }[] }; cursor?: number; run?: number };

  function take(watch: Watch, update: Update): void {
    if (update.cursor !== undefined) watch.cursor = update.cursor;
    if (update.run !== undefined) watch.run = update.run;
    // Only the board's rows are kept: they are what a person picks a write from.
    if (watch.kind !== "board") return;
    if (update.result !== undefined) watch.data = update.result;
    else if (update.patch && Array.isArray(watch.data)) watch.data = applyResultPatch(watch.data, update.patch.splices);
  }

  function receive(text: string): void {
    let message: { op?: string; id?: number; body?: unknown; kind?: string; message?: string } & Update;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.op === "reply" || message.op === "error") {
      const call = calls.get(message.id!);
      calls.delete(message.id!);
      writes.delete(message.id!);
      if (message.op === "reply") {
        const body = message.body as { kind?: string; reason?: string; code?: string } | undefined;
        if (body?.kind === "ack") lightStats.acks++;
        else if (body?.kind === "reject") {
          lightStats.rejects++;
          note(`reject ${body.code}: ${body.reason}`);
          call?.reject(new Error(`rejected: ${body.code} ${body.reason}`));
          return;
        } else if (body?.kind === "fn") {
          lightStats.results++;
          if ((body as { result?: unknown }).result === undefined) {
            lightStats.emptyResults++;
            note(`fn reply without result: ${text}`);
          }
        }
        call?.resolve(message.body);
      } else {
        lightStats.errors++;
        note(`error: ${message.message}`);
        call?.reject(new Error(message.message ?? "error"));
      }
      return;
    }
    if (message.kind === "fn" && message.hash !== undefined) {
      const watch = byKey.get(`${message.hash.split("@")[0]}\u0000${message.argsKey}`);
      if (watch) take(watch, message);
    }
  }

  const unwatchBody = (watch: Watch) => ({ kind: "fnUnwatch", schema, hash: wireHash(QUERIES[watch.kind].hash, schema), args: watch.args });

  function openSlot(slot: string, kind: ViewKind, args: Record<string, unknown>): void {
    closeSlot(slot);
    const key = keyOf(kind, args);
    const watch: Watch = { kind, args, key, registered: false };
    slots.set(slot, watch);
    byKey.set(key, watch);
    if (open) request(watch);
  }

  function closeSlot(slot: string): void {
    const watch = slots.get(slot);
    if (!watch) return;
    slots.delete(slot);
    if (byKey.get(watch.key) === watch) byKey.delete(watch.key);
    if (watch.registered && open && socket) socket.send(JSON.stringify({ op: "unwatch", body: unwatchBody(watch) }));
  }

  function mutate(query: { hash: string }, args: Record<string, unknown>): Promise<unknown> {
    const mutationId = `${options.actorId}-${nonces++}`;
    return send(
      "mutate",
      {
        kind: "mutate",
        schema,
        hash: wireHash(query.hash, schema),
        args,
        seed: { now: Date.now(), nonce: nonce() },
        mutationId,
      },
      true,
    );
  }

  connect();

  const light = {
    light: true,
    get online() {
      return open;
    },
    get syncStatus() {
      return open ? "live" : "offline";
    },
    get queued() {
      return writes.size;
    },
    get pending() {
      return writes.size;
    },
    /** None: a light person is load, not one of the screens checked. */
    views: (): View[] => [],
    openBoard(team: string): void {
      openSlot("board", "board", { team: { _id: team } });
      openSlot("count", "count", { team: { _id: team } });
    },
    openMine: () => openSlot("mine", "mine", {}),
    openUrgent: () => openSlot("urgent", "urgent", {}),
    openDetail: (id: string) => openSlot("detail", "detail", { id }),
    closeDetail: () => closeSlot("detail"),
    board(): { _id: string; title: string }[] {
      const data = slots.get("board")?.data;
      return Array.isArray(data) ? (data as { _id: string; title: string }[]) : [];
    },
    rename: (id: string, title: string) => mutate(renameIssue, { id, title }),
    setStatus: (id: string, status: "open" | "blocked" | "done") => mutate(setStatus, { id, status }),
    reassign: (id: string, owner: string) => mutate(reassign, { id, owner: { _id: owner } }),
    create: (team: string, owner: string, title: string, priority: number) =>
      mutate(createIssue, { team: { _id: team }, owner: { _id: owner }, title, priority }),
    goOffline(): void {
      wanted = false;
      if (retry) clearTimeout(retry);
      retry = undefined;
      const current = socket;
      dropped();
      current?.close();
    },
    goOnline(): void {
      wanted = true;
      connect();
    },
    openIssuesHeld: (): string[] => [],
    ask: async () => undefined,
  };
  return light as unknown as ClientApp;
}
