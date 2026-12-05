/**
 * One load generator: a slice of the users, each a real TripleClient over a
 * WebSocket. Clients connect over the ramp, then act on a think-time loop:
 * switch team, open an issue, write, drop offline for a while. Titles they
 * write carry who wrote them and when, so every other client that sees one
 * can time how long it took to arrive. At the check, each client compares
 * everything it shows with what the server answers.
 */

import { monitorEventLoopDelay } from "node:perf_hooks";
import { TripleClient } from "../packages/sdk/src/sdk/client/index.ts";
import { WebSocketTransport } from "../packages/sdk/src/sdk/client/transport.ts";
import {
  CLIENTS,
  HOT_TEAM,
  TIMELINE,
  WORDS,
  app,
  authId,
  createIssue,
  issueDetail,
  membershipsOf,
  myIssues,
  readStamp,
  reassign,
  renameIssue,
  rng,
  setStatus,
  stamp,
  teamCount,
  teamId,
  teamIssues,
  teamMembers,
  urgent,
  userId,
} from "./model.ts";
import { getJson, postJson, waitUntil } from "./net.ts";

const CONDUCTOR = process.env.CONDUCTOR ?? "http://conductor:9000";
const SERVER = process.env.SIM_SERVER ?? "ws://server:8080/api/ws";
const POWER_SHARE = Number(process.env.SIM_POWER_SHARE ?? 0.1);

/** SIM_TRACE_USER=<n>: log every request, reply and pushed update for that user. */
const TRACE = process.env.SIM_TRACE_USER === undefined ? -1 : Number(process.env.SIM_TRACE_USER);
function traceTransport(transport: WebSocketTransport, user: number): void {
  const brief = (value: unknown) => JSON.stringify(value)?.slice(0, 260);
  const fn = transport.fn.bind(transport);
  transport.fn = async (message) => {
    const t = phaseNow().toFixed(2);
    console.log(`TRACE u${user} ${t} → fn ${message.hash.slice(-8)} ${brief(message.args)} watch=${message.watch} since=${message.since} resume=${message.resume}`);
    try {
      const reply = await fn(message);
      const r = reply as unknown as Record<string, unknown>;
      console.log(`TRACE u${user} ${phaseNow().toFixed(2)} ← fn ${message.hash.slice(-8)} reset=${r.reset} version=${r.version} result=${brief(r.result)} keys=${Object.keys(r).join(",")}`);
      return reply;
    } catch (error) {
      console.log(`TRACE u${user} ${phaseNow().toFixed(2)} ✗ fn ${(error as Error).message}`);
      throw error;
    }
  };
  const unwatch = transport.fnUnwatch.bind(transport);
  transport.fnUnwatch = async (message) => {
    console.log(`TRACE u${user} ${phaseNow().toFixed(2)} → unwatch ${message.hash.slice(-8)} ${brief(message.args)}`);
    return unwatch(message);
  };
  const deltas = transport.deltas.bind(transport);
  transport.deltas = (getSince, onMessage, onStatus) =>
    deltas(
      getSince,
      (message) => {
        const m = message as unknown as Record<string, unknown>;
        if (m.kind === "fn" || m.kind === "hello") console.log(`TRACE u${user} ${phaseNow().toFixed(2)} ⇐ ${m.kind} ${String(m.hash ?? "").slice(-8)} args=${String(m.argsKey ?? "")} reset=${m.reset} v=${m.version} patch=${m.patch !== undefined} result=${brief(m.result)}`);
        onMessage(message);
      },
      (status) => {
        console.log(`TRACE u${user} ${phaseNow().toFixed(2)} status ${status}`);
        onStatus?.(status);
      },
    );
}

/** A rejection nobody handled is an SDK bug: count it and keep the run going. */
const unhandled = new Map<string, number>();
process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message.slice(0, 120) : String(reason).slice(0, 120);
  unhandled.set(message, (unhandled.get(message) ?? 0) + 1);
});

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();

const { index: gen, gens } = await waitUntil(
  async () => {
    const response = await fetch(`${CONDUCTOR}/register`, { method: "POST" });
    return (await response.json()) as { index: number; gens: number };
  },
  (value) => typeof value.index === "number",
);
const plan = await waitUntil(() => getJson<{ startAt?: number }>(`${CONDUCTOR}/plan`), (value) => typeof value.startAt === "number");
const startAt = plan.startAt!;
const at = (seconds: number) => startAt + seconds * 1000;
const phaseNow = () => (Date.now() - startAt) / 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

// ---- measurements -----------------------------------------------------------------------

