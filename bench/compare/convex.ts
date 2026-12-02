/**
 * Convex self-hosted backend. Functions are pushed with the Convex CLI.
 * The default image allows 16 concurrent queries; compose raises that so a
 * herd of subscribers is not rejected by the cap. The digest of the pulled
 * image is recorded because Convex publishes `latest`.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compose, imageDigest, logs, serviceMemory, until, waitHttp } from "./docker.ts";
import { mb, percentile, round, type Row } from "./stats.ts";

const exec = promisify(execFile);
const TEAMS = 20;
const PER_TEAM = 25;

async function deploy(dir: string, file: string): Promise<string> {
  const { stdout } = await exec("docker", ["compose", "-f", file, "exec", "-T", "convex", "./generate_admin_key.sh"], {
    timeout: 30_000,
  });
  const adminKey = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!adminKey) throw new Error(`Convex admin key script returned: ${stdout.slice(0, 400)}`);
  const env = {
    ...process.env,
    CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210",
    CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
  };
  await exec("npx", ["convex", "codegen", "--typecheck", "disable"], {
    cwd: dir,
    env,
    timeout: 120_000,
  });
  await exec("npx", ["convex", "dev", "--once", "--typecheck", "disable", "--tail-logs", "disable"], {
    cwd: dir,
    env,
    timeout: 180_000,
  });
  return adminKey;
}

export async function measureConvex(dir: string, file: string, sizes: number[]): Promise<Row[]> {
  const version = await imageDigest("ghcr.io/convex/convex-backend:latest");
  const note =
    "Self-hosted backend, websocket subscriptions, mutation for the write. Image tag is latest; version is the pulled digest. Concurrent query cap raised from the image default of 16 to 2048. Not the same process as triple-sdk.";
  try {
    await compose(file, ["--profile", "convex", "up", "-d", "convex"]);
    await waitHttp("http://127.0.0.1:3210/version", 90_000);
    await deploy(dir, file);
  } catch (error) {
    const tail = await logs(file, "convex");
    return sizes.map((subscribers) => ({
      system: "Convex",
      version,
      subscribers,
      error: `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500),
      note,
    }));
  }

  const rows: Row[] = [];
  try {
    const { ConvexHttpClient } = await import("convex/browser");
    const { anyApi } = await import("convex/server");
    const http = new ConvexHttpClient("http://127.0.0.1:3210");
    await http.mutation(anyApi.issues.seed, {});
    const planned = [...sizes];
    for (const subscribers of planned) {
      rows.push(await oneSize(subscribers, version, note));
      const used = rows.at(-1)?.serviceMb ?? 0;
      const rss = rows.at(-1)?.rssMb ?? 0;
      if (subscribers === 1000 && used > 0 && used < 800 && rss < 800 && !planned.includes(5000) && !rows.at(-1)?.error) {
        planned.push(5000);
      }
    }
  } catch (error) {
    const tail = await logs(file, "convex");
    const message = `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500);
    for (const subscribers of sizes) {
      if (!rows.some((row) => row.subscribers === subscribers)) {
        rows.push({ system: "Convex", version, subscribers, error: message, note });
      }
    }
  }
  await compose(file, ["--profile", "convex", "stop", "convex"]).catch(() => undefined);
  return rows;
}

async function oneSize(subscribers: number, version: string, note: string): Promise<Row> {
  const { ConvexClient, ConvexHttpClient } = await import("convex/browser");
  const { anyApi } = await import("convex/server");
  const http = new ConvexHttpClient("http://127.0.0.1:3210");
  await http.mutation(anyApi.issues.setStatus, { key: "issue_0_1", status: "open" });
  const clients: InstanceType<typeof ConvexClient>[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const current = Array.from({ length: subscribers }, () => undefined as number | undefined);
  const first = Array.from({ length: subscribers }, () => undefined as number | undefined);
  try {
    for (let index = 0; index < subscribers; index++) {
      const team = `team_${index % TEAMS}`;
      const client = new ConvexClient("http://127.0.0.1:3210");
      const started = performance.now();
      client.onUpdate(anyApi.issues.openCount, { team }, (count: number) => {
        if (typeof count !== "number") return;
        current[index] = count;
        if (count === PER_TEAM && first[index] === undefined) first[index] = performance.now() - started;
      });
      clients.push(client);
    }
    const ready = await until(() => first.every((value) => value !== undefined), 120_000);
    const samples = first.filter((value): value is number => value !== undefined);
    const memory = await serviceMemory("triple-compare-convex");
    const serviceMb = Object.values(memory)[0];
    const team0 = current.map((value, index) => ({ value, index })).filter((entry) => entry.index % TEAMS === 0);
    const latencies: number[] = [];
    let updated = 0;
    let status: "open" | "done" = "open";
    for (let run = 0; run < 6; run++) {
      status = status === "open" ? "done" : "open";
      const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
      const times = new Array<number | undefined>(team0.length);
      const started = performance.now();
      await http.mutation(anyApi.issues.setStatus, { key: "issue_0_1", status });
      const ok = await until(() => {
        let pending = 0;
        for (let index = 0; index < team0.length; index++) {
          if (times[index] !== undefined) continue;
          if (current[team0[index]!.index] === expected) times[index] = performance.now() - started;
          else pending++;
        }
        return pending === 0;
      }, 30_000);
      if (run === 0) continue;
      for (const time of times) if (time !== undefined) latencies.push(time);
      updated += times.filter((time) => time !== undefined).length;
      if (!ok) break;
    }
    return {
      system: "Convex",
      version,
      subscribers,
      ready,
      ttfrP50ms: round(percentile(samples, 50)),
      ttfrP99ms: round(percentile(samples, 99)),
      writeP50ms: round(percentile(latencies, 50)),
      writeP99ms: round(percentile(latencies, 99)),
      samples: latencies.length,
      updated,
      heapMb: mb(process.memoryUsage().heapUsed - heapBefore),
      rssMb: mb(process.memoryUsage().rss - rssBefore),
      serviceMb,
      note,
    };
  } catch (error) {
    return {
      system: "Convex",
      version,
      subscribers,
      error: error instanceof Error ? error.message : String(error),
      note,
    };
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
}
