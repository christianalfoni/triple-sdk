/**
 * Sustained-load comparison: triple-sdk (SQLite WAL, each commit fsynced before its ack),
 * Convex self-hosted, Triplit. Every server runs in its own container from
 * docker-compose.yml and is measured the same way: the same four client
 * processes, the same port forwarding, and `docker stats` for CPU and memory.
 * Loopback, then a tc-netem proxy. Three runs. No estimated numbers.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compose, dockerOk, logs, waitHttp } from "../docker.ts";
import { createServer } from "node:http";
import { DURATION_MS, RUNS, SUBSCRIBERS, TEAMS, WARMUP_MS, WORKERS, WRITE_EVERY_MS, PER_TEAM } from "./model.ts";
import { convexPublicJwk, triplitServiceToken } from "./bench-jwt.ts";
import { triplitSchema } from "./triplit-schema.ts";
import { instantRules, instantSchema } from "./instant-schema.ts";
import { percentile, round } from "../stats.ts";

const here = dirname(fileURLToPath(import.meta.url));
const compare = resolve(here, "..");
const repo = resolve(compare, "../..");
/** The systems, in the order they run. Each is a compose service of that name. */
type System = "triple" | "convex" | "triplit" | "instant";
const LABEL: Record<System, string> = { triple: "triple-sdk", convex: "convex", triplit: "triplit", instant: "instantdb" };

const composeFile = resolve(compare, "docker-compose.yml");
const outDir = resolve(compare, "results");
/** Instant's app id and each user's sign-in token, written by the seed and read by the workers. */
const instantSetup = resolve(outDir, "instant-app.json");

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
  /** Write-to-visible by what the subscriber watches. */
  byShape?: Record<"count" | "list" | "detail", { n: number; p50: number; p99: number }>;
};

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

/**
 * One `docker stats` sample of a system: memory and CPU as `docker stats`
 * reports them, summed over the system's containers (Instant's backend is its
 * server and its Postgres; the others are one container).
 */
async function dockerSample(system: System): Promise<{ rssMb: number; cpuPct: number }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const { stdout } = await exec("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}"], {
    timeout: 20_000,
  });
  let rssMb = 0;
  let cpuPct = 0;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(`triple-compare-${system}-`)) continue;
    const parts = line.split("\t");
    const match = (parts[1] ?? "").match(/^([0-9.]+)\s*([KMG]i?B)/i);
    if (match) {
      const value = Number(match[1]);
      const unit = match[2]!.toLowerCase();
      rssMb += unit.startsWith("g") ? value * 1024 : unit.startsWith("k") ? value / 1024 : value;
    }
    cpuPct += Number((parts[2] ?? "").replace("%", "")) || 0;
  }
  return { rssMb, cpuPct };
}