type Shape = "list" | "count" | "mine" | "detail" | "urgent";
/** Write-to-visible samples: [seconds since start, ms]. */
const visible: Record<Shape, [number, number][]> = { list: [], count: [], mine: [], detail: [], urgent: [] };
/** Mutation round trips: [seconds since start, ms]. */
const acks: [number, number][] = [];
const counts = { mutations: 0, mutationErrors: 0, switches: 0, details: 0, offline: 0, connects: 0 };
const mutationErrors = new Map<string, number>();
const MAX_SAMPLES = 60_000;
function sample(list: [number, number][], ms: number): void {
  if (list.length < MAX_SAMPLES) list.push([Math.round(phaseNow()), Math.round(ms * 10) / 10]);
}
const genLag: [number, number][] = [];
const genRss: [number, number][] = [];
setInterval(() => {
  genLag.push([Math.round(phaseNow()), Math.round(lag.max / 1e5) / 10]);
  genRss.push([Math.round(phaseNow()), Math.round(process.memoryUsage().rss / 1048576)]);
  lag.reset();
}, 1000).unref();

// ---- clients -------------------------------------------------------------------------------

type Watch = {
  shape: Shape;
  query: typeof teamIssues | typeof teamCount | typeof myIssues | typeof issueDetail | typeof urgent;
  args: Record<string, unknown>;
  live: ReturnType<TripleClient["watch"]> & { data?: unknown; status: string; close(): void; subscribe(listener: () => void): () => void };
  primed: boolean;
  stop: () => void;
  /** Seconds since the start when it was opened, and whether the client was connected. */
  openedAt: number;
  openedOnline: boolean;
  updates: number;
};

type Sim = {
  user: number;
  tag: string;
  client: TripleClient;
  teams: number[];
  team: number;
  power: boolean;
  watches: Map<string, Watch>;
  seen: Set<string>;
  seq: number;
  random: () => number;
  online: boolean;
};

const members = teamMembers();
const mine = Array.from({ length: CLIENTS }, (_, user) => user).filter((user) => user % gens === gen);
const sims: Sim[] = [];
let writing = true;
let hot = false;

function titlesOf(shape: Shape, data: unknown): string[] {
  if (data === undefined || data === null) return [];
  if (shape === "count") return [];
  if (shape === "detail") return [(data as { title: string }).title];
  return (data as { title: string }[]).map((row) => row.title);
}

function watch(sim: Sim, key: string, shape: Shape, query: Watch["query"], args: Record<string, unknown>): void {
  sim.watches.get(key)?.stop();
  const live = sim.client.watch(query as never, args as never) as unknown as Watch["live"];
  const entry: Watch = { shape, query, args, live, primed: false, stop: () => {}, openedAt: Math.round(phaseNow() * 10) / 10, openedOnline: sim.client.syncStatus === "live", updates: 0 };
  const onData = () => {
    entry.updates++;
    const data = live.data;
    if (data === undefined) return;
    for (const title of titlesOf(shape, data)) {
      if (sim.seen.has(title)) continue;
      sim.seen.add(title);
      const stamped = readStamp(title);
      // The first answer is what was already there, not something arriving.
      if (!entry.primed || !stamped || stamped.writer.startsWith(sim.tag)) continue;
      sample(visible[shape], Date.now() - stamped.at);
    }
    entry.primed = true;
    if (sim.seen.size > 20_000) sim.seen.clear();
  };
  const unsubscribe = live.subscribe(onData);
  entry.stop = () => {
    unsubscribe();
    live.close();
  };
  sim.watches.set(key, entry);
}

function openBoard(sim: Sim, team: number): void {
  sim.team = team;
  watch(sim, "board", "list", teamIssues, { team: { _id: teamId(team) } });
  watch(sim, "count", "count", teamCount, { team: { _id: teamId(team) } });
}

function boardRows(sim: Sim): { _id: string; title: string }[] {
  const data = sim.watches.get("board")?.live.data;
  return Array.isArray(data) ? (data as { _id: string; title: string }[]) : [];
}

