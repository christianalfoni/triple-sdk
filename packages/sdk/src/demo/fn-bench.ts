/**
 * Function queries vs main's live queries.
 *
 *   pnpm --filter triple-sdk fn:bench
 *
 * 20 owners, 25 issues each. Subscribers are spread evenly, each watching one
 * owner's open issues. No policy, so main pushes every write to every
 * subscriber and each client re-runs; function queries share one execution per
 * (hash, args) and a title write does not wake a function that only read status.
 */

import { TripleClient, takeLiveReruns, type Transport } from "../sdk/client/index.ts";
import { TripleServer } from "../sdk/server/server.ts";
import { Query } from "../sdk/shared/query.ts";
import { defineRegistry, query } from "../sdk/shared/fnquery.ts";
import type { Ref } from "../sdk/shared/types.ts";
import { Issue, User, schema } from "./fn/schema.ts";

const OWNERS = 20;
const PER_OWNER = 25;
const SUBSCRIBERS = [100, 1000];

const openCount = query(async (db, args: { me: Ref }) => {
  const issues = await db.find(Issue, { owner: args.me });
  return issues.filter((issue) => issue.status !== "done").length;
});

const registry = defineRegistry({ [openCount.hash]: openCount });

function seed(server: TripleServer): void {
  const tx = server.transaction();
  for (let owner = 0; owner < OWNERS; owner++) {
    tx.edit(User, `user_${owner}`).name = `User ${owner}`;
    for (let index = 0; index < PER_OWNER; index++) {
      const issue = tx.edit(Issue, `issue_${owner}_${index}`);
      issue.title = `Issue ${owner}.${index}`;
      issue.status = index % 5 === 0 ? "done" : "open";
      issue.owner = { id: `user_${owner}` };
      issue.updatedAt = index;
    }
  }
  server.commit(tx);
}

function setStatus(server: TripleServer, status: string): void {
  const tx = server.transaction();
  tx.edit(Issue, "issue_0_1").status = status;
  server.commit(tx);
}

function setTitle(server: TripleServer, title: string): void {
  const tx = server.transaction();
  tx.edit(Issue, "issue_0_1").title = title;
  server.commit(tx);
}

type Row = {
  subscribers: number;
  system: string;
  write: string;
  reruns: number;
  ms: string;
};

const rows: Row[] = [];

function mainTransport(server: TripleServer, actor: string): Transport {
  return {
    query: async (message) => server.query(message, actor),
    transact: async (message) => server.transact(message, actor),
    broadcast: async () => {},
    deltas: (getSince, onMessage) => {
      const since = getSince();
      return server.subscribe(actor, onMessage, since > 0 ? since : undefined);
    },
  };
}

async function benchMain(subscribers: number): Promise<void> {
  const server = new TripleServer({ schema });
  seed(server);
  const clients: TripleClient[] = [];
  const ready: Promise<void>[] = [];
  for (let index = 0; index < subscribers; index++) {
    const owner = `user_${index % OWNERS}`;
    const client = new TripleClient({ schema, transport: mainTransport(server, `sub_${index}`) });
    client.connect();
    const live = client.watch(
      Query.from(Issue).where("owner", { id: owner }).select({ title: true, status: true }),
    );
    clients.push(client);
    ready.push(live.ready);
  }
  await Promise.all(ready);
  takeLiveReruns();

  setStatus(server, "done");
  const statusReruns = takeLiveReruns();
  setStatus(server, "open");
  takeLiveReruns();

  let open = true;
  const statusMs = await timed(() => {
    open = !open;
    setStatus(server, open ? "open" : "done");
  }, 40);
  takeLiveReruns();

  let titleTick = 0;
  const titleMs = await timed(() => setTitle(server, `renamed ${titleTick++}`), 10);
  const titleReruns = Math.round(takeLiveReruns() / 10);

  rows.push({
    subscribers,
    system: "main",
    write: "status",
    reruns: statusReruns,
    ms: statusMs.toFixed(2),
  });
  rows.push({
    subscribers,
    system: "main",
    write: "title",
    reruns: titleReruns,
    ms: titleMs.toFixed(2),
  });

  for (const client of clients) client.disconnect();
}

async function benchFn(subscribers: number): Promise<void> {
  const server = new TripleServer({ schema, queries: registry });
  seed(server);
  for (let index = 0; index < subscribers; index++) {
    const owner = `user_${index % OWNERS}`;
    const actor = `sub_${index}`;
    await server.functions.watch(
      {
        kind: "fn",
        schema: schema.hash,
        hash: openCount.hash,
        args: { me: { id: owner } },
        watch: true,
      },
      actor,
    );
    server.functions.attach(actor, () => {});
  }

  server.functions.resetStats();
  setStatus(server, "done");
  await server.functions.idle();
  const statusReruns = server.functions.stats.runs;
  setStatus(server, "open");
  await server.functions.idle();

  let open = true;
  const statusMs = await timed(async () => {
    open = !open;
    setStatus(server, open ? "open" : "done");
    await server.functions.idle();
  }, 40);

  server.functions.resetStats();
  let titleTick = 0;
  const titleMs = await timed(async () => {
    setTitle(server, `renamed ${titleTick++}`);
    await server.functions.idle();
  }, 10);
  const titleReruns = server.functions.stats.runs / 10;

  rows.push({
    subscribers,
    system: "function",
    write: "status",
    reruns: statusReruns,
    ms: statusMs.toFixed(2),
  });
  rows.push({
    subscribers,
    system: "function",
    write: "title (status-only query)",
    reruns: titleReruns,
    ms: titleMs.toFixed(2),
  });
}

async function timed(fn: () => void | Promise<void>, writes: number): Promise<number> {
  const start = performance.now();
  for (let index = 0; index < writes; index++) await fn();
  return (performance.now() - start) / writes;
}

console.log(`\nfunction queries vs main — ${OWNERS} owners × ${PER_OWNER} issues, no policy`);
for (const subscribers of SUBSCRIBERS) {
  await benchMain(subscribers);
  await benchFn(subscribers);
}

const header = ["subscribers", "system", "write", "re-runs", "ms / write"];
console.log(`\n| ${header.join(" | ")} |`);
console.log(`| ${header.map(() => "---").join(" | ")} |`);
for (const row of rows) {
  console.log(
    `| ${row.subscribers} | ${row.system} | ${row.write} | ${row.reruns} | ${row.ms || "—"} |`,
  );
}
console.log(
  "\nRe-runs: main counts client rematerialize(); function counts shared server executions.",
);
console.log(
  "A title write re-runs every main query that selects title. The function only read status, so it does not.",
);
