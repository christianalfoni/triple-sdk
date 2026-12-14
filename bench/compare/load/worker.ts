/**
 * One process, one slice of subscribers (everyone on the same teams).
 * Prints one JSON line: { ready } then { latencies, writes, writeErrors, shapes }.
 */
import { readFileSync } from "node:fs";
import { TripleClient } from "../../../packages/sdk/src/sdk/client/index.ts";
import { WebSocketTransport } from "../../../packages/sdk/src/sdk/client/transport.ts";
import {
  DURATION_MS,
  SUBSCRIBERS,
  TEAMS,
  WARMUP_MS,
  WORKERS,
  WRITE_EVERY_MS,
  WRITER_TEAMS,
  app,
  issueDetail,
  openCount,
  openList,
  setIssue,
  teamOf,
  workerOf,
} from "./model.ts";
import { convexToken, triplitUserToken } from "./bench-jwt.ts";
import { triplitSchema } from "./triplit-schema.ts";
import { instantSchema } from "./instant-schema.ts";

const READY_MS = 180_000;

const worker = Number(process.env.WORKER);
const system = process.env.SYSTEM ?? "triple";
const base = process.env.BASE ?? "ws://127.0.0.1:8788/api/ws";
const goFile = process.env.GO_FILE ?? "";
const mine = Array.from({ length: SUBSCRIBERS }, (_, index) => index).filter((index) => workerOf(index) === worker);
const writerTeam = WRITER_TEAMS[worker]!;

type Watch = {
  kind: "count" | "list" | "detail";
  /** Latest payload. Count is the number as text. List and detail include titles. */
  read: () => string;
  status?: () => string;
  seen: Set<string>;
  /** Open-issue count at the moment writes start. Each write marks one more issue done. */
  baseline: number;
  matched: number;
  /**
   * Called by the system's own update callback, right after the new data is
   * stored. It records when the change arrived and schedules the check, which
   * times the change from that moment, not from when a polling timer fired.
   * The check itself (stringifying a list, scanning it for tokens) runs after
   * the messages already waiting, so it does not delay them.
   */
  notify?: () => void;
  /** When the latest change arrived, until the check has run. */
  changedAt?: number;
  checkQueued?: boolean;
};

function shapeOf(index: number): Watch["kind"] {
  const slot = Math.floor(index / TEAMS) % 3;
  return slot === 0 ? "detail" : slot === 1 ? "list" : "count";
}

