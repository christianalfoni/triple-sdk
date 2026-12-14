/**
 * Sustained-load comparison: triple-sdk (SQLite WAL, each commit fsynced before its ack),
 * Convex self-hosted, Triplit. Four client processes. Loopback, then a
 * tc-netem proxy. Three runs. No estimated numbers.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { cpus } from "node:os";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compose, dockerOk, logs, waitHttp } from "../docker.ts";
import { createServer } from "node:http";
import { DURATION_MS, RUNS, SUBSCRIBERS, TEAMS, WARMUP_MS, WORKERS, WRITE_EVERY_MS, PER_TEAM } from "./model.ts";
import { convexPublicJwk, triplitServiceToken } from "./bench-jwt.ts";
import { triplitSchema } from "./triplit-schema.ts";
import { percentile, round } from "../stats.ts";

const here = dirname(fileURLToPath(import.meta.url));
const compare = resolve(here, "..");
const repo = resolve(compare, "../..");
const composeFile = resolve(compare, "docker-compose.yml");
const outDir = resolve(compare, "results");

type Sample = {
  latencies: number[];
  byShape?: Record<"count" | "list" | "detail", number[]>;
  writes: number;
  writeErrors: number;
  shapes: { count: number; list: number; detail: number };
  ackP50?: number;
  ackP99?: number;
  confirmed?: number;
  rejections?: number;
  confirmP50?: number;
  confirmP99?: number;
};

type RunRow = {
  system: string;
  profile: "loopback" | "netem" | "loopback-fast";
  run: number;
  version?: string;
  subscribers: number;
  issues: number;
  writes: number;
  writeErrors: number;
  samples: number;
  p50?: number;
  p95?: number;
  p99?: number;
  shapes?: Sample["shapes"];
  serverCpuMs?: number;
  serverCpuPct?: number;
  serverRssMb?: number;
  ackP50?: number;
  ackP99?: number;
  confirmed?: number;
  rejections?: number;
  confirmP50?: number;
  confirmP99?: number;
  error?: string;
  note: string;
  /** Phase timings from the triple-sdk server, when WRITE_TRACE is on. */
  trace?: Record<string, number>;
  /** Write-to-visible by what the subscriber watches. */
  byShape?: Record<"count" | "list" | "detail", { n: number; p50: number; p99: number }>;
  /** The server's longest pauses in this run: garbage collection and event-loop lag, in ms. */
  pauses?: { gcMax: number; gcP99: number; gcN: number; lagMax: number; lagP99: number; walMax: number; checkpointMax: number; stalls?: StallPhases };
};

/** Stalls over 50 ms in one run, by phase: how many, and the longest. */
type StallPhases = Record<"connect" | "warmup" | "measured" | "after", { n: number; max: number }> & {
  /** Each stall, its phase, and the blocks of 20 ms or more that ended inside it. */
  details?: { phase: string; ms: number; blocks: string[] }[];
};

/**
 * The triple-sdk server appends each stall over 50 ms to this file, and the
 * driver appends a marker when a run's clients start connecting and when it
 * says go. Together they place every stall on the run's timeline.
 */
let stallLog: string | undefined;
let stallRun = 0;

function stallCell(phase: { n: number; max: number } | undefined): string {
  if (!phase) return "";
  return phase.n === 0 ? "0" : `${phase.n} (${round(phase.max)} ms)`;
}

function mark(event: "connect" | "go"): void {
  if (stallLog) appendFileSync(stallLog, `${Date.now()} ${event} ${stallRun}\n`);
}

/** Sort one run's stalls into phases: connecting, warmup, the measured window, after it. */
function stallPhases(file: string, run: number): StallPhases {
  const phases: StallPhases = { connect: { n: 0, max: 0 }, warmup: { n: 0, max: 0 }, measured: { n: 0, max: 0 }, after: { n: 0, max: 0 } };
  if (!existsSync(file)) return phases;
  let inRun = false;
  let go: number | undefined;
  const blocks: { at: number; label: string }[] = [];
  const stalls: { at: number; ms: number; phase: keyof StallPhases & string }[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [at, event, value] = line.split(" ");
    if (event === "connect") {
      inRun = Number(value) === run;
      go = undefined;
    } else if (event === "go" && inRun) {
      go = Number(at);
    } else if (event === "block" && inRun) {
      const [name, ms, cpu] = (value ?? "").split(":");
      const cpuNote = cpu === undefined ? "" : `, cpu ${Math.round(Number(cpu))}`;
      blocks.push({ at: Number(at), label: `${name} ${Math.round(Number(ms))} ms${cpuNote}` });
    } else if (event === "stall" && inRun) {
      const ms = Number(value);
      const since = go === undefined ? -1 : Number(at) - go;
      const phase = since < 0 ? "connect" : since < WARMUP_MS ? "warmup" : since < WARMUP_MS + DURATION_MS ? "measured" : "after";
      phases[phase].n++;
      phases[phase].max = Math.max(phases[phase].max, ms);
      stalls.push({ at: Number(at), ms, phase });
    }
  }
  // A block belongs to a stall when it ended inside it. GC is reported a
  // little after the pause, hence the slack.
  phases.details = stalls.map((stall) => ({
    phase: stall.phase,
    ms: stall.ms,
    blocks: blocks.filter((block) => block.at >= stall.at - stall.ms - 5 && block.at <= stall.at + 15).map((block) => block.label),
  }));
  return phases;
}

