/**
 * Zero 1.12: zero-cache in Docker, Postgres, and the official client.
 * A query endpoint on the host resolves the named query to ZQL.
 * Writes are SQL updates so the path is commit, replication, then the subscriber.
 */

import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { compose, imageDigest, logs, psql, serviceMemory, sleep, until, waitHttp } from "./docker.ts";
import { mb, percentile, round, type Row } from "./stats.ts";

const exec = promisify(execFile);
const TEAMS = 20;
const PER_TEAM = 25;
const queryLog: string[] = [];

async function queryServer(): Promise<Server> {
  const { handleQueryRequest } = await import("@rocicorp/zero/server");
  const { mustGetQuery } = await import("@rocicorp/zero");
  const { schema, queries } = await import("./zero-schema.mjs");
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        return;
      }
      if (request.method === "POST" && request.url === "/query") {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as unknown;
        const inbound = new Request("http://127.0.0.1:3999/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const result = await handleQueryRequest({
          handler: (name: string, args: unknown) => mustGetQuery(queries, name).fn({ args }),
          schema,
          request: inbound,
          userID: null,
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      queryLog.push(message.slice(0, 500));
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(message);
    }
  });
  await new Promise<void>((resolve) => server.listen(3999, "0.0.0.0", resolve));
  return server;
}

async function seed(file: string): Promise<void> {
  const values: string[] = [];
  for (let team = 0; team < TEAMS; team++) {
    for (let index = 0; index < PER_TEAM; index++) {
      values.push(`('issue_${team}_${index}', 'team_${team}', 'Issue ${team}.${index}', 'open')`);
    }
  }
  await psql(file, "postgres", "SELECT 1 FROM pg_database WHERE datname = 'zero'").catch(() => undefined);
  await psql(file, "postgres", "CREATE DATABASE zero").catch(() => undefined);
  await psql(
    file,
    "zero",
    `CREATE TABLE IF NOT EXISTS issue (
       id TEXT PRIMARY KEY,
       team TEXT NOT NULL,
       title TEXT NOT NULL,
       status TEXT NOT NULL
     );
     TRUNCATE issue;
     INSERT INTO issue (id, team, title, status) VALUES ${values.join(",")};`,
  );
}

async function zeroSeesQueryHost(file: string): Promise<void> {
  const { stdout } = await exec(
    "docker",
    ["compose", "-f", file, "exec", "-T", "zero", "node", "-e", "fetch('http://host.docker.internal:3999/health').then(async (r) => { console.log(r.status); if (!r.ok) process.exit(1); }).catch((e) => { console.error(e); process.exit(1); })"],
    { timeout: 20_000 },
  );
  if (!stdout.includes("200")) throw new Error(`zero-cache could not reach the query host: ${stdout}`);
}

async function deployPermissions(file: string): Promise<void> {
  const schemaPath = fileURLToPath(new URL("./zero-schema.mjs", import.meta.url));
  let last = "permissions were not deployed";
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      await exec(
        process.execPath,
        [
          fileURLToPath(new URL("./node_modules/@rocicorp/zero/out/zero/src/deploy-permissions.js", import.meta.url)),
          "--schema-path",
          schemaPath,
          "--upstream-db",
          "postgresql://postgres:password@127.0.0.1:54321/zero",
        ],
        { timeout: 30_000, cwd: fileURLToPath(new URL(".", import.meta.url)) },
      );
      return;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      last = `${error instanceof Error ? error.message : String(error)}\n${stderr}`.slice(-800);
    }
    await sleep(2_000);
  }
  throw new Error(last.slice(0, 1500));
}

