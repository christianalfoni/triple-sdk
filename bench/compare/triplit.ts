/**
 * Triplit server 1.0.50 with the matching npm client.
 * The server image is pinned to the newest tag that has a client release.
 */

import { createHmac } from "node:crypto";
import { compose, imageDigest, logs, serviceMemory, until, waitHttp } from "./docker.ts";
import { mb, percentile, round, type Row } from "./stats.ts";

const TEAMS = 20;
const PER_TEAM = 25;
const SECRET = "bench-compare-triplit-hs256-secret-32b";

function token(): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ "x-triplit-token-type": "secret" })).toString("base64url");
  const signature = createHmac("sha256", SECRET).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

function openCount(results: unknown): number {
  const rows = results instanceof Map ? [...results.values()] : Array.isArray(results) ? results : [];
  let count = 0;
  for (const row of rows) {
    if (row && typeof row === "object" && (row as { status?: string }).status !== "done") count++;
  }
  return count;
}

export async function measureTriplit(file: string, sizes: number[]): Promise<Row[]> {
  const version = await imageDigest("aspencloud/triplit-server:1.0.50");
  const note = "Server 1.0.50 and @triplit/client 1.0.50. HS256 service token. The harness counts open rows. Not the same process as triple-sdk.";
  try {
    await compose(file, ["--profile", "triplit", "up", "-d", "triplit"]);
    await waitHttp("http://127.0.0.1:6543/", 60_000);
  } catch (error) {
    const tail = await logs(file, "triplit");
    return sizes.map((subscribers) => ({
      system: "Triplit",
      version,
      subscribers,
      error: `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500),
      note,
    }));
  }

  const rows: Row[] = [];
  try {
    await seed();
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
    const tail = await logs(file, "triplit");
    const message = `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500);
    for (const subscribers of sizes) {
      if (!rows.some((row) => row.subscribers === subscribers)) {
        rows.push({ system: "Triplit", version, subscribers, error: message, note });
      }
    }
  }
  await compose(file, ["--profile", "triplit", "stop", "triplit"]).catch(() => undefined);
  return rows;
}

async function clientFor(id: string) {
  const { Schema, TriplitClient } = await import("@triplit/client");
  const schema = {
    issues: {
      schema: Schema.Schema({
        id: Schema.String(),
        team: Schema.String(),
        title: Schema.String(),
        status: Schema.String(),
      }),
    },
  };
  return new TriplitClient({
    serverUrl: "http://127.0.0.1:6543",
    token: token(),
    schema,
    storage: "memory",
    clientId: id,
    logLevel: "error",
  });
}

async function seed(): Promise<void> {
  const client = await clientFor("seed");
  for (let team = 0; team < TEAMS; team++) {
    for (let index = 0; index < PER_TEAM; index++) {
      await client.insert("issues", {
        id: `issue_${team}_${index}`,
        team: `team_${team}`,
        title: `Issue ${team}.${index}`,
        status: "open",
      });
    }
  }
}

async function oneSize(subscribers: number, version: string, note: string): Promise<Row> {
  const reset = await clientFor("reset");
  await reset.update("issues", "issue_0_1", { status: "open" });
  const clients = [];
  const stops: (() => void)[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const counts = Array.from({ length: subscribers }, () => -1);
  const first = Array.from({ length: subscribers }, () => undefined as number | undefined);
  const failures: string[] = [];
  try {
    for (let index = 0; index < subscribers; index++) {
      const team = `team_${index % TEAMS}`;
      const client = await clientFor(`user_${index}`);
      const query = client.query("issues").Where("team", "=", team);
      const started = performance.now();
      let remote = false;
      const mark = () => {
        if (remote && counts[index] === PER_TEAM && first[index] === undefined) first[index] = performance.now() - started;
      };
      const stop = client.subscribe(
        query,
        (results: unknown) => {
          counts[index] = openCount(results);
          mark();
        },
        (error: unknown) => {
          failures.push(error instanceof Error ? error.message : String(error));
        },
        {
          onRemoteFulfilled: () => {
            remote = true;
            mark();
          },
        },
      );
      clients.push(client);
      stops.push(stop);
    }
    const ready = await until(() => first.every((value) => value !== undefined), 120_000);
    const samples = first.filter((value): value is number => value !== undefined);
    const memory = await serviceMemory("triple-compare-triplit");
    if (!ready && failures.length > 0) {
      return { system: "Triplit", version, subscribers, ready, error: failures[0], note };
    }
    const writer = await clientFor("writer");
    const latencies: number[] = [];
    let updated = 0;
    let status: "open" | "done" = "open";
    const team0 = Array.from({ length: subscribers }, (_, index) => index).filter((index) => index % TEAMS === 0);
    for (let run = 0; run < 6; run++) {
      status = status === "open" ? "done" : "open";
      const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
      const times = Array.from({ length: team0.length }, () => undefined as number | undefined);
      const started = performance.now();
      await writer.update("issues", "issue_0_1", { status });
      const ok = await until(() => {
        let pending = 0;
        for (let index = 0; index < team0.length; index++) {
          if (times[index] !== undefined) continue;
          if (counts[team0[index]!] === expected) times[index] = performance.now() - started;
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
      system: "Triplit",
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
      serviceMb: Object.values(memory)[0],
      error: failures[0],
      note,
    };
  } catch (error) {
    return {
      system: "Triplit",
      version,
      subscribers,
      error: error instanceof Error ? error.message : String(error),
      note,
    };
  } finally {
    for (const stop of stops) stop();
  }
}
