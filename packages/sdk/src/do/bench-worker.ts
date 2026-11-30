/**
 * The WorkspaceCell socket path, with the scale schema, so a Miniflare bench
 * can hibernate, evict, and reconnect thousands of sync sockets.
 *
 *   POST /api/seed     { actors, teams, issues }
 *   POST /api/write    one title edit on team 0
 *   POST /api/writes   { n } title edits, then sqlite page bytes
 *   POST /api/compact
 *   GET  /api/stats
 *   GET  /api/subscribe?sync=…   Upgrade: websocket
 */

import type { DurableObjectState, DurableObjectNamespace } from "@cloudflare/workers-types";
import { TripleServer } from "../sdk/server/server.ts";
import { DurableStorage } from "../sdk/server/durable.ts";
import { createSocketSync, type SyncSocket } from "../sdk/server/socket-sync.ts";
import type { SyncSubscribe } from "../sdk/shared/protocol.ts";
import { Schema } from "../sdk/shared/schema.ts";

declare const WebSocketPair: {
  new (): { 0: WebSocket; 1: WebSocket };
};

const User = Schema.from({ name: Schema.string() });
const Team = Schema.from({ name: Schema.string() });
const Member = Schema.from({ user: Schema.ref(User), team: Schema.ref(Team) });
const Issue = Schema.from({
  title: Schema.string(),
  owner: Schema.ref(User),
  team: Schema.ref(Team),
  status: Schema.string(),
  updatedAt: Schema.number(),
})
  .access((r) => [r.me("owner").when("status", "draft"), r.via("team", Member, "user").whenNot("status", "draft")])
  .relevance((r) => [r.while("status", ["open", "draft"]), r.for("updatedAt", "30d")]);
const schema = Schema.build({ user: User, team: Team, member: Member, issue: Issue });

type Env = { CELL: DurableObjectNamespace };

export class BenchCell {
  readonly #state: DurableObjectState;
  readonly #server: TripleServer;
  readonly #sockets: ReturnType<typeof createSocketSync>;

  constructor(state: DurableObjectState) {
    this.#state = state;
    let sockets!: ReturnType<typeof createSocketSync>;
    this.#server = new TripleServer({
      schema,
      storage: new DurableStorage(state.storage),
      retainLog: 1_000,
      onRelevanceAlarm: (at) => {
        void state.storage.setAlarm(at);
      },
      onSyncFrames: (frames, info) => sockets.push(frames, info),
    });
    sockets = createSocketSync(this.#server, () => this.#hibernating(), 32, 100_000);
    this.#sockets = sockets;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") return this.#socket(request, url);
    if (request.method === "POST" && url.pathname.endsWith("/seed")) return this.#seed(await request.json());
    if (request.method === "POST" && url.pathname.endsWith("/write")) return this.#write();
    if (request.method === "POST" && url.pathname.endsWith("/writes")) return this.#writes(await request.json());
    if (request.method === "POST" && url.pathname.endsWith("/reset-peak")) {
      this.#sockets.resetPeak();
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname.endsWith("/compact")) {
      this.#server.storage.compact?.(this.#server.storage.version);
      return Response.json({ version: this.#server.storage.version, bytes: this.#bytes() });
    }
    if (request.method === "GET" && url.pathname.endsWith("/stats")) return Response.json(this.#stats());
    return new Response("expected /seed /write /writes /compact /stats /subscribe", { status: 404 });
  }

  alarm(): void {
    this.#server.sweepRetention(Date.now());
  }

  webSocketMessage(): void {}

  webSocketClose(): void {}

  #hibernating(): readonly SyncSocket[] {
    return this.#state.getWebSockets() as unknown as SyncSocket[];
  }

  #socket(request: Request, url: URL): Response {
    const pair = new WebSocketPair();
    this.#state.acceptWebSocket(pair[1] as never);
    const raw = url.searchParams.get("sync");
    if (!raw) return new Response("missing sync", { status: 400 });
    let sync: SyncSubscribe;
    try {
      sync = JSON.parse(raw) as SyncSubscribe;
    } catch {
      return new Response("malformed sync", { status: 400 });
    }
    const actor = url.searchParams.get("actor") ?? request.headers.get("x-actor") ?? "user_0";
    this.#sockets.accept(pair[1] as unknown as SyncSocket, actor, sync);
    return new Response(null, { status: 101, webSocket: pair[0] } as unknown as ResponseInit);
  }

  #seed(body: unknown): Response {
    const spec = body as { actors?: number; teams?: number; issues?: number; from?: number };
    const actors = spec.actors ?? 0;
    const teams = spec.teams ?? 20;
    const issues = spec.issues ?? 25;
    const from = spec.from ?? 0;
    const tx = this.#server.transaction();
    if (from === 0) {
      for (let t = 0; t < teams; t++) tx.edit(Team, `team_${t}`).name = `Team ${t}`;
      for (let t = 0; t < teams; t++) {
        for (let n = 0; n < issues; n++) {
          const id = `issue_${t}_${n}`;
          tx.edit(Issue, id).title = `t${t}-${n}`;
          tx.edit(Issue, id).owner = { id: "user_0" };
          tx.edit(Issue, id).team = { id: `team_${t}` };
          tx.edit(Issue, id).status = "open";
          tx.edit(Issue, id).updatedAt = Date.now();
        }
      }
    }
    const end = Math.min(actors, from + 500);
    for (let i = from; i < end; i++) {
      const team = i % teams;
      tx.edit(User, `user_${i}`).name = `U${i}`;
      tx.edit(Member, `member_${i}`).user = { id: `user_${i}` };
      tx.edit(Member, `member_${i}`).team = { id: `team_${team}` };
    }
    this.#server.commit(tx);
    return Response.json({ seeded: end, actors, version: this.#server.storage.version, bytes: this.#bytes() });
  }

  #write(): Response {
    const version = this.#server.storage.version;
    const id = `issue_0_${version % 25}`;
    const started = Date.now();
    const tx = this.#server.transaction();
    tx.edit(Issue, id).title = `hot-${version}`;
    this.#server.commit(tx);
    return Response.json({
      ms: Date.now() - started,
      version: this.#server.storage.version,
      groups: this.#server.syncGroups(),
      sockets: this.#state.getWebSockets().length,
      bytes: this.#bytes(),
    });
  }

  #writes(body: unknown): Response {
    const n = (body as { n?: number }).n ?? 1000;
    const started = Date.now();
    for (let i = 0; i < n; i++) {
      const tx = this.#server.transaction();
      const id = `issue_0_${i % 25}`;
      tx.edit(Issue, id).title = `bulk-${i}`;
      this.#server.commit(tx);
    }
    return Response.json({ n, ms: Date.now() - started, version: this.#server.storage.version, bytes: this.#bytes() });
  }

  #bytes(): number {
    const row = this.#state.storage.sql
      .exec("SELECT COALESCE(SUM(length(delta)), 0) AS n FROM log")
      .toArray()[0];
    return typeof row?.n === "number" ? row.n : Number(row?.n ?? 0);
  }

  #stats(): unknown {
    return {
      version: this.#server.storage.version,
      schema: this.#server.schemaHash,
      groups: this.#server.syncGroups(),
      sockets: this.#state.getWebSockets().length,
      bytes: this.#bytes(),
      ...this.#server.syncStats(),
      ...this.#sockets.queueStats(),
    };
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const cell = env.CELL.get(env.CELL.idFromName("bench"));
    return cell.fetch(request as never) as unknown as Promise<Response>;
  },
};
