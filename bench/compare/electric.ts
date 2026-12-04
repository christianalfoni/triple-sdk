/**
 * Electric 1.8.1 over its HTTP shape API.
 * Each subscriber syncs `issues WHERE team = $1` and counts open rows locally.
 * Live updates use the documented SSE long-lived request.
 */

import { compose, imageDigest, logs, psql, serviceMemory, until, waitHttp } from "./docker.ts";
import { mb, percentile, round, type Row } from "./stats.ts";

const TEAMS = 20;
const PER_TEAM = 25;
const ISSUE = "issue_0_1";

type ShapeMessage = {
  headers?: { control?: string; operation?: "insert" | "update" | "delete" };
  key?: string;
  value?: Record<string, string>;
};

type Shape = {
  handle: string;
  offset: string;
  rows: Map<string, Record<string, string>>;
  live: boolean;
  error?: string;
};

function shapeUrl(base: string, team: string, extra: Record<string, string>): string {
  const params = new URLSearchParams();
  params.set("table", "issues");
  params.set("where", "team = $1");
  params.set("params[1]", team);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `${base}/v1/shape?${params.toString()}`;
}

function apply(rows: Map<string, Record<string, string>>, message: ShapeMessage): void {
  const operation = message.headers?.operation;
  if (!operation || !message.key) return;
  if (operation === "delete") {
    rows.delete(message.key);
    return;
  }
  if (message.value) rows.set(message.key, { ...rows.get(message.key), ...message.value });
}

function openCount(rows: Map<string, Record<string, string>>): number {
  let count = 0;
  for (const row of rows.values()) if (row.status !== "done") count++;
  return count;
}

async function readMessages(response: Response): Promise<ShapeMessage[]> {
  const text = await response.text();
  if (!response.ok) throw new Error(`Electric ${response.status}: ${text.slice(0, 400)}`);
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`Electric response was not a shape log: ${text.slice(0, 400)}`);
  return parsed as ShapeMessage[];
}

async function initialSync(base: string, team: string): Promise<Shape> {
  let offset = "-1";
  let handle = "";
  const rows = new Map<string, Record<string, string>>();
  for (let page = 0; page < 20; page++) {
    const extra: Record<string, string> = { offset };
    if (handle) extra.handle = handle;
    const response = await fetch(shapeUrl(base, team, extra), { signal: AbortSignal.timeout(30_000) });
    handle = response.headers.get("electric-handle") ?? handle;
    const next = response.headers.get("electric-offset") ?? offset;
    const messages = await readMessages(response);
    let done = response.headers.get("electric-up-to-date") !== null;
    for (const message of messages) {
      if (message.headers?.control === "must-refetch") throw new Error("Electric asked for a full refetch");
      if (message.headers?.control === "up-to-date") done = true;
      else apply(rows, message);
    }
    offset = next;
    if (done) {
      if (!handle) throw new Error("Electric initial sync returned no shape handle");
      return { handle, offset, rows, live: false };
    }
  }
  throw new Error("Electric initial sync did not reach up-to-date");
}

function watchLive(base: string, team: string, shape: Shape, signal: AbortSignal): void {
  const url = shapeUrl(base, team, {
    offset: shape.offset,
    handle: shape.handle,
    live: "true",
    live_sse: "true",
  });
  void (async () => {
    const response = await fetch(url, { signal, headers: { accept: "text/event-stream" } });
    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error(`Electric live ${response.status}: ${text.slice(0, 300)}`);
    }
    shape.live = true;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split >= 0) {
        const chunk = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const json = line.slice(5).trim();
          if (!json) continue;
          const message = JSON.parse(json) as ShapeMessage;
          if (message.headers?.control === "must-refetch") throw new Error("Electric live stream asked for a refetch");
          apply(shape.rows, message);
        }
        split = buffer.indexOf("\n\n");
      }
    }
  })().catch((error: unknown) => {
    if (!signal.aborted) shape.error = error instanceof Error ? error.message : String(error);
  });
}

async function seed(file: string): Promise<void> {
  const values: string[] = [];
  for (let team = 0; team < TEAMS; team++) {
    for (let index = 0; index < PER_TEAM; index++) {
      values.push(`('issue_${team}_${index}', 'team_${team}', 'Issue ${team}.${index}', 'open')`);
    }
  }
  await psql(
    file,
    "electric",
    `DROP TABLE IF EXISTS issues;
     CREATE TABLE issues (
       id TEXT PRIMARY KEY,
       team TEXT NOT NULL,
       title TEXT NOT NULL,
       status TEXT NOT NULL
     );
     CREATE INDEX issues_team ON issues (team);
     INSERT INTO issues (id, team, title, status) VALUES ${values.join(",")};`,
  );
}