const FAST = { WRITE_EVERY_MS: "50", DURATION_MS: "8000", WARMUP_MS: "2000", OPEN_LOOP: "1" };
const children = new Set<ChildProcess>();
let epoch = 0;

function phase(message: string): void {
  writeSync(1, `${new Date().toISOString()} ${message}\n`);
}

function killChildren(): void {
  epoch++;
  for (const child of children) child.kill("SIGKILL");
}

function deadline<T>(label: string, ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function phaseStep<T>(label: string, ms: number, work: Promise<T>): Promise<T> {
  phase(label);
  try {
    return await deadline(label, ms, work);
  } catch (error) {
    killChildren();
    throw error;
  }
}

function tsx(script: string, env: Record<string, string>): ChildProcess {
  const mine = epoch;
  // Its own process group: pnpm starts tsx, which starts node, and killing
  // pnpm alone left the node server running on its port. The next phase's
  // server could not bind it, and its clients reached the old server instead.
  const child = spawn("pnpm", ["--filter", "triple-sdk", "exec", "tsx", script], {
    cwd: repo,
    env: { ...process.env, ...env, NODE_PATH: resolve(compare, "node_modules") },
    detached: true,
  });
  const killOne = child.kill.bind(child);
  child.kill = (signal?: NodeJS.Signals | number) => {
    try {
      if (child.pid !== undefined) {
        process.kill(-child.pid, signal ?? "SIGTERM");
        return true;
      }
    } catch {
      // The group is gone already.
    }
    return killOne(signal);
  };
  children.add(child);
  child.on("close", () => children.delete(child));
  const drop = () => {
    if (mine !== epoch) child.kill("SIGKILL");
  };
  child.on("spawn", drop);
  setTimeout(drop, 0);
  return child;
}

function linesOf(child: ChildProcess): { text: () => string; json: () => unknown[] } {
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  return {
    text: () => out,
    json: () =>
      out
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as unknown),
  };
}

async function waitReady(child: ChildProcess, needle: string, ms: number): Promise<string> {
  const bag = linesOf(child);
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (bag.text().includes(needle)) return bag.text();
    if (child.exitCode !== null) throw new Error(bag.text().slice(-1500));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`not ready: ${bag.text().slice(-1500)}`);
}

/** `take` also clears the server's trace, so the next read covers only what follows. */
async function serverStat(take = false): Promise<{ cpuMs: number; rssMb: number; trace?: Record<string, number> }> {
  try {
    const response = await fetch(`http://127.0.0.1:8788/stat${take ? "?take=1" : ""}`, { signal: AbortSignal.timeout(2_000) });
    const body = (await response.json()) as { cpuMs?: number; rssMb?: number; trace?: Record<string, number> };
    return { cpuMs: body.cpuMs ?? 0, rssMb: body.rssMb ?? 0, trace: body.trace };
  } catch {
    return { cpuMs: 0, rssMb: 0 };
  }
}

function cpuOf(pid: number): number {
  try {
    const parts = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
    return Number(parts[13]) + Number(parts[14]);
  } catch {
    return 0;
  }
}


function waitPort(port: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.end();
        resolve();
      });
      const fail = () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`port ${port} did not open`));
        else setTimeout(attempt, 200);
      };
      socket.setTimeout(2_000);
      socket.on("timeout", fail);
      socket.on("error", fail);
    };
    attempt();
  });
}

async function dockerSample(namePart: string): Promise<{ rssMb: number; cpuPct: number }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const { stdout } = await exec("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}"], {
    timeout: 20_000,
  });
  for (const line of stdout.split("\n")) {
    if (!line.includes(namePart)) continue;
    const parts = line.split("\t");
    const mem = parts[1] ?? "";
    const match = mem.match(/^([0-9.]+)\s*([KMG]i?B)/i);
    let rssMb = 0;
    if (match) {
      const value = Number(match[1]);
      rssMb = match[2]!.toLowerCase().startsWith("g") ? value * 1024 : value;
    }
    const cpuPct = Number((parts[2] ?? "").replace("%", "")) || 0;
    return { rssMb, cpuPct };
  }
  return { rssMb: 0, cpuPct: 0 };
}

function summarize(samples: Sample[], cpuMs: number, rssMb: number, base: Omit<RunRow, "p50" | "p95" | "p99" | "samples" | "writes" | "writeErrors" | "shapes">): RunRow {
  const latencies = samples.flatMap((sample) => sample.latencies);
  const shapes = samples.reduce(
    (sum, sample) => ({
      count: sum.count + sample.shapes.count,
      list: sum.list + sample.shapes.list,
      detail: sum.detail + sample.shapes.detail,
    }),
    { count: 0, list: 0, detail: 0 },
  );
  const byShape = Object.fromEntries(
    (["count", "list", "detail"] as const).map((kind) => {
      const list = samples.flatMap((sample) => sample.byShape?.[kind] ?? []);
      return [kind, { n: list.length, p50: list.length ? round(percentile(list, 50)) : 0, p99: list.length ? round(percentile(list, 99)) : 0 }];
    }),
  ) as RunRow["byShape"];
  return {
    ...base,
    byShape,
    writes: samples.reduce((sum, sample) => sum + sample.writes, 0),
    writeErrors: samples.reduce((sum, sample) => sum + sample.writeErrors, 0),
    samples: latencies.length,
    p50: latencies.length ? round(percentile(latencies, 50)) : undefined,
    p95: latencies.length ? round(percentile(latencies, 95)) : undefined,
    p99: latencies.length ? round(percentile(latencies, 99)) : undefined,
    shapes,
    serverCpuMs: round(cpuMs),
    serverRssMb: round(rssMb),
    ackP50: samples.some((sample) => sample.ackP50 !== undefined) ? round(median(samples.map((sample) => sample.ackP50 ?? 0))) : undefined,
    ackP99: samples.some((sample) => sample.ackP99 !== undefined) ? round(median(samples.map((sample) => sample.ackP99 ?? 0))) : undefined,
    confirmed: samples.reduce((sum, sample) => sum + (sample.confirmed ?? sample.writes), 0),
    rejections: samples.reduce((sum, sample) => sum + (sample.rejections ?? 0), 0),
    confirmP50: samples.some((sample) => sample.confirmP50 !== undefined)
      ? round(median(samples.map((sample) => sample.confirmP50 ?? 0)))
      : undefined,
    confirmP99: samples.some((sample) => sample.confirmP99 !== undefined)
      ? round(median(samples.map((sample) => sample.confirmP99 ?? 0)))
      : undefined,
  };
}

