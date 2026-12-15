/**
 * The product's client, without a DOM: the views a screen shows and the
 * actions a person takes. Built like a production bundle (`sim/build.sh`):
 * the build stamps every query and mutation with its hash, and this module
 * only ever sends hashes.
 */

import { TripleClient } from "../../packages/sdk/src/sdk/client/index.ts";
import { WebSocketTransport } from "../../packages/sdk/src/sdk/client/transport.ts";
import { createIssue, issueDetail, myIssues, reassign, renameIssue, setStatus, teamCount, teamIssues, urgent } from "./queries.ts";
import { app } from "./schema.ts";

export type ViewKind = "board" | "count" | "mine" | "detail" | "urgent";

/** One thing on screen: a watched query, its data, and whether the server has confirmed it. */
export type View = {
  kind: ViewKind;
  args: Record<string, unknown>;
  readonly data: unknown;
  readonly status: string;
  readonly error: string | undefined;
  /** The last server version this view applied. */
  readonly cursor: number | undefined;
  /** When it last changed (ms since epoch), and how many times. */
  readonly updatedAt: number;
  readonly updates: number;
  /** The server run its result came from. */
  readonly run: number | undefined;
};

type Live = { run?: number; data?: unknown; status: string; error?: Error; cursor?: number; subscribe(listener: () => void): () => void; close(): void };
type Query = typeof teamIssues | typeof teamCount | typeof myIssues | typeof issueDetail | typeof urgent;

const QUERIES: Record<ViewKind, Query> = { board: teamIssues, count: teamCount, mine: myIssues, detail: issueDetail, urgent };

export type ClientApp = ReturnType<typeof startClient>;

export function startClient(options: { url: string; actorId: string; onUpdate?: (view: View) => void }) {
  const transport = new WebSocketTransport(`${options.url}?actorId=${encodeURIComponent(options.actorId)}`);
  const client = new TripleClient({ app, transport, actor: options.actorId });
  client.connect();
  const views = new Map<string, { view: View; live: Live; stop: () => void }>();

  function open(slot: string, kind: ViewKind, args: Record<string, unknown>): void {
    close(slot);
    const live = client.watch(QUERIES[kind] as never, args as never) as unknown as Live;
    let updatedAt = Date.now();
    let updates = 0;
    const view: View = {
      get cursor() {
        return live.cursor;
      },
      get updatedAt() {
        return updatedAt;
      },
      get updates() {
        return updates;
      },
      get run() {
        return live.run;
      },
      kind,
      args,
      get data() {
        return live.data;
      },
      get status() {
        return live.status;
      },
      get error() {
        return live.error?.message;
      },
    };
    const unsubscribe = live.subscribe(() => {
      updatedAt = Date.now();
      updates++;
      options.onUpdate?.(view);
    });
    views.set(slot, {
      view,
      live,
      stop: () => {
        unsubscribe();
        live.close();
      },
    });
  }

  function close(slot: string): void {
    views.get(slot)?.stop();
    views.delete(slot);
  }

  return {
    get online() {
      return client.syncStatus === "live";
    },
    get syncStatus() {
      return client.syncStatus;
    },
    get queued() {
      return client.outboxCount;
    },
    /** Writes made here and not yet confirmed or rejected. */
    get pending() {
      return client.pendingCount;
    },
    views: () => [...views.values()].map((entry) => entry.view),

    openBoard(team: string): void {
      open("board", "board", { team: { _id: team } });
      open("count", "count", { team: { _id: team } });
    },
    openMine(): void {
      open("mine", "mine", {});
    },
    openUrgent(): void {
      open("urgent", "urgent", {});
    },
    openDetail(id: string): void {
      open("detail", "detail", { id });
    },
    closeDetail(): void {
      close("detail");
    },
    /** The rows on the board, as shown. */
    board(): { _id: string; title: string }[] {
      const data = views.get("board")?.live.data;
      return Array.isArray(data) ? (data as { _id: string; title: string }[]) : [];
    },

    rename: (id: string, title: string) => client.mutate(renameIssue, { id, title }),
    setStatus: (id: string, status: "open" | "blocked" | "done") => client.mutate(setStatus, { id, status }),
    reassign: (id: string, owner: string) => client.mutate(reassign, { id, owner: { _id: owner } } as never),
    create: (team: string, owner: string, title: string, priority: number) =>
      client.mutate(createIssue, { team: { _id: team }, owner: { _id: owner }, title, priority } as never),

    goOffline: () => client.disconnect(),
    goOnline: () => client.connect(),

    /** For a differing count: the team's open issues this client's store holds. */
    openIssuesHeld(team: string): string[] {
      const triples = client.snapshot();
      const open = new Set(triples.filter((triple) => triple[1] === "issue/status" && triple[2] === "open").map((triple) => triple[0]));
      return triples
        .filter((triple) => triple[1] === "issue/team" && (triple[2] as { _id?: string })?._id === team && open.has(triple[0]))
        .map((triple) => triple[0])
        .sort();
    },

    /** What the server answers for a view right now, as a one-shot run. */
    ask: (view: View) => client.run(QUERIES[view.kind] as never, view.args as never) as Promise<unknown>,
  };
}