function tokenOf(seq: number): string {
  return `w${worker}-${seq}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitGo(): Promise<void> {
  while (true) {
    try {
      if (readFileSync(goFile, "utf8").includes("go")) return;
    } catch {
      // not created yet
    }
    await sleep(20);
  }
}

async function main(): Promise<void> {
  const watches: Watch[] = [];
  const closes: (() => void)[] = [];
  if (system === "triple") await triple(watches, closes);
  else if (system === "convex") await convex(watches, closes);
  else if (system === "instant") await instant(watches, closes);
  else await triplit(watches, closes);
  process.stdout.write(`${JSON.stringify({ ready: true, worker, clients: mine.length })}\n`);
  await waitGo();
  const started = performance.now();
  const warmupMs = Number(process.env.WARMUP_MS ?? WARMUP_MS);
  const durationMs = Number(process.env.DURATION_MS ?? DURATION_MS);
  const writeEveryMs = Number(process.env.WRITE_EVERY_MS ?? WRITE_EVERY_MS);
  const pending: { at: number; token: string; detail: boolean }[] = [];
  const latencies: number[] = [];
  /** The same latencies split by what the subscriber watches, to show which shape owns the tail. */
  const byShape: Record<Watch["kind"], number[]> = { count: [], list: [], detail: [] };
  const shapes = { count: 0, list: 0, detail: 0 };
  let writes = 0;
  let confirmed = 0;
  let rejections = 0;
  let writeErrors = 0;
  let seq = 0;
  const confirmLatencies: number[] = [];
  const openLoop = process.env.OPEN_LOOP === "1";
  const inflight: Promise<void>[] = [];
  for (const watch of watches) {
    if (watch.kind !== "count") continue;
    const initial = Number(watch.read());
    watch.baseline = Number.isFinite(initial) ? initial : Number.NaN;
  }
  const check = (watch: Watch) => {
    const at = watch.changedAt ?? performance.now();
    watch.changedAt = undefined;
    watch.checkQueued = false;
    {
      const text = watch.read();
      if (watch.kind === "count") {
        const current = Number(text);
        if (!Number.isFinite(current) || !Number.isFinite(watch.baseline)) return;
        const visible = watch.baseline - current;
        while (watch.matched < visible && watch.matched < pending.length) {
          const item = pending[watch.matched]!;
          watch.matched++;
          if (item.at >= warmupMs) {
            byShape.count.push(at - started - item.at);
            latencies.push(at - started - item.at);
            shapes.count++;
          }
        }
        return;
      }
      for (const item of pending) {
        if (watch.seen.has(item.token)) continue;
        if (watch.kind === "detail" && !item.detail) continue;
        if (!text.includes(item.token)) continue;
        watch.seen.add(item.token);
        if (item.at >= warmupMs) {
          byShape[watch.kind].push(at - started - item.at);
          latencies.push(at - started - item.at);
          shapes[watch.kind]++;
        }
      }
    }
  };
  for (const watch of watches) {
    watch.notify = () => {
      // The latest arrival: a token from a later update is never timed from
      // an earlier one, so this can only err on the slow side.
      watch.changedAt = performance.now();
      if (watch.checkQueued) return;
      watch.checkQueued = true;
      setImmediate(() => check(watch));
    };
  }
  // A fallback for an update no callback reported; the callbacks are the measurement.
  const timer = setInterval(() => {
    for (const watch of watches) check(watch);
  }, 100);
  const writeUntil = started + warmupMs + durationMs;
  while (performance.now() < writeUntil) {
    const slot = started + seq * writeEveryMs;
    const wait = slot - performance.now();
    if (wait > 0) await sleep(wait);
    const detail = seq % 5 === 0;
    const key = detail ? `issue_${writerTeam}_0` : `issue_${writerTeam}_${1 + (seq % 19)}`;
    const token = tokenOf(seq);
    const at = performance.now() - started;
    const counterBase = Number(process.env.COUNTER_BASE ?? 20);
    const counterKey = `issue_${writerTeam}_${counterBase + seq}`;
    writes++;
    pending.push({ at, token, detail });
    const job = Promise.resolve()
      .then(() => write(key, token, counterKey, "done"))
      .then(
        () => {
          confirmed++;
          if (at >= warmupMs) confirmLatencies.push(performance.now() - started - at);
        },
        () => {
          rejections++;
        },
      );
    if (openLoop) inflight.push(job);
    else await job;
    seq++;
  }
  // Confirms that are still queued after the schedule count as not yet sustained.
  // Waiting forever lets the parent kill the process before it can report that.
  if (openLoop) await Promise.race([Promise.allSettled(inflight), sleep(12_000)]);
  await sleep(5_000);
  clearInterval(timer);
  confirmLatencies.sort((a, b) => a - b);
  const confirmAt = (q: number) =>
    confirmLatencies.length === 0
      ? undefined
      : Math.round(confirmLatencies[Math.min(confirmLatencies.length - 1, Math.floor((q / 100) * confirmLatencies.length))]! * 100) / 100;
  process.stdout.write(
    `${JSON.stringify({ latencies, byShape, writes, confirmed, rejections, writeErrors, shapes, worker, confirmP50: confirmAt(50), confirmP99: confirmAt(99) })}\n`,
  );
  for (const close of closes) close();
  process.exit(0);
}

let write: (key: string, token: string, counterKey: string, counterStatus: string) => Promise<void> = async () => {
  throw new Error("no writer");
};

async function triple(watches: Watch[], closes: (() => void)[]): Promise<void> {
  const clients: TripleClient[] = [];
  for (const index of mine) {
    const team = teamOf(index);
    const actorId = `$actor_${index}`;
    const transport = new WebSocketTransport(`${base}?actorId=${encodeURIComponent(actorId)}`);
    const client = new TripleClient({ app, transport });
    client.connect();
    const kind = shapeOf(index);
    if (kind === "count") {
      const live = client.watch(openCount, { team: { _id: `team_${team}` } });
      let ready = false;
      void live.ready.then(() => {
        ready = true;
      });
      watches.push({
        kind,
        seen: new Set(),
        baseline: Number.NaN,
        matched: 0,
        status: () => `${live.status}${live.error ? ` ${live.error.message}` : ""}`,
        read: () => (ready ? String(live.data ?? "") : ""),
      });
      const entry = watches[watches.length - 1]!;
      live.subscribe(() => entry.notify?.());
    } else if (kind === "list") {
      const live = client.watch(openList, { team: { _id: `team_${team}` } });
      let ready = false;
      void live.ready.then(() => {
        ready = true;
      });
      let snap = "";
      let prev: unknown;
      watches.push({
        kind,
        seen: new Set(),
        baseline: Number.NaN,
        matched: 0,
        status: () => `${live.status}${live.error ? ` ${live.error.message}` : ""}`,
        read: () => {
          if (!ready) return "";
          if (live.data !== prev) {
            prev = live.data;
            snap = JSON.stringify(live.data ?? []);
          }
          return snap;
        },
      });
      const entry = watches[watches.length - 1]!;
      live.subscribe(() => entry.notify?.());
    } else {
      const live = client.watch(issueDetail, { id: `issue_${team}_0` });
      let ready = false;
      void live.ready.then(() => {
        ready = true;
      });
      let snap = "";
      let prev: unknown;
      watches.push({
        kind,
        seen: new Set(),
        baseline: Number.NaN,
        matched: 0,
        status: () => `${live.status}${live.error ? ` ${live.error.message}` : ""}`,
        read: () => {
          if (!ready) return "";
          if (live.data !== prev) {
            prev = live.data;
            snap = JSON.stringify(live.data ?? null);
          }
          return snap;
        },
      });
      const entry = watches[watches.length - 1]!;
      live.subscribe(() => entry.notify?.());
    }
    clients.push(client);
    if (team === writerTeam && index === writerTeam) {
      write = async (key, token, counterKey, counterStatus) => {
        await client.mutate(setIssue, { key, title: token, counterKey, counterStatus });
      };
    }
  }
  closes.push(() => {
    for (const client of clients) client.disconnect();
  });
  const deadline = Date.now() + READY_MS;
  while (Date.now() < deadline) {
    const failed = watches.find((watch) => (watch.status?.() ?? "").startsWith("error"));
    if (failed) throw new Error(`worker ${worker} ${failed.kind} ${failed.status?.()}`);
    const ready = watches.every((watch) => watch.read() !== "" && watch.read() !== "undefined");
    if (ready) return;
    await sleep(50);
  }
  const stuck = watches
    .map((watch, index) => ({ index, text: watch.read(), status: watch.status?.() ?? "" }))
    .filter((watch) => watch.text === "" || watch.text === "undefined")
    .slice(0, 4);
  throw new Error(`worker ${worker} triple watches not ready ${JSON.stringify(stuck)}`);
}

async function convex(watches: Watch[], closes: (() => void)[]): Promise<void> {
  const { ConvexClient } = await import("convex/browser");
  const { api: anyApi } = await import("../convex-api.ts");
  const url = base;
  const clients: InstanceType<typeof ConvexClient>[] = [];
  let writerClient: InstanceType<typeof ConvexClient> | undefined;
  const authErrors: string[] = [];
  for (const index of mine) {
    const team = `team_${teamOf(index)}`;
    const client = new ConvexClient(url);
    if (index === writerTeam) writerClient = client;
    client.setAuth(
      async () => convexToken(`user_${index}`),
      (ok) => {
        if (!ok) authErrors.push(`user_${index} rejected`);
      },
    );
    const kind = shapeOf(index);
    let text = "";
    const onError = (error: Error) => {
      authErrors.push(`user_${index} ${error.message}`);
    };
    if (kind === "count") {
      client.onUpdate(anyApi.issues.openCount, { team }, (count: number) => {
        text = String(count);
        entry.notify?.();
      }, onError);
    } else if (kind === "list") {
      client.onUpdate(anyApi.issues.openList, { team }, (rows: unknown) => {
        text = JSON.stringify(rows);
        entry.notify?.();
      }, onError);
    } else {
      client.onUpdate(anyApi.issues.detail, { key: `issue_${teamOf(index)}_0`, team }, (row: unknown) => {
        text = JSON.stringify(row);
        entry.notify?.();
      }, onError);
    }
    const entry: Watch = { kind, seen: new Set(), baseline: Number.NaN, matched: 0, read: () => text };
    watches.push(entry);
    clients.push(client);
  }
  write = async (key, token, counterKey, counterStatus) => {
    if (!writerClient) throw new Error("no convex writer");
    await writerClient.mutation(anyApi.issues.setStatus, { key, title: token, counterKey, counterStatus });
  };
  closes.push(() => {
    for (const client of clients) void client.close();
  });
  const deadline = Date.now() + READY_MS;
  while (Date.now() < deadline) {
    if (authErrors.length > 0) throw new Error(`worker ${worker} convex auth ${authErrors[0]}`);
    if (watches.every((watch) => populated(watch.kind, watch.read()))) return;
    await sleep(50);
  }
  const stuck = watches
    .filter((watch) => !populated(watch.kind, watch.read()))
    .map((watch) => `${watch.kind}:${watch.read().slice(0, 24)}`);
  throw new Error(`worker ${worker} convex watches not ready (${stuck.length} of ${watches.length}: ${stuck.join(", ")})`);
}

function populated(kind: Watch["kind"], text: string): boolean {
  if (text === "" || text === "undefined" || text === "null" || text === "[]") return false;
  // Open issues fall as the steady runs mark rows done. A positive count is a
  // loaded watch. Zero means the permission filter hid the team.
  if (kind === "count") return Number(text) >= 1;
  return text.length > 2;
}

async function triplit(watches: Watch[], closes: (() => void)[]): Promise<void> {
  const { TriplitClient } = await import("@triplit/client");
  // Kept to disconnect them at the end, and to report a stuck connection.
  const clients: { disconnect(): void; connectionStatus: string }[] = [];
  const syncErrors: string[] = [];
  for (const index of mine) {
    const team = `team_${teamOf(index)}`;
    const client = new TriplitClient({
      serverUrl: base,
      token: triplitUserToken(`user_${index}`, team),
      schema: triplitSchema,
      storage: "memory",
      clientId: `user_${index}`,
      logLevel: "error",
    });
    const kind = shapeOf(index);
    let text = "";
    if (kind === "detail") {
      const query = client.query("issues").Id(`issue_${teamOf(index)}_0`);
      client.subscribe(
        query,
        (row: unknown) => {
          text = JSON.stringify(row ?? null);
          entry.notify?.();
        },
        (error: Error) => {
          syncErrors.push(`user_${index} ${error.message}`);
        },
      );
    } else {
      const query = client.query("issues").Where("team", "=", team);
      client.subscribe(query, (rows: unknown) => {
        const list = rows instanceof Map ? [...rows.values()] : Array.isArray(rows) ? rows : [];
        if (kind === "count") {
          text = String(list.filter((row) => (row as { status?: string }).status !== "done").length);
        } else {
          text = list
          .map((row) => {
            const issue = row as { id?: string; title?: string; status?: string };
            return `${issue.id ?? ""}|${issue.title ?? ""}|${issue.status ?? ""}`;
          })
          .join("\n");
        }
        entry.notify?.();
      }, (error: Error) => {
        syncErrors.push(`user_${index} ${error.message}`);
      });
    }
    const entry: Watch = { kind, seen: new Set(), baseline: Number.NaN, matched: 0, read: () => text };
    watches.push(entry);
    clients.push(client);
  }
  const writer = new TriplitClient({
    serverUrl: base,
    token: triplitUserToken(`user_${writerTeam}`, `team_${writerTeam}`),
    schema: triplitSchema,
    storage: "memory",
    clientId: `writer_${worker}`,
    logLevel: "error",
  });
  write = async (key, token, counterKey, counterStatus) => {
    await writer.transact(async (tx) => {
      await tx.update("issues", key, { status: "open", title: token });
      await tx.update("issues", counterKey, { status: counterStatus });
    });
  };
  closes.push(() => {
    for (const client of clients) client.disconnect();
    writer.disconnect();
  });
  const deadline = Date.now() + READY_MS;
  while (Date.now() < deadline) {
    if (watches.every((watch) => populated(watch.kind, watch.read()))) return;
    await sleep(50);
  }
  const stuck = watches
    .filter((watch) => !populated(watch.kind, watch.read()))
    .map((watch) => `${watch.kind}:${watch.read().slice(0, 24)}`);
  throw new Error(
    `worker ${worker} triplit watches not ready (${stuck.length} of ${watches.length}: ${stuck.join(", ")}, ${clients[0]?.connectionStatus ?? "no connection"}${syncErrors[0] ? `, ${syncErrors[0]}` : ""})`,
  );
}

/**
 * An in-memory store per client. Instant persists to IndexedDB by default,
 * and keys both the store and the client by app id, so 50 users in one
 * process would share one sign-in; each user gets its own store and its own
 * client (`__extraDedupeKey`), the way each user here has their own browser.
 */
function memoryStore() {
  return class {
    #items = new Map<string, unknown>();
    constructor(_appId: string, _storeName: string) {}
    async getItem(key: string) {
      return this.#items.get(key);
    }
    async removeItem(key: string) {
      this.#items.delete(key);
    }
    async multiSet(pairs: [string, unknown][]) {
      for (const [key, value] of pairs) this.#items.set(key, value);
    }
    async getAllKeys() {
      return [...this.#items.keys()];
    }
  };
}

/**
 * Instant's client sets itself up only where it finds `window`. Each simulated
 * user is a browser tab, so the worker defines it. Storage, the network
 * listener and EventSource are `init`'s own arguments (as Instant's React
 * Native package passes them): memory, always online, and the `eventsource`
 * package, because a browser falls back to Server-Sent Events when a WebSocket
 * handshake fails and Node has no EventSource of its own. No `BroadcastChannel`: separate users are
 * separate browsers, and one shared channel would have every client re-read
 * its sign-in each time another one signs in.
 */
function browserForInstant(): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  scope.window = globalThis;
  delete scope.BroadcastChannel;
}

const alwaysOnline = {
  getIsOnline: async () => true,
  listen: () => () => {},
};

async function instant(watches: Watch[], closes: (() => void)[]): Promise<void> {
  browserForInstant();
  const { EventSource } = await import("eventsource");
  const { init, lookup } = await import("@instantdb/core");
  const setup = JSON.parse(readFileSync(process.env.INSTANT_SETUP ?? "", "utf8")) as { appId: string; tokens: string[] };
  const websocketURI = `${base.replace(/^http/, "ws")}/runtime/session`;
  const errors: string[] = [];
  let reloads = 0;
  const open = async (key: string, token: string) => {
    // A client left "connecting" with no socket and no reconnect scheduled
    // (seen when 50 clients connect at once in one process) is replaced, as a
    // user would reload the page after 30 s. Reloads are counted.
    for (let attempt = 0; attempt < 5; attempt++) {
      const db = await connectOnce(`${key}:${attempt}`, token);
      if (db) return db;
      reloads++;
    }
    throw new Error(`instant client ${key} did not authenticate after 5 attempts`);
  };
  const connectOnce = async (key: string, token: string) => {
    const db = init(
      { appId: setup.appId, apiURI: base, websocketURI, schema: instantSchema, __extraDedupeKey: key } as Parameters<typeof init<typeof instantSchema>>[0],
      memoryStore() as never,
      alwaysOnline as never,
      undefined,
      EventSource as never,
    );
    await db.auth.signInWithToken(token);
    // Signing in replaces the anonymous socket; subscribe once the user's own
    // is authenticated, as a page does for a user who is already signed in.
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 30_000);
      const stop = db.subscribeConnectionStatus((status) => {
        if (status !== "authenticated") return;
        void db.getAuth().then((user) => {
          if (!user) return;
          clearTimeout(timer);
          stop();
          resolve(true);
        });
      });
    });
    if (ok) return db;
    db.shutdown();
    return undefined;
  };
  const clients: { shutdown(): void }[] = [];
  for (const index of mine) {
    const team = `team_${teamOf(index)}`;
    const db = await open(`user_${index}`, setup.tokens[index]!);
    const kind = shapeOf(index);
    let text = "";
    const entry: Watch = { kind, seen: new Set(), baseline: Number.NaN, matched: 0, read: () => text };
    const where = kind === "detail" ? { key: `issue_${teamOf(index)}_0` } : { "team.key": team };
    // One query shape for the three watches: by key for the detail, by the team's key for count and list.
    db.subscribeQuery({ issues: { $: { where: where as { key: string } } } }, (response) => {
      if (response.error) {
        errors.push(`user_${index} ${response.error.message}`);
        return;
      }
      const rows = (response.data?.issues ?? []) as { key: string; title: string; status: string }[];
      if (kind === "count") text = String(rows.filter((row) => row.status !== "done").length);
      else if (kind === "detail") text = rows[0] ? JSON.stringify(rows[0]) : "";
      else text = rows.map((row) => `${row.key}|${row.title}|${row.status}`).join("\n");
      entry.notify?.();
    });
    watches.push(entry);
    clients.push(db);
  }
  const writer = await open(`writer_${worker}`, setup.tokens[writerTeam]!);
  write = async (key, token, counterKey, counterStatus) => {
    await writer.transact([
      writer.tx.issues[lookup("key", key)]!.update({ status: "open", title: token }),
      writer.tx.issues[lookup("key", counterKey)]!.update({ status: counterStatus }),
    ]);
  };
  closes.push(() => {
    for (const client of clients) client.shutdown();
    writer.shutdown();
  });
  const deadline = Date.now() + READY_MS;
  while (Date.now() < deadline) {
    if (watches.every((watch) => populated(watch.kind, watch.read()))) {
      if (reloads > 0) process.stderr.write(`instant worker ${worker}: ${reloads} client reloads\n`);
      return;
    }
    await sleep(50);
  }
  const stuck = watches.filter((watch) => !populated(watch.kind, watch.read())).map((watch) => `${watch.kind}:${watch.read().slice(0, 24)}`);
  throw new Error(`worker ${worker} instant watches not ready (${stuck.length} of ${watches.length}: ${stuck.join(", ")}, ${reloads} reloads${errors[0] ? `, ${errors[0]}` : ""})`);
}

void TEAMS;
void WORKERS;
main().catch((error: unknown) => {
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), worker })}\n`);
  process.exit(1);
});