function summarize(samples: Sample[], rssMb: number, base: Omit<RunRow, "p50" | "p95" | "p99" | "samples" | "writes" | "writeErrors" | "shapes">): RunRow {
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
  const kids = Array.from({ length: WORKERS }, (_, worker) => {
    const child = tsx("../../bench/compare/load/worker.ts", {
      WORKER: String(worker),
      SYSTEM: system,
      BASE: baseUrl,
      GO_FILE: goFile,
      INSTANT_SETUP: instantSetup,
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

/**
 * A new Instant app with the schema and rules, through the backend's
 * temporary-app endpoint (open to anyone who can reach a self-hosted backend),
 * then the seed through the admin SDK: teams, issues, and one user per
 * subscriber with a sign-in token, linked to their team.
 */
async function seedInstant(): Promise<void> {
  const response = await fetch("http://127.0.0.1:8888/dash/apps/ephemeral", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "bench-compare", schema: instantSchema, rules: { code: instantRules } }),
  });
  if (!response.ok) throw new Error(`instant app: ${response.status} ${(await response.text()).slice(0, 400)}`);
  const { app } = (await response.json()) as { app: { id: string; "admin-token": string } };
  const { init, id, lookup } = await import("@instantdb/admin");
  await instantFlags(app.id);
  const db = init({ appId: app.id, adminToken: app["admin-token"], apiURI: "http://127.0.0.1:8888", schema: instantSchema });
  await deadline(
    "instant seed teams",
    30_000,
    db.transact(Array.from({ length: TEAMS }, (_, team) => db.tx.teams[id()]!.update({ key: `team_${team}`, name: `Team ${team}` }))),
  );
  for (let team = 0; team < TEAMS; team++) {
    for (let start = 0; start < PER_TEAM; start += 100) {
      const end = Math.min(start + 100, PER_TEAM);
      await deadline(
        `instant seed team ${team} at ${start}`,
        30_000,
        db.transact(
          Array.from({ length: end - start }, (_, offset) =>
            db.tx.issues[id()]!
              .update({ key: `issue_${team}_${start + offset}`, title: `Issue ${team}.${start + offset}`, status: "open" })
              .link({ team: lookup("key", `team_${team}`) }),
          ),
        ),
      );
    }
  }
  const tokens: string[] = [];
  for (let index = 0; index < SUBSCRIBERS; index++) {
    const email = `user_${index}@bench.invalid`;
    tokens.push(await deadline(`instant token ${index}`, 20_000, db.auth.createToken({ email })));
    const user = await db.auth.getUser({ email });
    if (!user) throw new Error(`instant user ${email} was not created`);
    await db.transact(db.tx.teams[lookup("key", `team_${index % TEAMS}`)]!.link({ members: user.id }));
  }
  writeFileSync(instantSetup, JSON.stringify({ appId: app.id, tokens }));
}

/**
 * Instant's per-app settings are data in the server's own "Instant Config"
 * app, which a self-hosted server creates empty. The bench sets one: a
 * message's handling time cap, raised from 5 s to 60 s for the bench's app,
 * so the 200 subscriptions that arrive together while clients connect (before
 * the measured window) are not cancelled; Instant's client does not resend a
 * cancelled subscription. `INSTANT_RULE_WHERES=1` also lists the app in
 * `rule-wheres` (rules evaluated in the query); it made no difference here.
 */
async function instantFlags(appId: string): Promise<void> {
  const CONFIG_APP = "24a4d71b-7bb2-4630-9aee-01146af26239";
  const out = await runKill(
    "docker",
    ["compose", "-f", composeFile, "--profile", "instant", "exec", "-T", "instant-postgres", "psql", "-U", "instant", "-d", "instant", "-tA", "-c", `select token from app_admin_tokens where app_id = '${CONFIG_APP}'`],
    30_000,
  );
  const token = out.trim().split("\n").at(-1)?.trim();
  if (!token) throw new Error("no admin token for Instant's config app");
  const { init, id } = await import("@instantdb/admin");
  const config = init({ appId: CONFIG_APP, adminToken: token, apiURI: "http://127.0.0.1:8888" });
  await config.transact(config.tx["handle-receive-timeout"]![id()]!.update({ appId, timeoutMs: 60_000 }));
  if (process.env.INSTANT_RULE_WHERES === "1") await config.transact(config.tx["rule-wheres"]![id()]!.update({ "app-ids": [appId] }));
  // The server reads the flag through a live query on that app.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}

/** Seeds a freshly started service. triple-sdk seeds itself before it opens its port. */
async function seed(system: System): Promise<void> {
  if (system === "convex") await deployConvex();
  else if (system === "triplit") await seedTriplit();
  else if (system === "instant") await seedInstant();
}

/** Waits until a freshly started service answers. */
async function healthy(system: System): Promise<void> {
  // Docker's port forwarding accepts connections before the server inside
  // listens, so an open port says nothing; the server prints `ready` once it
  // has committed its seed and is listening.
  if (system === "triple") await waitLog("triple", "ready 8788", 120_000);
  else if (system === "instant") await waitHttp("http://127.0.0.1:8888/health/system", 180_000);
  else await waitHttp(system === "convex" ? "http://127.0.0.1:3210/version" : "http://127.0.0.1:6543/", 90_000);
}

/** Waits until a service's current container has printed `needle`. */
async function waitLog(service: string, needle: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const out = await runKill("docker", ["compose", "-f", composeFile, "--profile", service, "logs", "--no-log-prefix", "--since", "10m", service], 15_000).catch(() => "");
    if (out.includes(needle)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${service} did not print "${needle}" within ${Math.round(ms / 1000)}s`);
}

/** A system's compose services: Instant's backend is its server and its Postgres. */
function services(system: System): string[] {
  return system === "instant" ? ["instant-postgres", "instant"] : [system];
}

async function serviceRuns(
  system: System,
  profile: "loopback" | "netem",
  base: string,
  version: string,
  note: string,
): Promise<RunRow[]> {
  // A new container and a new database for the delayed profile, so the proxy
  // run is not the process the loopback runs and the probe filled.
  if (profile === "netem") {
    await compose(composeFile, ["--profile", system, "up", "-d", "--force-recreate", "--renew-anon-volumes", ...services(system)], 180_000);
    await healthy(system);
    await seed(system);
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
      const row = summarize(samples, Math.max(...rss, 0), {
        system: LABEL[system],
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
        system: LABEL[system],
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
        summarize(samples, 0, {
          system: LABEL[system],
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
        system: LABEL[system],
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
    `20 teams × ${PER_TEAM} issues (${TEAMS * PER_TEAM} issues). ${SUBSCRIBERS} subscribers in ${WORKERS} processes. Each subscriber watches a count, a filtered list, or one issue. Four writers (2% of users), one write every ${WRITE_EVERY_MS} ms, for ${DURATION_MS / 1000}s after ${WARMUP_MS / 1000}s warmup. ${RUNS} runs. Every server runs in its own container. Loopback, then a proxy that adds about 30ms RTT with tc netem.`,
    "",
    "| system | profile | runs | median p50 | p50 spread | median p95 | median p99 | median samples | server CPU peak | server memory peak |",
    "| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  const groups = new Map<string, RunRow[]>();
  for (const row of rows) {
    if (row.profile === "loopback-fast") continue;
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
      `| ${head.system} | ${head.profile} | ${ok.length} | ${round(median(p50s))} ms | ${round(Math.min(...p50s))}–${round(Math.max(...p50s))} | ${round(median(p95s))} ms | ${round(median(p99s))} ms | ${Math.round(median(ok.map((row) => row.samples)))} | ${round(median(ok.map((row) => row.serverCpuPct ?? 0)))}% | ${round(median(ok.map((row) => row.serverRssMb ?? 0)))} MB |`,
    );
  }
  lines.push(
    "",
    "## Open-loop probe",
    "",
    "Loopback. Four writers issue a write every 50 ms for 8 s after 2 s of warmup, without waiting for the previous call. Confirmed is the server's ack. Visible is another subscriber seeing the write.",
    "",
    "| system | issued | confirmed | confirm p50 | confirm p99 | visible p50 | visible p99 | samples |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const row of rows) {
    if (row.profile !== "loopback-fast") continue;
    if (row.error) {
      lines.push(`| ${row.system} | | | | | | | error |`);
      continue;
    }
    lines.push(
      `| ${row.system} | ${row.writes} | ${row.confirmed ?? ""} | ${row.confirmP50 ?? ""} ms | ${row.confirmP99 ?? ""} ms | ${row.p50 ?? ""} ms | ${row.p99 ?? ""} ms | ${row.samples} |`,
    );
  }
  lines.push(
    "",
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
  lines.push("", "### Failures", "");
  for (const row of rows) {
    if (!row.error) continue;
    lines.push(`**${row.system} ${row.profile} run ${row.run}.** ${row.error}`, "");
  }
  lines.push("### What is the same, and what is not", "", SAME_AND_NOT, "");
  for (const system of Object.values(LABEL)) {
    const note = rows.find((row) => row.system === system && row.note)?.note;
    if (note) lines.push(`**${system}.** ${note}`, "");
  }
  return lines.join("\n");
}

const SAME_AND_NOT =
  "The same for every system: the runner, the four client processes, the dataset and the write schedule; a container per server with no CPU or memory limit, reached through Docker's port forwarding, and the netem proxy for the delayed profile; CPU and memory read by `docker stats` once a second, the peak of those samples reported (CPU as a percentage of one core; memory as the container reports it, which includes its page cache). Each delayed profile starts a new container with a new database. " +
  "Not the same: durability. triple-sdk acks and shows a write only after its WAL is fsynced (`journal_mode=WAL`, `synchronous=NORMAL`, and the server fdatasyncs the WAL itself after each batch, off the main thread, which is what `synchronous=FULL` does on each commit). Triplit's server SQLite adapter sets `journal_mode=WAL` and `synchronous=NORMAL`, which fsyncs at checkpoint, so a power loss can roll back recent commits. Convex's self-hosted `SqlitePersistence::new` sets neither pragma, so it keeps SQLite's rollback journal and `synchronous=FULL`. This harness does not change their pragmas. " +
  "Not the same: the read rule. triple-sdk and Convex check that the user has a members row for the issue's team, and InstantDB that the user is linked to it. Triplit's rule compares the issue's team with a team claim on the user's token, because its exists-join against members never finished the list subscription on a written team. " +
  "Convex's query concurrency cap is raised from 16 to 2048, and mutations to 128. Every client presents a signed-in user: an RS256 JWT for Convex, a user token for Triplit, an admin-created token for InstantDB, an actor id on the socket for triple-sdk. Seeds bypass the rules (Convex's seed mutations, Triplit's service token, InstantDB's admin SDK, triple-sdk's server-side commit). InstantDB stores its data in Postgres, not SQLite, and its CPU and memory are its server and its Postgres together.";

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

const PORTS: Record<System, { direct: string; delayed: string; delayedPort: number }> = {
  triple: { direct: "ws://127.0.0.1:8788/api/ws", delayed: "ws://127.0.0.1:8790/api/ws", delayedPort: 8790 },
  convex: { direct: "http://127.0.0.1:3210", delayed: "http://127.0.0.1:3212", delayedPort: 3212 },
  triplit: { direct: "http://127.0.0.1:6543", delayed: "http://127.0.0.1:6544", delayedPort: 6544 },
  instant: { direct: "http://127.0.0.1:8888", delayed: "http://127.0.0.1:8889", delayedPort: 8889 },
};
const VERSION: Record<System, string> = {
  triple: `triple-sdk ${process.env.GITHUB_SHA?.slice(0, 7) ?? "working tree"}, node:22.22.2-slim`,
  convex: "ghcr.io/convex/convex-backend@sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4",
  triplit: "aspencloud/triplit-server@sha256:31c94fbfb274e2155595f6ede77adfc1506779f5716518f29a585c08154dd992",
  instant: "ghcr.io/instantdb/server@sha256:214bd0859834fd18242b9440f81969b81c9a6596a13c9af9036de16209563bc2",
};
const NOTE: Record<System, string> = {
  triple:
    "Built from this commit by `triple.Dockerfile`. SQLite in the container's filesystem, WAL, each commit's WAL fsynced before its ack. Function-query time cap is the library default, 100 ms. Each client connects as its own actor; the read rule checks the user's members row for the issue's team.",
  convex:
    "Image pinned to that digest (the latest tag on 2026-12-03). SQLite inside the container, Convex's own default pragmas. APPLICATION_MAX_CONCURRENT_QUERIES=2048, image default 16. APPLICATION_MAX_CONCURRENT_MUTATIONS=128. Each client is a signed-in user (RS256 JWT). Queries and setStatus require a members row for that user and team.",
  triplit:
    "aspencloud/triplit-server:1.0.50, LOCAL_DATABASE_URL=/tmp/triplit.db. No extra durability flags. Clients use user tokens whose team claim is their membership. The issues rule is team = $session.team. Seed is batches of 100 inserts with a service token.",
  instant:
    "Server image pinned to that digest (the latest tag on 2026-12-14), with Instant's Postgres image; both containers are measured. No MinIO: file storage is not on this path. CONNECTION_POOL_SIZE=100 (self-hosting default 20) with Postgres max_connections=200. Its per-app message time cap is raised from 5 s to 60 s through its own settings app, for the subscriptions that arrive together at connect. Workers give each client `window`, in-memory storage, an `eventsource` for its Server-Sent Events fallback, and subscribe once the signed-in socket is authenticated; a client that does not authenticate within 30 s is replaced (counted). The app, its schema and its rules are created through the temporary-app endpoint. Each client is a signed-in user (an admin-created token, `@instantdb/core` 1.0.67). The issues rule is `auth.id in data.ref('team.members.id')`: the user must be linked to the issue's team.",
};

async function proxy(port: number): Promise<void> {
  // A new proxy container each time: a stopped one keeps the network it was
  // created on, which a `compose down` in between removes.
  await compose(composeFile, ["--profile", "netem", "up", "-d", "--force-recreate", "delay"], 150_000);
  await waitPort(port, 60_000);
  const status = await netemStatus();
  if (!status.includes("netem ready")) throw new Error(`tc netem did not install. ${status.slice(-500)}`);
}

/** One system, start to finish: up and seeded, three loopback runs and the probe, then three runs through the proxy. */
async function measure(system: System): Promise<void> {
  const label = LABEL[system];
  try {
    await phaseStep(
      `${label} up and seed`,
      12 * 60 * 1000,
      (async () => {
        if (system === "convex") await startJwks();
        await compose(composeFile, ["--profile", system, "up", "-d", "--build", ...services(system)], 8 * 60 * 1000);
        await healthy(system);
        await seed(system);
      })(),
    );
  } catch (error) {
    rows.push(missed(label, "loopback", `${error instanceof Error ? error.message : String(error)}\n${await logs(composeFile, system)}`, NOTE[system], VERSION[system]));
    return;
  }
  try {
    rows.push(...(await phaseStep(`${label} loopback`, 8 * 60 * 1000, serviceRuns(system, "loopback", PORTS[system].direct, VERSION[system], NOTE[system]))));
  } catch (error) {
    rows.push(missed(label, "loopback", error, NOTE[system], VERSION[system]));
  }
  try {
    await phaseStep(`netem proxy for ${label}`, 3 * 60 * 1000, proxy(PORTS[system].delayedPort));
    rows.push(
      ...(await phaseStep(`${label} netem`, 16 * 60 * 1000, serviceRuns(system, "netem", PORTS[system].delayed, VERSION[system], `${NOTE[system]} Through the netem proxy.`))),
    );
  } catch (error) {
    rows.push(missed(label, "netem", error, NOTE[system], VERSION[system]));
  }
  await compose(composeFile, ["--profile", "netem", "stop", "delay"], 60_000).catch(() => undefined);
  await compose(composeFile, ["--profile", system, "stop", ...services(system)], 60_000).catch(() => undefined);
}

if (!(await dockerOk())) {
  for (const system of Object.values(LABEL)) rows.push(missed(system, "loopback", new Error("docker info failed"), "No containers were started."));
} else {
  // BENCH_SYSTEMS=triple,triplit runs a subset, for local iterations. CI runs all of them.
  const only = process.env.BENCH_SYSTEMS?.split(",");
  for (const system of ["triple", "convex", "triplit", "instant"] as const) {
    if (!only || only.includes(system)) await measure(system);
  }
  await compose(composeFile, ["down"], 60_000).catch(() => undefined);
}

clearTimeout(watchdog);
flush(rows);
process.exit(0);
