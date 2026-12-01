/**
 * Main (stream every visible fact) against lifted queries (stream the team's
 * board). In-process, memory adapter, no policy — access is not doing the
 * filtering, the sync queries are.
 *
 *   20 teams, 25 issues each. Each client syncs one team.
 *   pnpm --filter triple-sdk lift:bench
 *
 * The script runs under --expose-gc so the heap column is after a collection.
 */

import { TripleServer } from "../sdk/server/server.ts";
import { MemoryStorage } from "../sdk/shared/storage.ts";
import { Schema } from "../sdk/shared/schema.ts";
import { Query, toPayload } from "../sdk/shared/query.ts";
import { Sync, toSyncSubscribe } from "../sdk/shared/sync.ts";
import type { StreamMessage } from "../sdk/shared/protocol.ts";

const Team = Schema.from({ name: Schema.string() });
const Issue = Schema.from({
  title: Schema.string(),
  team: Schema.ref(Team),
  rank: Schema.number(),
});
const schema = Schema.build({ team: Team, issue: Issue });

const TEAMS = 20;
const PER_TEAM = 25;
const WRITES = 8;

function seed(server: TripleServer): void {
  const tx = server.transaction();
  for (let team = 0; team < TEAMS; team++) {
    tx.edit(Team, `team_${team}`).name = `Team ${team}`;
    for (let n = 0; n < PER_TEAM; n++) {
      const id = `issue_${team}_${n}`;
      tx.edit(Issue, id).title = `t${team}.${n}`;
      tx.edit(Issue, id).team = { id: `team_${team}` };
      tx.edit(Issue, id).rank = n;
    }
  }
  server.commit(tx);
}

function heapBytes(): number {
  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  return process.memoryUsage().heapUsed;
}

type Row = {
  clients: number;
  mode: "main" | "lifted";
  connectMs: number;
  heapMb: number;
  writeMs: number;
  cpuMs: number;
  bytes: number;
  messages: number;
  nonempty: number;
  /** Triples a client on team 0 holds after the writes. */
  onTeam: number;
  /** Triples a client on another team holds. Main accumulates the writes; lifted does not. */
  offTeam: number;
};

function measure(mode: "main" | "lifted", clients: number): Row {
  const server = new TripleServer({ schema, storage: new MemoryStorage() });
  seed(server);
  const before = heapBytes();

  const held = new Array<number>(clients).fill(0);
  let bytes = 0;
  let messages = 0;
  let nonempty = 0;
  let counting = false;

  const note = (index: number, message: StreamMessage): void => {
    if (!counting) {
      if (message.kind === "reset") held[index] = message.triples.length;
      return;
    }
    const text = JSON.stringify(message);
    bytes += text.length;
    messages += 1;
    if (message.kind === "delta") {
      if (message.delta.added.length > 0 || message.delta.removed.length > 0) nonempty += 1;
      held[index]! += message.delta.added.length - message.delta.removed.length;
    }
  };

  const started = performance.now();
  const stops: (() => void)[] = [];
  for (let i = 0; i < clients; i++) {
    const team = i % TEAMS;
    const actor = `user_${i}`;
    if (mode === "main") {
      stops.push(server.subscribe(actor, (message) => note(i, message)));
      const board = Query.from(Issue).where("team", { id: `team_${team}` }).select({ title: true, rank: true });
      const result = server.query(
        { kind: "query", schema: server.schemaHash, payload: toPayload(board) },
        actor,
      );
      held[i] = result.triples.length;
    } else {
      const sync = toSyncSubscribe(
        Sync.build({
          board: Query.from(Issue).where("team", { id: `team_${team}` }),
        }),
      );
      stops.push(server.subscribe(actor, (message) => note(i, message), undefined, sync));
    }
  }
  const connectMs = performance.now() - started;
  const heapMb = (heapBytes() - before) / (1024 * 1024);

  counting = true;
  bytes = 0;
  messages = 0;
  nonempty = 0;
  const cpuBefore = process.cpuUsage();
  const writeStarted = performance.now();
  for (let w = 0; w < WRITES; w++) {
    // A new issue on team 0. Replacing a title would not change how many
    // triples anyone holds; an insert shows who actually stored it.
    const tx = server.transaction();
    const id = `issue_0_new${w}`;
    tx.edit(Issue, id).title = `new ${w}`;
    tx.edit(Issue, id).team = { id: "team_0" };
    tx.edit(Issue, id).rank = 100 + w;
    server.commit(tx);
  }
  const writeMs = (performance.now() - writeStarted) / WRITES;
  const cpu = process.cpuUsage(cpuBefore);
  const cpuMs = (cpu.user + cpu.system) / 1000 / WRITES;
  // Unsubscribe sends presence, which is not part of the write.
  counting = false;
  for (const stop of stops) stop();

  return {
    clients,
    mode,
    connectMs,
    heapMb,
    writeMs,
    cpuMs,
    bytes: Math.round(bytes / WRITES),
    messages: messages / WRITES,
    nonempty: nonempty / WRITES,
    onTeam: held[0] ?? 0,
    offTeam: held[1] ?? 0,
  };
}

function fmt(row: Row): string {
  const n = (value: number, digits: number) => value.toFixed(digits).padStart(8);
  return [
    String(row.clients).padStart(6),
    row.mode.padEnd(8),
    `${n(row.connectMs, 0)} ms`,
    `${n(row.heapMb, 1)} MB`,
    `${n(row.writeMs, 2)} ms`,
    `${n(row.cpuMs, 2)} ms`,
    `${n(row.bytes / 1024, 1)} KB`,
    `${n(row.nonempty, 0)} / ${row.messages}`,
    `${n(row.onTeam, 0)} / ${row.offTeam}`,
  ].join("  ");
}

console.log(
  `lifted queries vs main — ${TEAMS} teams × ${PER_TEAM} issues, no policy, memory adapter`,
);
console.log(
  "clients  mode      connect       heap+      write       cpu        wire     nonempty/msgs   triples on-team/off-team",
);
const rows: Row[] = [];
for (const clients of [100, 1000]) {
  for (const mode of ["main", "lifted"] as const) {
    const row = measure(mode, clients);
    rows.push(row);
    console.log(fmt(row));
  }
}

const gc = (globalThis as { gc?: () => void }).gc;
console.log(gc ? "\nheap+ is gc()'d heap after connect, minus heap after seed." : "\nheap+ is without gc().");
console.log(
  "main connect is subscribe plus one query per client. lifted connect is the reset. " +
    "Each write inserts an issue on team 0. nonempty is who got triples; every client still gets a cursor bump. " +
    "on-team/off-team is triples held afterwards.",
);
