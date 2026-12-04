/**
 * triple-sdk over a real WebSocket.
 *
 *   tsx triple-net.ts --serve     one process, port from PORT (default 8788)
 *   SIZES=100 tsx triple-net.ts   clients in this process, server must already be up
 *
 * The server process is not the client process. Writes are transact frames
 * from a connected member of team 0. Function updates are the shared JSON frame.
 */

import { TripleClient } from "../../packages/sdk/src/sdk/client/index.ts";
import { WebSocketTransport } from "../../packages/sdk/src/sdk/client/transport.ts";
import { listenTripleSockets } from "../../packages/sdk/src/sdk/server/ws.ts";
import { TripleServer } from "../../packages/sdk/src/sdk/server/server.ts";
import { Auth, Issue, Member, PER_TEAM, TEAMS, TeamModel, UserModel, openCount, registry, schema } from "./workload.ts";
import { mb, percentile, round } from "./stats.ts";

const PORT = Number(process.env.PORT ?? 8788);
const URL = process.env.TRIPLE_WS ?? `ws://127.0.0.1:${PORT}/api/ws`;

function seed(server: TripleServer, subscribers: number): void {
  const tx = server.transaction();
  for (let team = 0; team < TEAMS; team++) {
    tx.edit(TeamModel, `team_${team}`).name = `Team ${team}`;
    for (let index = 0; index < PER_TEAM; index++) {
      const issue = tx.edit(Issue, `issue_${team}_${index}`);
      issue.title = `Issue ${team}.${index}`;
      issue.status = "open";
      issue.team = { _id: `team_${team}` };
    }
  }
  for (let index = 0; index < subscribers; index++) {
    const team = index % TEAMS;
    const user = `user_${index}`;
    tx.edit(Auth, `$Auth_${index}`).isAdmin = false;
    tx.edit(UserModel, user).name = user;
    tx.edit(UserModel, user).auth = { _id: `$Auth_${index}` };
    const member = tx.edit(Member, `member_${index}`);
    member.team = { _id: `team_${team}` };
    member.user = { _id: user };
  }
  server.commit(tx);
}

if (process.argv.includes("--serve")) {
  const subscribers = Number(process.env.SUBSCRIBERS ?? 10_000);
  const server = new TripleServer({ schema, queries: registry });
  seed(server, subscribers);
  const listening = await listenTripleSockets(server, PORT);
  process.stdout.write(`ready ${PORT} subscribers=${subscribers}\n`);
  const shutdown = () => {
    void listening.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  const sizes = (process.env.SIZES ?? "100").split(",").map(Number);
  for (const subscribers of sizes) await measure(subscribers);
  process.exit(0);
}

async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return true;
}

async function measure(subscribers: number): Promise<void> {
  const clients: TripleClient[] = [];
  const transports: WebSocketTransport[] = [];
  const heapBefore = process.memoryUsage().heapUsed;
  const rssBefore = process.memoryUsage().rss;
  const first: number[] = [];
  const lives: { data: number | undefined }[] = [];
  try {
    for (let index = 0; index < subscribers; index++) {
      const team = index % TEAMS;
      const transport = new WebSocketTransport(`${URL}?actor=${encodeURIComponent(`$Auth_${index}`)}`);
      transports.push(transport);
      const client = new TripleClient({ schema, transport });
      const started = performance.now();
      client.connect();
      const live = client.watch(openCount, { team: { _id: `team_${team}` } });
      void live.ready.then(() => first.push(performance.now() - started));
      clients.push(client);
      lives.push(live);
    }
    const ready = await until(() => first.length === subscribers, 120_000);
    const team0 = lives.filter((_, index) => index % TEAMS === 0);
    const latencies: number[] = [];
    let updated = 0;
    let status: "open" | "done" = "open";
    const writer = transports[0];
    let serviceMb: number | undefined;
    try {
      const stat = await fetch(`http://127.0.0.1:${PORT}/stat`);
      const body = (await stat.json()) as { rssMb?: number };
      serviceMb = body.rssMb === undefined ? undefined : Number(body.rssMb.toFixed(1));
    } catch {
      serviceMb = undefined;
    }
    for (let run = 0; run < 6; run++) {
      status = status === "open" ? "done" : "open";
      const expected = status === "done" ? PER_TEAM - 1 : PER_TEAM;
      const times = Array.from({ length: team0.length }, () => undefined as number | undefined);
      const started = performance.now();
      const result = await writer!.transact({
        kind: "transact",
        schema: schema.hash,
        mutationId: `write_${run}`,
        operations: [{ op: "set", subject: "issue_0_1", predicate: "issue/status", value: status }],
      });
      if (result.kind === "reject") throw new Error(result.reason);
      const ok = await until(() => {
        let left = 0;
        for (let index = 0; index < team0.length; index++) {
          if (times[index] !== undefined) continue;
          if (team0[index]!.data === expected) times[index] = performance.now() - started;
          else left++;
        }
        return left === 0;
      }, 30_000);
      if (run === 0) continue;
      for (const time of times) if (time !== undefined) latencies.push(time);
      updated += times.filter((time) => time !== undefined).length;
      if (!ok) break;
    }
    console.log(
      JSON.stringify({
        system: "triple-sdk websocket",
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
        serviceMb,
        version: process.version,
        note: "Separate process, WebSocket on 127.0.0.1. Function updates are one JSON frame reused for every socket. Not the in-process row.",
      }),
    );
  } finally {
    for (const client of clients) client.disconnect();
  }
}