async function workers(system: string, baseUrl: string, goFile: string, extra: Record<string, string> = {}): Promise<Sample[]> {
  mkdirSync(dirname(goFile), { recursive: true });
  rmSync(goFile, { force: true });
  mark("connect");
  const kids = Array.from({ length: WORKERS }, (_, worker) => {
    const child = tsx("../../bench/compare/load/worker.ts", {
      WORKER: String(worker),
      SYSTEM: system,
      BASE: baseUrl,
      GO_FILE: goFile,
      ...extra,
    });
    return { child, bag: linesOf(child) };
  });
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const ready = kids.filter(({ bag }) => bag.json().some((row) => (row as { ready?: boolean }).ready));
    const failed = kids.find(({ bag }) => bag.json().some((row) => (row as { error?: string }).error));
    if (failed) {
      const error = failed.bag.json().find((row) => (row as { error?: string }).error) as { error: string };
      for (const kid of kids) kid.child.kill("SIGTERM");
      throw new Error(error.error);
    }
    if (ready.length === WORKERS) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (kids.some(({ bag }) => !bag.json().some((row) => (row as { ready?: boolean }).ready))) {
    for (const kid of kids) kid.child.kill("SIGTERM");
    throw new Error(kids.map(({ bag }) => bag.text().slice(-400)).join("\n"));
  }
  mark("go");
  writeFileSync(goFile, "go\n");
  await Promise.all(
    kids.map(
      ({ child }) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGTERM");
            resolve();
          }, Number(extra.WARMUP_MS ?? WARMUP_MS) + Number(extra.DURATION_MS ?? DURATION_MS) + (extra.OPEN_LOOP === "1" ? 45_000 : 30_000));
          child.on("close", () => {
            clearTimeout(timer);
            resolve();
          });
        }),
    ),
  );
  return kids.map(({ bag }) => {
    const row = [...bag.json()].reverse().find((item) => (item as { latencies?: number[] }).latencies) as Sample | undefined;
    if (!row) throw new Error(bag.text().slice(-800));
    return row;
  });
}

async function triple(profile: "loopback" | "netem", grant: "member" | "claim"): Promise<RunRow[]> {
  const port = profile === "loopback" ? "8788" : "8790";
  const url = `ws://127.0.0.1:${port}/api/ws`;
  const db = `/tmp/triple-bench-${grant}-${profile}.db`;
  rmSync(db, { force: true });
  rmSync(`${db}-wal`, { force: true });
  rmSync(`${db}-shm`, { force: true });
  mkdirSync(outDir, { recursive: true });
  stallLog = resolve(outDir, `stalls-${grant}-${profile}.log`);
  rmSync(stallLog, { force: true });
  const server = tsx("../../bench/compare/load/triple-serve.ts", {
    PORT: "8788",
    TRIPLE_DB: db,
    GRANT: grant,
    STALL_LOG: stallLog,
  });
  const note = "SQLite on disk, journal_mode=WAL, each commit's WAL fsynced before it is acked or shown. WebSocket. Four client processes. 20 teams × 500 issues. 200 subscribers. 4 writers, one every 500ms, for 12s after 4s warmup.";
  const system = grant === "claim" ? "triple-sdk claim" : "triple-sdk";
  try {
    await waitReady(server, "ready ", 60_000);
    const rows: RunRow[] = [];
    for (let run = 1; run <= RUNS; run++) {
      stallRun = run;
      const before = await serverStat(true);
      const rss: number[] = [];
      // The server reports its own RSS: `server.pid` is the pnpm wrapper that
      // started it, whose memory this used to sample instead.
      const sampler = setInterval(() => {
        void serverStat().then((stat) => {
          if (stat.rssMb > 0) rss.push(stat.rssMb);
        });
      }, 500);
      const samples = await workers("triple", url, resolve(outDir, `go-${grant}-${profile}-${run}`), {
        COUNTER_BASE: String(20 + (run - 1) * 40),
        GRANT: grant,
      });
      clearInterval(sampler);
      const after = await serverStat();
      const row = summarize(samples, Math.max(0, after.cpuMs - before.cpuMs), Math.max(...rss, after.rssMb, 0), {
        system,
        profile,
        run,
        version: process.version,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        note,
      });
      const t = after.trace;
      if (t) {
        row.pauses = {
          gcMax: t.gcMax ?? 0,
          gcP99: t.gcP99 ?? 0,
          gcN: t.gcN ?? 0,
          lagMax: t.lagMax ?? 0,
          lagP99: t.lagP99 ?? 0,
          walMax: t.walMax ?? 0,
          checkpointMax: t.checkpointMax ?? 0,
          stalls: stallLog ? stallPhases(stallLog, run) : undefined,
        };
      }
      // The write breakdown for steady runs too, not only the probe.
      if (t) row.trace = t;
      rows.push(row);
    }
    stallRun = 0;
    if (profile === "loopback") {
      await fetch("http://127.0.0.1:8788/stat?take=1").catch(() => undefined);
      const before = await serverStat();
      const samples = await workers("triple", url, resolve(outDir, `go-${grant}-fast`), { ...FAST, COUNTER_BASE: "140", GRANT: grant });
      const after = await serverStat();
      const row = summarize(samples, Math.max(0, after.cpuMs - before.cpuMs), after.rssMb, {
        system,
        profile: "loopback-fast",
        run: 1,
        version: process.version,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        note: `${note} Open-loop probe: 4 writers issue a write every 50ms for 8s without waiting for the previous confirm (about 80 writes/s). triple-sdk uses client.mutate. Not a saturation curve.`,
      });
      row.trace = after.trace;
      rows.push(row);
    }
    return rows;
  } catch (error) {
    return [
      {
        system,
        profile,
        run: 0,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        writes: 0,
        writeErrors: 0,
        samples: 0,
        error: error instanceof Error ? error.message : String(error),
        note,
      },
    ];
  } finally {
    stallLog = undefined;
    server.kill("SIGTERM");
  }
}

