/**
 * Durable Object reconnect bench. Bundles the bench cell, runs it under
 * Miniflare (workerd), and measures cold start, reconnect storms, and
 * SQLite growth.
 *
 *   pnpm --filter triple-sdk sync:dobench
 *
 * `ACTORS=1000` runs one size. Unset, it runs 1k, 5k and 10k.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { reconnectDelay } from "../sdk/client/transport.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const packageRoot = join(here, "../..");
const repoRoot = join(packageRoot, "../..");
const esbuild = join(repoRoot, "node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/bin/esbuild");
const miniflare = join(
  repoRoot,
  "node_modules/.pnpm/miniflare@5.20260828.0-alpha/node_modules/miniflare/dist/src/index.js",
);

const teams = 20;
const issues = 25;
const sizes = process.env.ACTORS ? [Number(process.env.ACTORS)] : [1000, 5000, 10000];

type Stats = {
  version: number;
  schema: string;
  groups: number;
  sockets: number;
  bytes: number;
  replays: number;
  folds: number;
  gapHits: number;
  resetsChosen: number;
  peak: number;
};

const bundle = join(mkdtempSync(join(tmpdir(), "do-sync-")), "bench-worker.js");
execFileSync(esbuild, [
  join(packageRoot, "src/do/bench-worker.ts"),
  "--bundle",
  "--format=esm",
  `--outfile=${bundle}`,
  "--platform=browser",
], { stdio: "inherit" });

const { Miniflare } = await import(pathToFileURL(miniflare).href);

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "bench",
        type: "worker",
        compatibilityDate: "2026-08-01",
        manifest: {
          mainModule: "bench-worker.js",
          modules: {
            "bench-worker.js": { type: "esm", contents: readFileSync(bundle, "utf8") },
          },
        },
        exports: {
          BenchCell: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          CELL: { type: "durable-object", worker: "bench", exportName: "BenchCell" },
        },
      },
    },
  ],
});

const origin = await mf.ready;
const base = origin.toString().replace(/\/$/, "");

async function post(path: string, body?: unknown): Promise<unknown> {
  const response = await mf.dispatchFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? "{}" : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`);
  return response.json();
}

async function stats(): Promise<Stats> {
  const response = await mf.dispatchFetch(`${base}/stats`);
  if (!response.ok) throw new Error(`stats ${response.status} ${await response.text()}`);
  return response.json() as Promise<Stats>;
}

function rssMb(): number {
  try {
    const out = execFileSync("ps", ["-eo", "rss=,comm="], { encoding: "utf8" });
    let kb = 0;
    for (const line of out.split("\n")) {
      if (!/workerd|miniflare/.test(line)) continue;
      kb += Number(line.trim().split(/\s+/)[0] ?? 0);
    }
    return Math.round(kb / 1024);
  } catch {
    return -1;
  }
}

function subscribeUrl(schema: string, actor: number, cursor: number | null): string {
  const team = actor % teams;
  const sync = {
    schema,
    queries: [
      {
        name: "board",
        entity: "issue",
        where: [
          { field: "status", value: "open" },
          { field: "team", value: { id: `team_${team}` } },
        ],
        include: [],
        cursor,
      },
    ],
  };
  const http = new URL(`${base}/subscribe`);
  http.protocol = http.protocol === "https:" ? "wss:" : "ws:";
  http.searchParams.set("actor", `user_${actor}`);
  http.searchParams.set("sync", JSON.stringify(sync));
  return http.toString();
}

type LiveSocket = WebSocket & { frames: string[] };

async function connect(schema: string, n: number, cursor: number | null): Promise<LiveSocket[]> {
  const sockets: LiveSocket[] = [];
  const ready: Promise<void>[] = [];
  for (let i = 0; i < n; i++) {
    const ws = new WebSocket(subscribeUrl(schema, i, cursor)) as LiveSocket;
    ws.frames = [];
    ws.addEventListener("message", (event) => {
      void frameText(event.data).then((text) => ws.frames.push(text));
    });
    sockets.push(ws);
    ready.push(new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`socket ${i} did not open`)), 30_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`socket ${i} failed`));
      });
    }));
    if (i % 200 === 199) await Promise.all(ready.slice(i - 199, i + 1));
  }
  await Promise.all(ready);
  return sockets;
}

async function frameText(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  return String(data);
}

function waitFor(sockets: LiveSocket[], marker: string, count: number): Promise<number> {
  const started = performance.now();
  let got = 0;
  const samples: string[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const buffered = sockets.flatMap((ws) => ws.frames).slice(0, 3);
      reject(new Error(
        `timed out waiting for ${count} ${marker}, got ${got}; live ${samples.slice(0, 2).join(" | ")}; buffered ${buffered.join(" | ")}`,
      ));
    }, 20_000);
    for (const ws of sockets) {
      for (const text of ws.frames) {
        if (text.includes(marker)) got++;
      }
    }
    if (got >= count) {
      clearTimeout(timer);
      resolve(performance.now() - started);
      return;
    }
    const onMessage = (event: MessageEvent) => {
      void frameText(event.data).then((text) => {
        if (samples.length < 4) samples.push(text.slice(0, 120));
        if (text.includes(marker)) {
          got++;
          if (got >= count) {
            clearTimeout(timer);
            resolve(performance.now() - started);
          }
        }
      });
    };
    for (const ws of sockets) ws.addEventListener("message", onMessage);
  });
}

async function seed(actors: number): Promise<void> {
  for (let from = 0; from < actors; from += 500) {
    await post("/seed", { actors, teams, issues, from });
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return -1;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]!);
}

async function runStorm(
  label: string,
  schema: string,
  n: number,
  cursor: number | null,
  jitterMs: number,
): Promise<void> {
  await post("/reset-peak");
  const before = await stats();
  const started = performance.now();
  const arrivals: number[] = [];
  const writes: number[] = [];
  let stopWrites = false;
  const writer = (async () => {
    while (!stopWrites) {
      const t = performance.now();
      try {
        await post("/write");
        writes.push(performance.now() - t);
      } catch {
        writes.push(performance.now() - t);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  const sockets: LiveSocket[] = [];
  await Promise.all(Array.from({ length: n }, async (_, i) => {
    const delay = jitterMs > 0 ? reconnectDelay(0, { jitterMs }, 0) : 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const ws = new WebSocket(subscribeUrl(schema, i, cursor)) as LiveSocket;
    ws.frames = [];
    let marked = false;
    ws.addEventListener("message", (event) => {
      void frameText(event.data).then((text) => {
        ws.frames.push(text);
        if (marked) return;
        if (text.includes('"kind":"synced"') || text.includes('"kind":"reset"') || text.includes('"kind":"diff"')) {
          marked = true;
          arrivals.push(performance.now() - started);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`socket ${i} did not open`)), 60_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`socket ${i} failed`));
      });
    });
    sockets.push(ws);
  }));
  const deadline = performance.now() + 90_000;
  while (arrivals.length < n && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  stopWrites = true;
  await writer;
  const snap = await stats();
  console.log(JSON.stringify({
    label,
    mode: jitterMs === 0 ? "worst" : "jitter",
    jitterMs,
    actors: n,
    cursor: cursor === null ? "none" : cursor,
    synced: arrivals.length,
    t95Ms: percentile(arrivals, 95),
    t100Ms: arrivals.length === n ? percentile(arrivals, 100) : -1,
    writeP50Ms: percentile(writes, 50),
    writeP99Ms: percentile(writes, 99),
    writes: writes.length,
    peak: snap.peak,
    replays: snap.replays - before.replays,
    folds: snap.folds - before.folds,
    gapHits: snap.gapHits - before.gapHits,
    resetsChosen: snap.resetsChosen - before.resetsChosen,
    rssMb: rssMb(),
  }));
  for (const ws of sockets) ws.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
}

console.log(`workerd ${base}`);
await seed(Math.max(...sizes));
console.log(JSON.stringify({ label: "seeded", ...(await stats()), rssMb: rssMb() }));

const jitters = (process.env.JITTERS ?? "0,1000,5000").split(",").map((value) => Number(value));

for (const n of sizes) {
  const warm = await connect((await stats()).schema, n, null);
  await waitFor(warm, '"kind":"reset"', n);
  for (const ws of warm) ws.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const jitterMs of jitters) {
    const schema = (await stats()).schema;
    const head = (await stats()).version;
    await runStorm("at-head", schema, n, head, jitterMs);
    const behind = (await stats()).version;
    for (let i = 0; i < 3; i++) await post("/write");
    await runStorm("behind-3", schema, n, behind, jitterMs);
    await post("/compact");
    await runStorm("behind-floor", schema, n, 1, jitterMs);
  }
}

await mf.dispose();