export async function measureElectric(file: string, base: string, sizes: number[]): Promise<Row[]> {
  const version = await imageDigest("electricsql/electric:1.8.1");
  const note = "HTTP shape + Postgres. ELECTRIC_MAX_CONCURRENT_REQUESTS is {\"initial\":8000,\"existing\":20000}; the image default initial cap is 300. Count is local over the team shape. Live mode is SSE. Not the same process as triple-sdk.";
  try {
    await compose(file, ["up", "-d", "postgres", "electric"]);
    await waitHttp(`${base}/v1/health`, 60_000);
    await seed(file);
  } catch (error) {
    const tail = await logs(file, "electric");
    return sizes.map((subscribers) => ({
      system: "ElectricSQL",
      version,
      subscribers,
      error: `${error instanceof Error ? error.message : String(error)}\n${tail}`.slice(0, 2500),
      note,
    }));
  }

  const rows: Row[] = [];
  const planned = [...sizes];
  for (const subscribers of planned) {
    rows.push(await oneSize(file, base, subscribers, version, note));
    const used = rows.at(-1)?.serviceMb ?? 0;
    const rss = rows.at(-1)?.rssMb ?? 0;
    if (subscribers === 1000 && used > 0 && used < 800 && rss < 800 && !planned.includes(5000) && !rows.at(-1)?.error) {
      planned.push(5000);
    }
  }
  await compose(file, ["stop", "electric"]).catch(() => undefined);
  return rows;
}

async function oneSize(file: string, base: string, subscribers: number, version: string, note: string): Promise<Row> {
  const abort = new AbortController();
  await psql(file, "electric", `UPDATE issues SET status = 'open' WHERE id = '${ISSUE}';`);
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  try {
    const shapes: Shape[] = [];
    const first: number[] = [];
    const jobs: Promise<void>[] = [];
    for (let index = 0; index < subscribers; index++) {
      const team = `team_${index % TEAMS}`;
      const at = performance.now();
      jobs.push(
        initialSync(base, team).then((shape) => {
          shapes[index] = shape;
          if (openCount(shape.rows) === PER_TEAM) first.push(performance.now() - at);
        }),
      );
    }
    await Promise.all(jobs);
    for (let index = 0; index < subscribers; index++) watchLive(base, `team_${index % TEAMS}`, shapes[index]!, abort.signal);
    const ready = first.length === subscribers;
    const team0 = shapes.filter((_, index) => index % TEAMS === 0);
    await until(() => team0.every((shape) => shape.live || shape.error !== undefined), 15_000);
    const memory = await serviceMemory("triple-compare");
    const electricMb = Object.entries(memory).find(([name]) => name.includes("electric"))?.[1];
    const postgresMb = Object.entries(memory).find(([name]) => name.includes("postgres"))?.[1];
    const latencies: number[] = [];
    let updated = 0;
    let status: "open" | "done" = "open";
    for (let run = 0; run < 6; run++) {
      status = status === "open" ? "done" : "open";
      const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
      const times = new Array<number | undefined>(team0.length);
      const at = performance.now();
      await psql(file, "electric", `UPDATE issues SET status = '${status}' WHERE id = '${ISSUE}';`);
      const ok = await until(() => {
        let pending = 0;
        for (let index = 0; index < team0.length; index++) {
          if (times[index] !== undefined) continue;
          if (team0[index]!.error) continue;
          if (openCount(team0[index]!.rows) === expected) times[index] = performance.now() - at;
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
      system: "ElectricSQL",
      version,
      subscribers,
      ready,
      ttfrP50ms: round(percentile(first, 50)),
      ttfrP99ms: round(percentile(first, 99)),
      writeP50ms: round(percentile(latencies, 50)),
      writeP99ms: round(percentile(latencies, 99)),
      samples: latencies.length,
      updated,
      heapMb: mb(process.memoryUsage().heapUsed - heapBefore),
      rssMb: mb(process.memoryUsage().rss - rssBefore),
      serviceMb: electricMb,
      note: postgresMb ? `${note} Postgres container ${postgresMb} MB.` : note,
    };
  } catch (error) {
    return {
      system: "ElectricSQL",
      version,
      subscribers,
      error: error instanceof Error ? error.message : String(error),
      note,
    };
  } finally {
    abort.abort();
  }
}