let jwksStarted = false;

function startJwks(): Promise<void> {
  if (jwksStarted) return Promise.resolve();
  jwksStarted = true;
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [convexPublicJwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(3220, "0.0.0.0", () => resolve()));
}

async function deployConvex(): Promise<void> {
  const stdout = await runKill("docker", ["compose", "-f", composeFile, "exec", "-T", "convex", "./generate_admin_key.sh"], 30_000);
  const adminKey = stdout.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
  if (!adminKey) throw new Error(stdout.slice(0, 400));
  const env = { ...process.env, CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210", CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey };
  await runKill("npx", ["convex", "codegen", "--typecheck", "disable"], 120_000, env, compare);
  await runKill("npx", ["convex", "dev", "--once", "--typecheck", "disable", "--tail-logs", "disable"], 180_000, env, compare);
  const { ConvexHttpClient } = await import("convex/browser");
  const { api: anyApi } = await import("../convex-api.ts");
  const http = new ConvexHttpClient("http://127.0.0.1:3210");
  for (let team = 0; team < TEAMS; team++) {
    for (let start = 0; start < PER_TEAM; start += 100) {
      await deadline(`convex seed team ${team} at ${start}`, 20_000, http.mutation(anyApi.issues.seedBatch, { team, start }));
    }
  }
  for (let start = 0; start < SUBSCRIBERS; start += 50) {
    await deadline(
      `convex seed members at ${start}`,
      20_000,
      http.mutation(anyApi.issues.seedMembers, { start, end: Math.min(start + 50, SUBSCRIBERS) }),
    );
  }
}

function runKill(command: string, args: string[], ms: number, env?: NodeJS.ProcessEnv, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let out = "";
    let settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      children.delete(child);
      if (error) reject(error);
      else resolve(value ?? "");
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`${command} timed out after ${Math.round(ms / 1000)}s\n${out.slice(-600)}`));
    }, ms);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish(undefined, out);
      else finish(new Error(`${command} exit ${code}\n${out.slice(-800)}`));
    });
  });
}

async function seedTriplit(): Promise<void> {
  const { TriplitClient } = await import("@triplit/client");
  const client = new TriplitClient({
    serverUrl: "http://127.0.0.1:6543",
    token: triplitServiceToken(),
    schema: triplitSchema,
    syncSchema: true,
    storage: "memory",
    clientId: "seed",
    logLevel: "error",
  });
  await client.ready;
  const opened = Date.now() + 10_000;
  while (client.connectionStatus !== "OPEN" && Date.now() < opened) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (let team = 0; team < TEAMS; team++) {
    for (let start = 0; start < PER_TEAM; start += 100) {
      const end = Math.min(start + 100, PER_TEAM);
      await deadline(
        `triplit seed team ${team} at ${start}`,
        20_000,
        client.transact(async (tx) => {
          for (let index = start; index < end; index++) {
            await tx.insert("issues", {
              id: `issue_${team}_${index}`,
              team: `team_${team}`,
              title: `Issue ${team}.${index}`,
              status: "open",
            });
          }
        }),
      );
    }
  }
  await deadline(
    "triplit seed members",
    20_000,
    client.transact(async (tx) => {
      for (let index = 0; index < SUBSCRIBERS; index++) {
        await tx.insert("members", {
          id: `member_${index}`,
          team: `team_${index % TEAMS}`,
          user: `user_${index}`,
        });
      }
    }),
  );
}

