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

type Stats = { version: number; schema: string; groups: number; sockets: number; bytes: number };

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

async function writeDuringStorm(schema: string, n: number, cursor: number): Promise<void> {
  const started = performance.now();
  let writeMs = -1;
  const sockets = connect(schema, n, cursor);
  const gate = new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (performance.now() - started > 150) {
        clearInterval(timer);
        resolve();
      }
    }, 20);
  });
  await gate;
  const writeStarted = performance.now();
  await post("/write");
  writeMs = Math.round(performance.now() - writeStarted);
  const open = await sockets;
  await waitFor(open, '"kind":"', n);
  console.log(JSON.stringify({
    label: "write-during-storm",
    actors: n,
    writeMs,
    stormMs: Math.round(performance.now() - started),
    rssMb: rssMb(),
    ...(await stats()),
  }));
  for (const ws of open) ws.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function storm(label: string, schema: string, n: number, cursor: number | null): Promise<void> {
  const started = performance.now();
  const cpu = process.cpuUsage();
  const sockets = await connect(schema, n, cursor);
  const caught = await waitFor(sockets, cursor === null ? '"kind":"reset"' : '"kind":"', n);
  const cpuAfter = process.cpuUsage(cpu);
  console.log(JSON.stringify({
    label,
    actors: n,
    cursor: cursor === null ? "none" : cursor,
    wallMs: Math.round(performance.now() - started),
    catchUpMs: Math.round(caught),
    cpuMs: Math.round((cpuAfter.user + cpuAfter.system) / 1000),
    rssMb: rssMb(),
    ...(await stats()),
  }));
  for (const ws of sockets) ws.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
}

console.log(`workerd ${base}`);
await seed(Math.max(...sizes));
const primed = await stats();
console.log(JSON.stringify({ label: "seeded", ...primed, rssMb: rssMb() }));

const one = await connect(primed.schema, 1, null);
await waitFor(one, '"kind":"reset"', 1);
const coldWatch = waitFor(one, '"kind":"diff"', 1);
const evictStarted = performance.now();
await mf.unsafeEvictDurableObject("bench", "BenchCell", { name: "bench", webSockets: "hibernate" });
console.log(JSON.stringify({ label: "post-evict-write", ...(await post("/write") as object), rssMb: rssMb() }));
const coldMs = await coldWatch;
console.log(JSON.stringify({
  label: "cold-start-first-diff",
  wallMs: Math.round(performance.now() - evictStarted),
  firstDiffMs: Math.round(coldMs),
  rssMb: rssMb(),
  ...(await stats()),
}));
for (const ws of one) ws.close();

for (const n of sizes) {
  const before = await stats();
  const hot = await connect(before.schema, n, null);
  await waitFor(hot, '"kind":"reset"', n);
  const writeStarted = performance.now();
  const writeCpu = process.cpuUsage();
  const diffs = waitFor(hot, '"kind":"diff"', n / teams);
  await post("/write");
  const diffMs = await diffs;
  const cpu = process.cpuUsage(writeCpu);
  console.log(JSON.stringify({
    label: "write-fanout",
    actors: n,
    hotTeam: n / teams,
    wallMs: Math.round(performance.now() - writeStarted),
    firstWaveMs: Math.round(diffMs),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    rssMb: rssMb(),
    ...(await stats()),
  }));
  for (const ws of hot) ws.close();
  await new Promise((resolve) => setTimeout(resolve, 300));

  const head = (await stats()).version;
  await storm("reconnect-near-head", before.schema, n, head);
  for (let i = 0; i < 3; i++) await post("/write");
  await storm("reconnect-behind-3", before.schema, n, head);
  await writeDuringStorm(before.schema, n, (await stats()).version);
  await post("/compact");
  await storm("reconnect-behind-floor", before.schema, n, 1);
}

if (process.env.SKIP_BULK === "1") {
  await mf.dispose();
  process.exit(0);
}
const bytesBefore = (await stats()).bytes;
const bulkStarted = performance.now();
let written = 0;
while (written < 10_000) {
  const step = Math.min(1000, 10_000 - written);
  await post("/writes", { n: step });
  written += step;
}
const bytesAfter = (await stats()).bytes;
console.log(JSON.stringify({
  label: "sqlite-10k-writes",
  ms: Math.round(performance.now() - bulkStarted),
  bytesBefore,
  bytesAfter,
  bytesPer10k: bytesAfter - bytesBefore,
  rssMb: rssMb(),
}));

await mf.dispose();
