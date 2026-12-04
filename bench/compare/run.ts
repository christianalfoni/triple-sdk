/**
 * `pnpm bench:compare`
 *
 * Times triple-sdk in-process. With a Docker daemon (or `--docker`), also
 * starts the compose file and times every service that comes up. A service
 * that does not come up is a row with the error, never a guessed latency.
 */

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compose, dockerOk } from "./docker.ts";
import type { Row } from "./stats.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const composeFile = resolve(here, "docker-compose.yml");

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const wantDocker = process.argv.includes("--docker") || !process.argv.includes("--local");
const tripleSizes = (flag("--triple-sizes") ?? "100,1000,5000").split(",").map(Number);
const dockerSizes = (flag("--sizes") ?? "100,1000").split(",").map(Number);

function runTriple(subscribers: number, frames?: "each" | "once"): Promise<Row> {
  return new Promise((resolveRow) => {
    const child = spawn("pnpm", ["--filter", "triple-sdk", "exec", "tsx", "../../bench/compare/triple.ts"], {
      cwd: repo,
      env: { ...process.env, SIZES: String(subscribers), ...(frames ? { FRAMES: frames } : {}) },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("close", (code) => {
      const line = out
        .split("\n")
        .map((item) => item.trim())
        .filter((item) => item.startsWith("{"))
        .at(-1);
      if (code === 0 && line) {
        resolveRow(JSON.parse(line) as Row);
        return;
      }
      resolveRow({
        system: "triple-sdk",
        subscribers,
        error: (err || out || `exit ${code}`).slice(0, 2500),
        note: "in-process function call, no socket and no Postgres",
      });
    });
  });
}

function markdown(rows: Row[]): string {
  const lines = [
    "## Head-to-head",
    "",
    "Same workload: 20 teams, 25 issues, subscriber `i` on team `i % 20`, watching that team's open issues. One warmup write, then five measured writes. Time to first result is the whole herd. Write latency is the subscribers of the team that was written.",
    "",
    "triple-sdk rows say in-process or websocket. The websocket row is a second process and a real socket. Every other system is a container. Zero and Electric also commit to Postgres. Nothing here is estimated.",
    "",
    "| system | subscribers | TTFR p50 | TTFR p99 | write p50 | write p99 | samples | heap | service | ready |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of rows) {
    if (row.error) {
      lines.push(`| ${row.system} | ${row.subscribers ?? ""} | | | | | | | | error |`);
      continue;
    }
    lines.push(
      `| ${row.system} | ${row.subscribers ?? ""} | ${row.ttfrP50ms ?? ""} ms | ${row.ttfrP99ms ?? ""} ms | ${row.writeP50ms ?? ""} ms | ${row.writeP99ms ?? ""} ms | ${row.samples ?? ""} | ${row.heapMb ?? ""} MB | ${row.serviceMb ?? ""} MB | ${row.ready} |`,
    );
  }
  lines.push("", "### Notes and failures", "");
  for (const row of rows) {
    const head = `**${row.system}${row.subscribers !== undefined ? ` ${row.subscribers}` : ""}**`;
    if (row.version) lines.push(`${head} \`${row.version}\`. ${row.note}`);
    else lines.push(`${head}. ${row.note}`);
    if (row.error) lines.push("", "```", row.error, "```", "");
  }
  return lines.join("\n");
}

const rows: Row[] = [];
for (const size of tripleSizes) rows.push(await runTriple(size));
for (const frames of ["each", "once"] as const) {
  for (const size of [1000, 5000, 10000]) rows.push(await runTriple(size, frames));
}
rows.push(...(await runWebSocket(dockerSizes.includes(5000) ? dockerSizes : [...dockerSizes, 5000])));

function runScript(script: string, env: Record<string, string>, note: string, subscribers?: number): Promise<Row> {
  return new Promise((resolveRow) => {
    const child = spawn("pnpm", ["--filter", "triple-sdk", "exec", "tsx", `../../bench/compare/${script}`], {
      cwd: repo,
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("close", (code) => {
      const line = out
        .split("\n")
        .map((item) => item.trim())
        .filter((item) => item.startsWith("{"))
        .at(-1);
      if (code === 0 && line) {
        resolveRow(JSON.parse(line) as Row);
        return;
      }
      resolveRow({
        system: "triple-sdk websocket",
        subscribers,
        error: (err || out || `exit ${code}`).slice(0, 2500),
        note,
      });
    });
  });
}

async function runWebSocket(sizes: number[]): Promise<Row[]> {
  const server = spawn("pnpm", ["--filter", "triple-sdk", "exec", "tsx", "../../bench/compare/triple-net.ts", "--serve"], {
    cwd: repo,
    env: { ...process.env, PORT: "8788", SUBSCRIBERS: String(Math.max(...sizes)) },
  });
  let ready = "";
  server.stdout.on("data", (chunk: Buffer) => {
    ready += chunk.toString();
  });
  server.stderr.on("data", (chunk: Buffer) => {
    ready += chunk.toString();
  });
  const started = Date.now();
  while (!ready.includes("ready ") && Date.now() - started < 60_000) {
    if (server.exitCode !== null) {
      return sizes.map((subscribers) => ({
        system: "triple-sdk websocket",
        subscribers,
        error: `server exited ${server.exitCode} before ready: ${ready}`,
        note: "Separate process WebSocket.",
      }));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!ready.includes("ready ")) {
    server.kill("SIGTERM");
    return sizes.map((subscribers) => ({
      system: "triple-sdk websocket",
      subscribers,
      error: "WebSocket server did not become ready",
      note: "Separate process WebSocket.",
    }));
  }
  const measured: Row[] = [];
  for (const size of sizes) {
    measured.push(await runScript("triple-net.ts", { SIZES: String(size), PORT: "8788" }, "Separate process WebSocket.", size));
  }
  server.kill("SIGTERM");
  return measured;
}

const docker = await dockerOk();
if (!docker) {
  const reason = wantDocker
    ? "Docker was requested and `docker info` failed, so no container was started and no latency was measured."
    : "`docker info` failed, so no container was started and no latency was measured.";
  for (const system of ["Convex", "Zero", "ElectricSQL", "Triplit"]) {
    for (const subscribers of dockerSizes) {
      rows.push({ system, subscribers, error: reason, note: "Not measured." });
    }
  }
  rows.push({
    system: "InstantDB",
    error:
      "No measurement. Docker Hub returned HTTP 404 for instantlabs/instant on 2026-12-02, and the self-hosting docs describe a multi-service deploy. No container was started.",
    note: "https://www.instantdb.com/docs/self-hosting",
  });
} else {
  try {
    const { measureElectric } = await import("./electric.ts");
    rows.push(...(await measureElectric(composeFile, "http://127.0.0.1:3000", dockerSizes)));
  } catch (error) {
    rows.push({
      system: "ElectricSQL",
      error: error instanceof Error ? error.message : String(error),
      note: "The Electric adapter threw before it could time a herd.",
    });
  }
  try {
    const { measureZero } = await import("./zero.ts");
    rows.push(...(await measureZero(composeFile, dockerSizes)));
  } catch (error) {
    rows.push({
      system: "Zero",
      error: error instanceof Error ? error.message : String(error),
      note: "The Zero adapter threw before it could time a herd.",
    });
  }
  try {
    const { measureConvex } = await import("./convex.ts");
    rows.push(...(await measureConvex(here, composeFile, dockerSizes)));
  } catch (error) {
    rows.push({
      system: "Convex",
      error: error instanceof Error ? error.message : String(error),
      note: "The Convex adapter threw before it could time a herd.",
    });
  }
  try {
    const { measureTriplit } = await import("./triplit.ts");
    rows.push(...(await measureTriplit(composeFile, dockerSizes)));
  } catch (error) {
    rows.push({
      system: "Triplit",
      error: error instanceof Error ? error.message : String(error),
      note: "The Triplit adapter threw before it could time a herd.",
    });
  }
  try {
    const { measureInstant } = await import("./instant.ts");
    rows.push(...(await measureInstant(composeFile, dockerSizes)));
  } catch (error) {
    rows.push({
      system: "InstantDB",
      error: error instanceof Error ? error.message : String(error),
      note: "Official self-host images were requested and the adapter threw.",
    });
  }
  await compose(composeFile, ["down", "-v"]).catch(() => undefined);
}

const summary = markdown(rows);
const outDir = resolve(here, "results");
await mkdir(outDir, { recursive: true });
await writeFile(resolve(outDir, "results.json"), JSON.stringify(rows, null, 2));
await writeFile(resolve(outDir, "summary.md"), summary);
console.log(summary);