export async function measureZero(file: string, sizes: number[]): Promise<Row[]> {
  const version = `rocicorp/zero:1.12.0 (${await imageDigest("rocicorp/zero:1.12.0")}) + @rocicorp/zero@1.12.0`;
  const note =
    "zero-cache container, Postgres logical replication, official client with one user id per subscriber. The harness counts open rows. Not the same process as triple-sdk.";
  let server: Server | undefined;
  try {
    await psql(file, "postgres", "CREATE DATABASE zero").catch(() => undefined);
    await psql(
      file,
      "zero",
      `CREATE TABLE IF NOT EXISTS issue (
         id TEXT PRIMARY KEY,
         team TEXT NOT NULL,
         title TEXT NOT NULL,
         status TEXT NOT NULL
       );`,
    );
    await seed(file);
    server = await queryServer();
    await compose(file, ["--profile", "zero", "up", "-d", "zero"]);
    await waitHttp("http://127.0.0.1:4848/keepalive", 180_000);
    await zeroSeesQueryHost(file);
    await deployPermissions(file);
    await sleep(5_000);
  } catch (error) {
    const tail = await logs(file, "zero");
    server?.close();
    return sizes.map((subscribers) => ({
      system: "Zero",
      version,
      subscribers,
      error: `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500),
      note,
    }));
  }

  const rows: Row[] = [];
  try {
    const probe = await oneSize(1, version, note, true);
    if (probe.error || !probe.ready) {
      const tail = await logs(file, "zero");
      return sizes.map((subscribers) => ({
        system: "Zero",
        version,
        subscribers,
        error: `A single subscriber never saw 25 open issues. ${probe.error ?? "timed out"}\nquery: ${queryLog.join(" | ") || "no query error"}\n${tail}`.slice(0, 2500),
        note,
      }));
    }
    const planned = [...sizes];
    for (const subscribers of planned) {
      rows.push(await oneSize(subscribers, version, note, false));
      const used = rows.at(-1)?.serviceMb ?? 0;
      const rss = rows.at(-1)?.rssMb ?? 0;
      if (subscribers === 1000 && used > 0 && used < 800 && rss < 800 && !planned.includes(5000) && !rows.at(-1)?.error) {
        planned.push(5000);
      }
    }
  } catch (error) {
    const tail = await logs(file, "zero");
    const message = `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500);
    for (const subscribers of sizes) {
      if (!rows.some((row) => row.subscribers === subscribers)) rows.push({ system: "Zero", version, subscribers, error: message, note });
    }
  } finally {
    server?.close();
    await compose(file, ["--profile", "zero", "stop", "zero"]).catch(() => undefined);
  }
  return rows;
}

async function oneSize(subscribers: number, version: string, note: string, probe: boolean): Promise<Row> {
  const { Zero } = await import("@rocicorp/zero");
  const { schema, queries } = await import("./zero-schema.mjs");
  type Client = InstanceType<typeof Zero>;
  await psql(
    fileURLToPath(new URL("./docker-compose.yml", import.meta.url)),
    "zero",
    "UPDATE issue SET status = 'open' WHERE id = 'issue_0_1';",
  );
  const clients: Client[] = [];
  const views: { destroy(): void }[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const counts = Array.from({ length: subscribers }, () => -1);
  const first = Array.from({ length: subscribers }, () => undefined as number | undefined);
  let lastState = "";
  let lastType = "";
  try {
    for (let index = 0; index < subscribers; index++) {
      const team = `team_${index % TEAMS}`;
      const zero = new Zero({
        schema,
        userID: `user_${index}`,
        cacheURL: "http://127.0.0.1:4848",
        kvStore: "mem",
        logLevel: "error",
      });
      const connection = zero as unknown as { connection?: { state?: { subscribe?: (fn: (state: { name?: string }) => void) => void } } };
      connection.connection?.state?.subscribe?.((state) => {
        lastState = state.name ?? "";
      });
      const started = performance.now();
      const view = zero.materialize(queries.issues.open({ team }));
      view.addListener((data: unknown, resultType: string) => {
        const count = Array.isArray(data) ? data.length : -1;
        counts[index] = count;
        lastType = resultType;
        if (resultType === "complete" && count === PER_TEAM && first[index] === undefined) {
          first[index] = performance.now() - started;
        }
      });
      clients.push(zero);
      views.push(view);
    }
    const ready = await until(() => first.every((value) => value !== undefined), probe ? 90_000 : 120_000);
    if (probe) {
      return {
        system: "Zero",
        version,
        subscribers,
        ready,
        error: ready ? undefined : `probe did not reach a complete result of 25 (count ${counts[0]}, ${lastType || "no result"}, connection ${lastState || "unknown"})`,
        note,
      };
    }
    const samples = first.filter((value): value is number => value !== undefined);
    const memory = await serviceMemory("triple-compare-zero");
    const latencies: number[] = [];
    let updated = 0;
    let status: "open" | "done" = "open";
    const team0 = Array.from({ length: subscribers }, (_, index) => index).filter((index) => index % TEAMS === 0);
    for (let run = 0; run < 6; run++) {
      status = status === "open" ? "done" : "open";
      const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
      const times = new Array<number | undefined>(team0.length);
      const started = performance.now();
      await psql(
        fileURLToPath(new URL("./docker-compose.yml", import.meta.url)),
        "zero",
        `UPDATE issue SET status = '${status}' WHERE id = 'issue_0_1';`,
      );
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
      system: "Zero",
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
      note,
    };
  } catch (error) {
    return {
      system: "Zero",
      version,
      subscribers,
      error: error instanceof Error ? error.message : String(error),
      note,
    };
  } finally {
    for (const view of views) view.destroy();
    await Promise.all(clients.map((client) => client.close()));
  }
}