/** A write that has not settled in 15 s counts as failed, so one stuck write cannot hang the run. */
function settle<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("not settled in 15 s")), 15_000);
    promise.then(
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

async function mutate(sim: Sim): Promise<void> {
  const rows = boardRows(sim);
  const roll = sim.random();
  const started = Date.now();
  const tag = `${sim.tag}s${sim.seq++}`;
  const team = hot && sim.power && sim.teams.includes(HOT_TEAM) ? HOT_TEAM : sim.team;
  try {
    counts.mutations++;
    if (roll < 0.1 || rows.length === 0) {
      await settle(sim.client.mutate(createIssue, {
        team: { _id: teamId(team) },
        owner: { _id: userId(sim.user) },
        title: stamp(`${WORDS[sim.seq % WORDS.length]} new`, tag),
        priority: sim.random() < 0.02 ? 4 : Math.floor(sim.random() * 4),
      } as never));
    } else {
      const target = rows[Math.floor(sim.random() * rows.length)]!;
      if (roll < 0.6) {
        await settle(sim.client.mutate(renameIssue, { id: target._id, title: stamp(target.title.replace(/ ~.*$/, ""), tag) }));
      } else if (roll < 0.85) {
        const statuses = ["open", "blocked", "done"] as const;
        await settle(sim.client.mutate(setStatus, { id: target._id, status: statuses[Math.floor(sim.random() * 3)]! }));
      } else {
        const people = members[sim.team] ?? [];
        const owner = people[Math.floor(sim.random() * people.length)] ?? sim.user;
        await settle(sim.client.mutate(reassign, { id: target._id, owner: { _id: userId(owner) } } as never));
      }
    }
    sample(acks, Date.now() - started);
  } catch (error) {
    counts.mutationErrors++;
    const message = error instanceof Error ? error.message.slice(0, 120) : String(error);
    mutationErrors.set(message, (mutationErrors.get(message) ?? 0) + 1);
  }
}

async function act(sim: Sim): Promise<void> {
  const roll = sim.random();
  // Offline, or quiet: what each client watches stays put for the check.
  if (!sim.online || !writing) return;
  if (hot && sim.teams.includes(HOT_TEAM) && sim.team !== HOT_TEAM && roll < 0.3) {
    counts.switches++;
    openBoard(sim, HOT_TEAM);
    return;
  }
  if (roll < 0.06 && sim.teams.length > 1) {
    counts.switches++;
    openBoard(sim, sim.teams[Math.floor(sim.random() * sim.teams.length)]!);
    return;
  }
  if (roll < 0.18) {
    const rows = boardRows(sim);
    const target = rows[Math.floor(sim.random() * rows.length)];
    if (target) {
      counts.details++;
      watch(sim, "detail", "detail", issueDetail, { id: target._id });
    }
    return;
  }
  if (roll < 0.21) {
    sim.watches.get("detail")?.stop();
    sim.watches.delete("detail");
    return;
  }
  if (roll < 0.22 && Date.now() < at(TIMELINE.storm) - 15_000) {
    counts.offline++;
    sim.online = false;
    sim.client.disconnect();
    await sleep(3000 + sim.random() * 7000);
    sim.client.connect();
    counts.connects++;
    sim.online = true;
    return;
  }
  const writeChance = sim.power ? 0.6 : 0.04;
  if (writing && roll > 1 - writeChance) await mutate(sim);
}

async function loop(sim: Sim): Promise<void> {
  while (Date.now() < at(TIMELINE.check)) {
    await sleep(sim.power ? 700 + sim.random() * 1300 : 1500 + sim.random() * 2500);
    if (Date.now() >= at(TIMELINE.check)) break;
    await act(sim);
  }
}

// ---- the run ------------------------------------------------------------------------------------

const rampMs = TIMELINE.rampEnd * 1000;
await Promise.all(
  mine.map(async (user, slot) => {
    await sleep(at(0) + (slot / mine.length) * rampMs - Date.now());
    const random = rng(user * 31 + 7);
    const actor = authId(user);
    const transport = new WebSocketTransport(`${SERVER}?actor=${encodeURIComponent(actor)}`);
    if (TRACE === user) traceTransport(transport, user);
    const client = new TripleClient({ app, transport, auth: actor });
    client.connect();
    counts.connects++;
    const teams = membershipsOf(user);
    const sim: Sim = {
      user,
      tag: `g${gen}u${user}`,
      client,
      teams,
      team: teams[0]!,
      power: random() < POWER_SHARE,
      watches: new Map(),
      seen: new Set(),
      seq: 0,
      random,
      online: true,
    };
    sims.push(sim);
    openBoard(sim, sim.team);
    watch(sim, "mine", "mine", myIssues, {});
    if (random() < 0.3) watch(sim, "urgent", "urgent", urgent, {});
  }),
);

const loops = sims.map((sim) => loop(sim));
const say = (text: string) => console.log(`gen ${gen} @${phaseNow().toFixed(1)}s: ${text}`);
say(`${sims.length} clients connected`);

// The hot team.
void (async () => {
  await sleep(at(TIMELINE.hotStart) - Date.now());
  hot = true;
  await sleep(at(TIMELINE.hotEnd) - Date.now());
  hot = false;
})();

// The storm: every client drops and comes back within a second.
let stormRecoveryMs = -1;
let stormUnrecovered = 0;
void (async () => {
  await sleep(at(TIMELINE.storm) - Date.now());
  const dropped = Date.now();
  for (const sim of sims) if (sim.online) sim.client.disconnect();
  await Promise.all(
    sims.map(async (sim) => {
      await sleep(Math.random() * 1000);
      if (sim.online) {
        sim.client.connect();
        counts.connects++;
      }
    }),
  );
  const deadline = dropped + 15_000;
  while (Date.now() < deadline) {
    const pending = sims.filter((sim) => sim.online && [...sim.watches.values()].some((entry) => entry.live.status !== "confirmed")).length;
    if (pending === 0) {
      stormRecoveryMs = Date.now() - dropped;
      return;
    }
    stormUnrecovered = pending;
    await sleep(100);
  }
})();

// Quiet: no more writes.
await sleep(at(TIMELINE.quiesce) - Date.now());
writing = false;
say("quiet");
await sleep(at(TIMELINE.check) - Date.now());
await Promise.all(loops);
say("loops done; checking");

// ---- the check: what each client shows, against the server ------------------------------------

type Mismatch = {
  user: number;
  shape: Shape;
  args: Record<string, unknown>;
  status: string;
  error?: string;
  sync: string;
  outbox: number;
  shown: string;
  server: string;
};
const check = {
  compared: 0,
  mismatches: [] as Mismatch[],
  mismatchCount: 0,
  notConfirmed: 0,
  stuck: [] as { user: number; shape: Shape; status: string; sync: string; outbox: number; error: string; openedAt: number; openedOnline: boolean; updates: number }[],
  errors: 0,
};
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );
const clip = (text: string) => (text.length > 500 ? `${text.slice(0, 500)}…` : text);
// Give every watch up to 10 s to be confirmed; whatever is not by then is stuck.
const settleBy = Date.now() + 10_000;
const allWatches = () => sims.flatMap((sim) => [...sim.watches.values()]);
while (Date.now() < settleBy && allWatches().some((entry) => entry.live.status !== "confirmed")) await sleep(100);
say(`${allWatches().filter((entry) => entry.live.status !== "confirmed").length} watches not confirmed after waiting`);
const queue = sims.flatMap((sim) => [...sim.watches.values()].map((entry) => ({ sim, entry })));
async function worker(): Promise<void> {
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { sim, entry } = next;
    if (entry.live.status !== "confirmed") {
      check.notConfirmed++;
      if (check.stuck.length < 20) {
        check.stuck.push({
          user: sim.user,
          shape: entry.shape,
          status: entry.live.status,
          sync: sim.client.syncStatus,
          outbox: sim.client.outboxCount,
          error: (entry.live as { error?: Error }).error?.message ?? "",
          openedAt: entry.openedAt,
          openedOnline: entry.openedOnline,
          updates: entry.updates,
        });
      }
    }
    try {
      const server = await settle(sim.client.run(entry.query as never, entry.args as never));
      check.compared++;
      const shown = stable(entry.live.data);
      const truth = stable(server);
      if (shown !== truth) {
        check.mismatchCount++;
        if (check.mismatches.length < 20) {
          const error = (entry.live as { error?: Error }).error?.message;
          check.mismatches.push({
            user: sim.user,
            shape: entry.shape,
            args: entry.args,
            status: entry.live.status,
            ...(error ? { error } : {}),
            sync: sim.client.syncStatus,
            outbox: sim.client.outboxCount,
            shown: clip(shown),
            server: clip(truth),
          });
        }
      }
    } catch {
      check.errors++;
    }
  }
}
await Promise.all(Array.from({ length: 16 }, () => worker()));
say(`checked ${check.compared}, ${check.mismatchCount} differ, ${check.errors} errors`);

await postJson(`${CONDUCTOR}/result`, {
  role: "gen",
  index: gen,
  report: {
    clients: sims.length,
    power: sims.filter((sim) => sim.power).length,
    watches: sims.reduce((sum, sim) => sum + sim.watches.size, 0),
    visible,
    acks,
    counts,
    mutationErrors: Object.fromEntries(mutationErrors),
    unhandled: Object.fromEntries(unhandled),
    storm: { recoveryMs: stormRecoveryMs, unrecovered: stormRecoveryMs < 0 ? stormUnrecovered : 0 },
    check,
    genLag,
    genRss,
  },
});
console.log(`gen ${gen}: ${sims.length} clients, report sent`);
for (const sim of sims) sim.client.disconnect();
// Stay up until the conductor ends the run.
// A pending promise alone does not keep Node alive once the sockets close.
setInterval(() => {}, 1 << 30);