async function serviceRuns(
  system: "convex" | "triplit",
  profile: "loopback" | "netem",
  base: string,
  version: string,
  note: string,
): Promise<RunRow[]> {
  // triple-sdk starts a new server for the delayed profile. Restart these
  // containers too, so the proxy run is not the process the probe just filled.
  if (profile === "netem") {
    // A new database, like triple-sdk's new file for this profile. A restart
    // would keep the steady-run log, and the list watches on the written
    // teams then never finish.
    await compose(composeFile, ["--profile", system, "up", "-d", "--force-recreate", system], 180_000);
    const health = system === "convex" ? "http://127.0.0.1:3210/version" : "http://127.0.0.1:6543/";
    await waitHttp(health, 90_000);
    if (system === "convex") await deployConvex();
    else await seedTriplit();
  }
  const rows: RunRow[] = [];
  for (let run = 1; run <= RUNS; run++) {
    const rss: number[] = [];
    const cpu: number[] = [];
    const sampler = setInterval(() => {
      void dockerSample(system).then((value) => {
        rss.push(value.rssMb);
        cpu.push(value.cpuPct);
      });
    }, 1000);
    try {
      const counterBase = (profile === "netem" ? 360 : 20) + (run - 1) * 40;
      const samples = await workers(system, base, resolve(outDir, `go-${system}-${profile}-${run}`), {
        COUNTER_BASE: String(counterBase),
      });
      clearInterval(sampler);
      const row = summarize(samples, 0, Math.max(...rss, 0), {
        system,
        profile,
        run,
        version,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        note,
      });
      row.serverCpuPct = cpu.length ? Math.max(...cpu) : undefined;
      rows.push(row);
    } catch (error) {
      clearInterval(sampler);
      rows.push({
        system,
        profile,
        run,
        version,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        writes: 0,
        writeErrors: 0,
        samples: 0,
        error: `${error instanceof Error ? error.message : String(error)}\n${await logs(composeFile, system)}`.slice(0, 2000),
        note,
      });
      break;
    }
  }
  if (profile === "loopback" && rows.some((row) => !row.error)) {
    try {
      const samples = await workers(system, base, resolve(outDir, `go-${system}-fast`), { ...FAST, COUNTER_BASE: "140" });
      rows.push(
        summarize(samples, 0, 0, {
          system,
          profile: "loopback-fast",
          run: 1,
          version,
          subscribers: SUBSCRIBERS,
          issues: TEAMS * PER_TEAM,
          note: `${note} Open-loop probe: 4 writers issue a write every 50ms for 8s without waiting for the previous confirm (about 80 writes/s). Not a saturation curve.`,
        }),
      );
    } catch (error) {
      rows.push({
        system,
        profile: "loopback-fast",
        run: 1,
        version,
        subscribers: SUBSCRIBERS,
        issues: TEAMS * PER_TEAM,
        writes: 0,
        writeErrors: 0,
        samples: 0,
        error: error instanceof Error ? error.message : String(error),
        note,
      });
    }
  }
  return rows;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

function markdown(rows: RunRow[]): string {
  const lines = [
    "## Sustained load",
    "",
    `20 teams × ${PER_TEAM} issues (${TEAMS * PER_TEAM} issues). ${SUBSCRIBERS} subscribers in ${WORKERS} processes. Each subscriber watches a count, a filtered list, or one issue. Four writers (2% of users), one write every ${WRITE_EVERY_MS} ms, for ${DURATION_MS / 1000}s after ${WARMUP_MS / 1000}s warmup. ${RUNS} runs. Loopback, then a proxy that adds about 30ms RTT with tc netem.`,
    "",
    "| system | profile | runs | median p50 | p50 spread | median p95 | median p99 | median samples | server CPU | server RSS |",
    "| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | --- | ---: |",
  ];
  const groups = new Map<string, RunRow[]>();
  for (const row of rows) {
    const key = `${row.system}|${row.profile}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const ok = group.filter((row) => !row.error && row.p50 !== undefined);
    const head = group[0]!;
    if (ok.length === 0) {
      lines.push(`| ${head.system} | ${head.profile} | 0 | | | | | | | error |`);
      continue;
    }
    const p50s = ok.map((row) => row.p50!);
    const p95s = ok.map((row) => row.p95!);
    const p99s = ok.map((row) => row.p99!);
    lines.push(
      `| ${head.system} | ${head.profile} | ${ok.length} | ${round(median(p50s))} ms | ${round(Math.min(...p50s))}–${round(Math.max(...p50s))} | ${round(median(p95s))} ms | ${round(median(p99s))} ms | ${Math.round(median(ok.map((row) => row.samples)))} | ${ok.some((row) => row.serverCpuPct) ? `${round(median(ok.map((row) => row.serverCpuPct ?? 0)))}% peak` : `${round(median(ok.map((row) => row.serverCpuMs ?? 0)))} ms`} | ${round(median(ok.map((row) => row.serverRssMb ?? 0)))} MB |`,
    );
  }
  lines.push(
    "",
    "### Still not the same",
    "",
    "triple-sdk acks and shows a write only after its WAL is fsynced (`journal_mode=WAL`; SQLite runs at `synchronous=NORMAL` and the server fdatasyncs the WAL itself, off the main thread, which is what `synchronous=FULL` does on each commit). Triplit's server SQLite adapter sets `journal_mode=WAL` and `synchronous=NORMAL`: in WAL mode that fsyncs at checkpoint, not on each commit, so a power loss can roll back recent commits. Convex's self-hosted `SqlitePersistence::new` does not set either pragma, so it keeps SQLite's default rollback journal and `synchronous=FULL` (an fsync of the journal on commit). This harness does not change their pragmas. Convex's query concurrency cap is raised from 16 to 2048, and mutations from the image default to 128. Each Convex client presents an RS256 JWT. The queries and the status mutation look up that user in the members table and refuse a team they are not in. Each Triplit client presents a user token whose `sub` is that user. The issues permission rule is an exists-check against members for that `sub` and the issue's team. The seed still uses a service token, which bypasses those rules. triple-sdk's query grant checks team membership the same way. The delayed profile is a proxy: about 15ms ± 5ms on the way out and again on the way back (~30ms extra RTT), not a delay on the server's own NIC. Dataset is 10,000 issues and 200 subscribers. A 100,000-issue herd with thousands of sockets did not fit the runner last time Convex was measured. The faster row is one 8s probe at 50ms between writes (about 80 writes/s), not a measured saturation point. Client processes are four Node workers for every system. triple-sdk CPU is the process.cpuUsage delta over the run, in milliseconds of user plus system time. Container CPU is the peak `docker stats` percentage during the run, and container RSS is the peak of those samples. triple-sdk RSS is the peak of the server's own `process.memoryUsage().rss`, read from its `/stat` endpoint every 500 ms and at the end of the run; it leaves out the OS page cache, which the container figure includes.",
    "",
    "### Write breakdown",
    "",
    "triple-sdk only, from the server process. `queue` is how long a write sat before its flush. `wal` is the SQLite COMMIT, on the main thread. `fsync` is the WAL flush that makes it durable, on a libuv thread; acks and updates wait for it. `batch` is how many writes shared that flush. `rerun` is one affected query. `send` is the fan-out socket writes.",
    "",
  );
  for (const row of rows) {
    if (!row.trace) continue;
    const t = row.trace;
    lines.push(
      `**${row.system} ${row.profile}.** flushes ${t.batchN ?? 0}, batch p50 ${t.batchP50 ?? 0} (max ${t.batchMax ?? 0}), queue p50 ${t.queueP50 ?? 0} ms p99 ${t.queueP99 ?? 0} ms, wal p50 ${t.walP50 ?? 0} ms p99 ${t.walP99 ?? 0} ms, fsync p50 ${t.fsyncP50 ?? 0} ms p99 ${t.fsyncP99 ?? 0} ms, prepare p50 ${t.prepareP50 ?? 0} ms, mutation p50 ${t.mutationP50 ?? 0} ms, grant p50 ${t.grantP50 ?? 0} ms, reruns ${t.rerunN ?? 0} at p50 ${t.rerunP50 ?? 0} ms p99 ${t.rerunP99 ?? 0} ms (${t.rerunNP50 ?? 0} queries per walk), fn encode p50 ${t.fnEncodeP50 ?? 0} ms p99 ${t.fnEncodeP99 ?? 0} ms, delta encode p50 ${t.encodeP50 ?? 0} ms, send p50 ${t.sendP50 ?? 0} ms to ${t.sendNP50 ?? 0} sockets.`,
      "",
    );
  }
  lines.push(
    "### Server pauses",
    "",
    "triple-sdk only, per run. `gc` is the longest garbage-collection pause. `lag` is the longest time a 10 ms timer fired late, which is how long the event loop was stalled. A stall delays every update and confirmation queued behind it.",
    "",
    "Stalls over 50 ms are also placed on the run's timeline, as count (longest): while the clients connect and register their watches, in the warmup, in the measured window, and after it. Only the measured window feeds the latency columns.",
    "",
    "`commit` is the longest SQLite COMMIT, on the main thread. `checkpoint` is the longest WAL checkpoint, which runs on a worker thread.",
    "",
    "| system | profile | run | p99 | confirm p99 | longest gc | gc pauses | longest lag | lag p99 | longest commit | longest checkpoint | stalls: connect | warmup | measured | after |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    if (!row.pauses) continue;
    const p = row.pauses;
    lines.push(
      `| ${row.system} | ${row.profile} | ${row.run} | ${row.p99 ?? ""} ms | ${row.confirmP99 ?? ""} ms | ${round(p.gcMax)} ms | ${p.gcN} | ${round(p.lagMax)} ms | ${round(p.lagP99)} ms | ${round(p.walMax)} ms | ${round(p.checkpointMax)} ms | ${stallCell(p.stalls?.connect)} | ${stallCell(p.stalls?.warmup)} | ${stallCell(p.stalls?.measured)} | ${stallCell(p.stalls?.after)} |`,
    );
  }
  lines.push(
    "",
    "### What the stalls were",
    "",
    "Each stall over 50 ms, with every single block of 20 ms or more that ended inside it: a query run (`run`), the synchronous handling of a socket's messages (`socket`), the write walk (`walk`), the step after a flush (`finish`), a fan-out send (`send`), or garbage collection (`gc`). `cpu` is the CPU time the block used: far less than its length means the server was waiting for a core, which the client processes on the same runner compete for. None listed means the stall was many smaller pieces.",
    "",
  );
  for (const row of rows) {
    const details = row.pauses?.stalls?.details ?? [];
    if (details.length === 0) continue;
    const parts = details.map((d) => `${d.phase} ${round(d.ms)} ms (${d.blocks.length ? d.blocks.join(", ") : "none over 20 ms"})`);
    lines.push(`**${row.system} ${row.profile} run ${row.run}.** ${parts.join("; ")}`, "");
  }
  lines.push(
    "### Latency by watch shape",
    "",
    "Write-to-visible split by what the subscriber watches: the open count, the 500-row list, or one issue. `n` is how many changes that shape saw.",
    "",
    "| system | profile | run | count p50 | count p99 | list p50 | list p99 | detail p50 | detail p99 | n (count / list / detail) |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const row of rows) {
    const b = row.byShape;
    if (!b || b.count.n + b.list.n + b.detail.n === 0) continue;
    lines.push(
      `| ${row.system} | ${row.profile} | ${row.run} | ${b.count.p50} ms | ${b.count.p99} ms | ${b.list.p50} ms | ${b.list.p99} ms | ${b.detail.p50} ms | ${b.detail.p99} ms | ${b.count.n} / ${b.list.n} / ${b.detail.n} |`,
    );
  }
  lines.push(
    "",
    "### Failures",
    "",
  );
  for (const row of rows) {
    if (!row.error) continue;
    lines.push(`**${row.system} ${row.profile} run ${row.run}.** ${row.error}`, "");
  }
  lines.push("### Durability and what is still unfair", "");
  lines.push(rows.find((row) => row.note)?.note ?? "");
  return lines.join("\n");
}

async function netemStatus(): Promise<string> {
  const deadline = Date.now() + 60_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      last = await runKill("docker", ["compose", "-f", composeFile, "exec", "-T", "delay", "cat", "/tmp/netem-status"], 10_000);
      if (last.includes("netem")) return last;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`tc netem did not install. ${last.slice(-500)}`);
}

function missed(system: string, profile: RunRow["profile"], error: unknown, note: string, version?: string): RunRow {
  return {
    system,
    profile,
    run: 0,
    version,
    subscribers: SUBSCRIBERS,
    issues: TEAMS * PER_TEAM,
    writes: 0,
    writeErrors: 0,
    samples: 0,
    error: error instanceof Error ? error.message : String(error),
    note,
  };
}

function flush(rows: RunRow[]): void {
  mkdirSync(outDir, { recursive: true });
  const summary = markdown(rows);
  writeFileSync(resolve(outDir, "results.json"), JSON.stringify(rows, null, 2));
  writeFileSync(resolve(outDir, "summary.md"), summary);
  writeSync(1, `${summary}\n`);
}

mkdirSync(outDir, { recursive: true });
const rows: RunRow[] = [];
const watchdog = setTimeout(() => {
  rows.push(
    missed(
      "harness",
      "loopback",
      new Error("harness budget of 38 min elapsed; later steps were not started"),
      "The process wrote this file and exited so the job could upload a partial result.",
    ),
  );
  killChildren();
  flush(rows);
  process.exit(0);
}, 38 * 60 * 1000);

// BENCH_LOCAL=1 runs triple-sdk on loopback only, without Docker, for quick local iterations.
const docker = process.env.BENCH_LOCAL === "1" ? false : await dockerOk();
if (!docker) {
  rows.push(missed("convex", "loopback", new Error("docker info failed"), "No containers were started."));
  rows.push(missed("triplit", "loopback", new Error("docker info failed"), "No containers were started."));
  const tripleNote = "SQLite file, WAL, each commit's WAL fsynced before its ack (off the main thread). WebSocket. Clients are four Node processes. Function-query maxMs is the library default, 100.";
  try {
    const measured = await phaseStep("triple-sdk loopback", 6 * 60 * 1000, triple("loopback", "member"));
    rows.push(...measured.map((row) => ({ ...row, note: `${tripleNote} Grant reads team membership.` })));
    const claimed = await phaseStep("triple-sdk claim loopback", 6 * 60 * 1000, triple("loopback", "claim"));
    rows.push(
      ...claimed.map((row) => ({
        ...row,
        note: `${tripleNote} Grant is the session team (the connection actorId), with no membership read.`,
      })),
    );
  } catch (error) {
    rows.push(missed("triple-sdk", "loopback", error, tripleNote));
  }
} else {
  const tripleNote = "SQLite file, WAL, each commit's WAL fsynced before its ack (off the main thread). WebSocket. Clients are four Node processes. Function-query maxMs is the library default, 100.";
  try {
    const measured = await phaseStep("triple-sdk loopback", 6 * 60 * 1000, triple("loopback", "member"));
    rows.push(...measured.map((row) => ({ ...row, note: `${tripleNote} Grant reads team membership.` })));
    const claimed = await phaseStep("triple-sdk claim loopback", 6 * 60 * 1000, triple("loopback", "claim"));
    rows.push(
      ...claimed.map((row) => ({
        ...row,
        note: `${tripleNote} Grant is the session team (the connection actorId), with no membership read.`,
      })),
    );
  } catch (error) {
    rows.push(missed("triple-sdk", "loopback", error, tripleNote));
  }
  let netemUp = false;
  try {
    await phaseStep(
      "netem proxy",
      3 * 60 * 1000,
      (async () => {
        await compose(composeFile, ["--profile", "netem", "up", "-d", "delay"], 150_000);
        await waitPort(8790, 60_000);
        const status = await netemStatus();
        if (!status.includes("netem ready")) throw new Error(`tc netem did not install. ${status.slice(-500)}`);
      })(),
    );
    netemUp = true;
  } catch (error) {
    rows.push(missed("triple-sdk", "netem", error, "tc netem proxy did not start"));
  }
  if (netemUp) {
    try {
      const measured = await phaseStep("triple-sdk netem", 6 * 60 * 1000, triple("netem", "member"));
      rows.push(
        ...measured.map((row) => ({
          ...row,
          note: `${tripleNote} Grant reads team membership. Clients connect through the netem proxy on port 8790. tc reported ready: 15ms ± 5ms each way on the proxy egress.`,
        })),
      );
      const claimed = await phaseStep("triple-sdk claim netem", 6 * 60 * 1000, triple("netem", "claim"));
      rows.push(
        ...claimed.map((row) => ({
          ...row,
          note: `${tripleNote} Grant is the session team, with no membership read. Through the netem proxy on port 8790.`,
        })),
      );
    } catch (error) {
      rows.push(missed("triple-sdk", "netem", error, "netem"));
    }
  }
  await compose(composeFile, ["--profile", "netem", "stop", "delay"], 60_000).catch(() => undefined);

  const convexVersion = "ghcr.io/convex/convex-backend@sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4";
  const convexNote =
    "Image pinned to that digest (the latest tag on 2026-12-03). SQLite inside the container, Convex's own default pragmas (this harness does not set them). APPLICATION_MAX_CONCURRENT_QUERIES=2048, image default 16. APPLICATION_MAX_CONCURRENT_MUTATIONS=128. Each client is a signed-in user (RS256 JWT). Queries and setStatus require a members row for that user and team.";
  let convexUp = false;
  try {
    await phaseStep(
      "convex up and seed",
      12 * 60 * 1000,
      (async () => {
        await startJwks();
        await compose(composeFile, ["--profile", "convex", "up", "-d", "convex"], 8 * 60 * 1000);
        await waitHttp("http://127.0.0.1:3210/version", 90_000);
        await deployConvex();
      })(),
    );
    convexUp = true;
  } catch (error) {
    rows.push(missed("convex", "loopback", `${error instanceof Error ? error.message : String(error)}\n${await logs(composeFile, "convex")}`, convexNote, convexVersion));
  }
  if (convexUp) {
    try {
      rows.push(...(await phaseStep("convex loopback", 8 * 60 * 1000, serviceRuns("convex", "loopback", "http://127.0.0.1:3210", convexVersion, convexNote))));
    } catch (error) {
      rows.push(missed("convex", "loopback", error, convexNote, convexVersion));
    }
    try {
      await phaseStep("netem proxy for convex", 3 * 60 * 1000, (async () => {
        await compose(composeFile, ["--profile", "netem", "up", "-d", "delay"], 150_000);
        await waitPort(3212, 60_000);
        const status = await netemStatus();
        if (!status.includes("netem ready")) throw new Error(`tc netem did not install. ${status.slice(-500)}`);
      })());
      rows.push(
        ...(await phaseStep(
          "convex netem",
          16 * 60 * 1000,
          serviceRuns("convex", "netem", "http://127.0.0.1:3212", convexVersion, `${convexNote} Through the netem proxy.`),
        )),
      );
    } catch (error) {
      rows.push(missed("convex", "netem", error, convexNote, convexVersion));
    }
    await compose(composeFile, ["--profile", "netem", "stop", "delay"], 60_000).catch(() => undefined);
    await compose(composeFile, ["--profile", "convex", "stop", "convex"], 60_000).catch(() => undefined);
  }

  const triplitVersion = "aspencloud/triplit-server@sha256:31c94fbfb274e2155595f6ede77adfc1506779f5716518f29a585c08154dd992";
  const triplitNote =
    "aspencloud/triplit-server:1.0.50, LOCAL_DATABASE_URL=/tmp/triplit.db. No extra durability flags. Clients use user tokens whose team claim is their membership. The issues rule is team = $session.team. The seed uses a service token. The delayed profile is a new container and a new seed. Seed is batches of 100 inserts.";
  let triplitUp = false;
  try {
    await phaseStep(
      "triplit up and seed",
      8 * 60 * 1000,
      (async () => {
        await compose(composeFile, ["--profile", "triplit", "up", "-d", "triplit"], 4 * 60 * 1000);
        await waitHttp("http://127.0.0.1:6543/", 60_000);
        await seedTriplit();
      })(),
    );
    triplitUp = true;
  } catch (error) {
    rows.push(missed("triplit", "loopback", `${error instanceof Error ? error.message : String(error)}\n${await logs(composeFile, "triplit")}`, triplitNote, triplitVersion));
  }
  if (triplitUp) {
    try {
      rows.push(...(await phaseStep("triplit loopback", 8 * 60 * 1000, serviceRuns("triplit", "loopback", "http://127.0.0.1:6543", triplitVersion, triplitNote))));
    } catch (error) {
      rows.push(missed("triplit", "loopback", error, triplitNote, triplitVersion));
    }
    try {
      await phaseStep("netem proxy for triplit", 3 * 60 * 1000, (async () => {
        await compose(composeFile, ["--profile", "netem", "up", "-d", "delay"], 150_000);
        await waitPort(6544, 60_000);
        const status = await netemStatus();
        if (!status.includes("netem ready")) throw new Error(`tc netem did not install. ${status.slice(-500)}`);
      })());
      rows.push(
        ...(await phaseStep(
          "triplit netem",
          16 * 60 * 1000,
          serviceRuns("triplit", "netem", "http://127.0.0.1:6544", triplitVersion, `${triplitNote} Through the netem proxy.`),
        )),
      );
    } catch (error) {
      rows.push(missed("triplit", "netem", error, triplitNote, triplitVersion));
    }
  }
  await compose(composeFile, ["down"], 60_000).catch(() => undefined);
}

clearTimeout(watchdog);
flush(rows);
process.exit(0);
