/**
 * One load generator: a slice of the users, each one instance of the built
 * client bundle (sim/dist/client.mjs, stamped by the production build) over
 * its own WebSocket. Clients connect over the ramp, then act on a think-time
 * loop: switch team, open an issue, write, drop offline for a while. Titles
 * they write carry who wrote them and when, so every other client that shows
 * one can time how long it took to arrive. At the check, each client compares
 * everything it shows with what the server answers.
 */

import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ClientApp, View, ViewKind, startClient as StartClient } from "./app/client.ts";
import { CLIENTS, HOT_TEAM, TIMELINE, WORDS, actorOf, membershipsOf, readStamp, rng, stamp, teamId, teamMembers, userId } from "./model.ts";
import { getJson, postJson, waitUntil } from "./net.ts";
import { lightStats, startLightClient } from "./app/light.ts";
import { argsKey } from "../packages/sdk/src/sdk/shared/fnquery.ts";

const QUERY_NAMES: Record<ViewKind, string> = { board: "teamIssues", count: "teamCount", mine: "myIssues", detail: "issueDetail", urgent: "urgent" };

// The production bundle, not the source: queries go out under the hashes the build stamped.
const { startClient } = (await import(new URL("./dist/client.mjs", import.meta.url).href)) as { startClient: typeof StartClient };

// Exit cleanly when the run is stopped, so a CPU profile (--cpu-prof) is written.
process.on("SIGTERM", () => process.exit(0));

const CONDUCTOR = process.env.CONDUCTOR ?? "http://conductor:9000";
const SERVER = process.env.SIM_SERVER ?? "ws://server:8080/api/ws";
// How active people are. A person acts on a tick (1.5-4 s apart, 0.7-2 s for
// a power user) and writes on a tick with chance tick / interval, so these
// are the mean seconds between one person's writes. The defaults are the
// stress profile the simulator was built with: one person in ten writing
// every 2 s, the rest about once a minute. `SIM_ACTIVITY=realistic` has no
// power users and everyone writing about once a minute.
const ACTIVITY = process.env.SIM_ACTIVITY ?? "stress";
const REALISTIC = ACTIVITY === "realistic";
const POWER_SHARE = Number(process.env.SIM_POWER_SHARE || (REALISTIC ? 0 : 0.1));
const WRITE_EVERY_S = Number(process.env.SIM_WRITE_EVERY_S || (REALISTIC ? 60 : 68.75));
const POWER_WRITE_EVERY_S = Number(process.env.SIM_POWER_WRITE_EVERY_S || 2.25);
/** Mean seconds between a person's ticks. */
const TICK_S = 2.75;
const POWER_TICK_S = 1.35;
/** A write on at most three ticks in four, so a tick still reads, switches and goes offline. */
const writeChance = (tick: number, every: number) => Math.min(0.75, tick / every);
// How many people run the SDK client; the rest are lightweight (sim/app/light.ts):
// the same load on the server, without a store each. Only full clients
// measure write-to-visible and are checked against the server.
const FULL = Math.min(CLIENTS, process.env.SIM_FULL_CLIENTS ? Number(process.env.SIM_FULL_CLIENTS) : CLIENTS);
const FULL_EVERY = CLIENTS / Math.max(1, FULL);
/** The first user of each stretch of FULL_EVERY users. */
const isFull = (user: number) => FULL > 0 && Math.floor(user / FULL_EVERY) !== Math.floor((user - 1) / FULL_EVERY);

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
const say = (text: string) => console.log(`gen ${gen} @${phaseNow().toFixed(1)}s: ${text}`);

// ---- measurements -----------------------------------------------------------------------

/** Write-to-visible samples by view: [seconds since start, ms]. */
const visible: Record<ViewKind, [number, number][]> = { board: [], count: [], mine: [], detail: [], urgent: [] };
/** Mutation round trips: [seconds since start, ms]. */
const acks: [number, number][] = [];
const counts = { mutations: 0, mutationErrors: 0, switches: 0, details: 0, offline: 0 };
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

// ---- people ----------------------------------------------------------------------------------

type Person = {
  user: number;
  tag: string;
  app: ClientApp;
  teams: number[];
  team: number;
  power: boolean;
  /** Titles already on screen, per view, so only arrivals are timed. */
  /** Per view on screen: each row's title as last shown. */
  shown: WeakMap<View, Map<string, string>>;
  seq: number;
  random: () => number;
  offline: boolean;
  /** When it last came online: earlier writes reach it as catch-up, not live. */
  onlineSince: number;
};

const members = teamMembers();
const mine = Array.from({ length: CLIENTS }, (_, user) => user).filter((user) => user % gens === gen);
const people: Person[] = [];
let writing = true;
let hot = false;

/** The rows a view shows, as (id, title). */
function rowsOf(view: View): [string, string][] {
  const data = view.data;
  if (data === undefined || data === null || view.kind === "count") return [];
  if (view.kind === "detail") return [[String(view.args.id), (data as { title: string }).title]];
  return (data as { _id: string; title: string }[]).map((row) => [row._id, row.title]);
}

/**
 * A view changed on someone's screen: time each rename it shows. Only a row
 * already on screen whose title changed counts. A row that comes into the
 * list (another row left the top 50, an issue was reassigned to me) shows a
 * title written whenever it was: timed, its age read as a delay of tens of
 * seconds that no write had.
 */
function onUpdate(person: Person, view: View): void {
  const before = person.shown.get(view);
  const now = new Map(rowsOf(view));
  person.shown.set(view, now);
  // The first answer is what was already there, not something arriving.
  if (!before) return;
  for (const [id, title] of now) {
    const was = before.get(id);
    if (was === undefined || was === title) continue;
    const stamped = readStamp(title);
    // A write made while this client was away arrives as catch-up when it
    // reconnects: the storm's recovery measures that, not write-to-visible.
    if (stamped && !stamped.writer.startsWith(person.tag) && stamped.at >= person.onlineSince) sample(visible[view.kind], Date.now() - stamped.at);
  }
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

function openBoard(person: Person, team: number): void {
  person.team = team;
  person.app.openBoard(teamId(team));
}

async function write(person: Person): Promise<void> {
  const rows = person.app.board();
  const roll = person.random();
  const started = Date.now();
  const tag = `${person.tag}s${person.seq++}`;
  const team = hot && person.power && person.teams.includes(HOT_TEAM) ? HOT_TEAM : person.team;
  try {
    counts.mutations++;
    if (roll < 0.1 || rows.length === 0) {
      const priority = person.random() < 0.02 ? 4 : Math.floor(person.random() * 4);
      await settle(person.app.create(teamId(team), userId(person.user), stamp(`${WORDS[person.seq % WORDS.length]} new`, tag), priority));
    } else {
      const target = rows[Math.floor(person.random() * rows.length)]!;
      if (roll < 0.6) {
        await settle(person.app.rename(target._id, stamp(target.title.replace(/ ~.*$/, ""), tag)));
      } else if (roll < 0.85) {
        const statuses = ["open", "blocked", "done"] as const;
        await settle(person.app.setStatus(target._id, statuses[Math.floor(person.random() * 3)]!));
      } else {
        const people = members[person.team] ?? [];
        await settle(person.app.reassign(target._id, userId(people[Math.floor(person.random() * people.length)] ?? person.user)));
      }
    }
    sample(acks, Date.now() - started);
  } catch (error) {
    counts.mutationErrors++;
    const message = error instanceof Error ? error.message.slice(0, 120) : String(error);
    mutationErrors.set(message, (mutationErrors.get(message) ?? 0) + 1);
  }
}

async function act(person: Person): Promise<void> {
  // Offline, or quiet: what each client shows stays put for the check.
  if (person.offline || !writing) return;
  const roll = person.random();
  if (hot && person.teams.includes(HOT_TEAM) && person.team !== HOT_TEAM && roll < 0.3) {
    counts.switches++;
    openBoard(person, HOT_TEAM);
    return;
  }
  if (roll < 0.06 && person.teams.length > 1) {
    counts.switches++;
    openBoard(person, person.teams[Math.floor(person.random() * person.teams.length)]!);
    return;
  }
  if (roll < 0.18) {
    const rows = person.app.board();
    const target = rows[Math.floor(person.random() * rows.length)];
    if (target) {
      counts.details++;
      person.app.openDetail(target._id);
    }
    return;
  }
  if (roll < 0.21) {
    person.app.closeDetail();
    return;
  }
  if (roll < 0.22 && Date.now() < at(TIMELINE.storm) - 15_000) {
    counts.offline++;
    person.offline = true;
    person.app.goOffline();
    await sleep(3000 + person.random() * 7000);
    person.app.goOnline();
    person.onlineSince = Date.now();
    person.offline = false;
    return;
  }
  const chance = person.power ? writeChance(POWER_TICK_S, POWER_WRITE_EVERY_S) : writeChance(TICK_S, WRITE_EVERY_S);
  if (writing && roll > 1 - chance) await write(person);
}

async function loop(person: Person): Promise<void> {
  while (Date.now() < at(TIMELINE.check)) {
    await sleep(person.power ? 700 + person.random() * 1300 : 1500 + person.random() * 2500);
    if (Date.now() >= at(TIMELINE.check)) break;
    await act(person);
  }
}

// ---- the run ------------------------------------------------------------------------------------

const rampMs = TIMELINE.rampEnd * 1000;
await Promise.all(
  mine.map(async (user, slot) => {
    await sleep(at(0) + (slot / mine.length) * rampMs - Date.now());
    const random = rng(user * 31 + 7);
    const teams = membershipsOf(user);
    const person: Person = {
      user,
      tag: `g${gen}u${user}`,
      app: undefined as unknown as ClientApp,
      teams,
      team: teams[0]!,
      power: random() < POWER_SHARE,
      shown: new WeakMap(),
      seq: 0,
      random,
      offline: false,
      onlineSince: Date.now(),
    };
    person.app = isFull(user)
      ? startClient({ url: SERVER, actorId: actorOf(user), onUpdate: (view) => onUpdate(person, view) })
      : startLightClient({ url: SERVER, actorId: actorOf(user) });
    people.push(person);
    openBoard(person, person.team);
    person.app.openMine();
    if (random() < 0.3) person.app.openUrgent();
  }),
);
say(`${people.length} clients connected`);
const loops = people.map((person) => loop(person));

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
  for (const person of people) if (!person.offline) person.app.goOffline();
  await Promise.all(
    people.map(async (person) => {
      await sleep(Math.random() * 1000);
      if (!person.offline) {
        person.app.goOnline();
        person.onlineSince = Date.now();
      }
    }),
  );
  const deadline = dropped + 15_000;
  while (Date.now() < deadline) {
    // A person whose own writes are pending shows them "local" until each is
    // confirmed: that is their writes, not the reconnect. Someone writing all
    // through the recovery never had every view confirmed at one instant.
    const pending = people.filter((person) => !person.offline && person.app.pending === 0 && person.app.views().some((view) => view.status !== "confirmed")).length;
    if (pending === 0) {
      stormRecoveryMs = Date.now() - dropped;
      return;
    }
    stormUnrecovered = pending;
    await sleep(100);
  }
})();

await sleep(at(TIMELINE.quiesce) - Date.now());
writing = false;
say("quiet");
if (lightStats.acks + lightStats.rejects + lightStats.errors + lightStats.results > 0) say(`light: ${JSON.stringify(lightStats)}`);
await sleep(at(TIMELINE.check) - Date.now());
await Promise.all(loops);

// ---- the check: what each client shows, against the server ------------------------------------

const settleBy = Date.now() + 10_000;
const allViews = () => people.flatMap((person) => person.app.views());
while (Date.now() < settleBy && allViews().some((view) => view.status !== "confirmed")) await sleep(100);
say(`${allViews().filter((view) => view.status !== "confirmed").length} views not confirmed after waiting`);

type Mismatch = {
  user: number;
  kind: ViewKind;
  args: Record<string, unknown>;
  status: string;
  error?: string;
  sync: string;
  queued: number;
  cursor: number | undefined;
  sentKey: string;
  lastUpdate: number;
  updates: number;
  shown: string;
  server: string;
};
const check = {
  compared: 0,
  mismatchCount: 0,
  mismatches: [] as Mismatch[],
  notConfirmed: 0,
  stuck: [] as { user: number; kind: ViewKind; args: Record<string, unknown>; status: string; sync: string; queued: number; error: string; cursor: number | undefined; updates: number; shown: string; server?: string }[],
  errors: 0,
};
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );
// A view with no data (an error) has nothing to show: JSON of undefined is undefined.
const clip = (text: string | undefined) => (text === undefined ? "(none)" : text.length > 500 ? `${text.slice(0, 500)}…` : text);
const queue = people.flatMap((person) => person.app.views().map((view) => ({ person, view })));
async function worker(): Promise<void> {
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { person, view } = next;
    let stuck: (typeof check.stuck)[number] | undefined;
    if (view.status !== "confirmed") {
      check.notConfirmed++;
      if (check.stuck.length < 20) {
        stuck = { user: person.user, kind: view.kind, args: view.args, status: view.status, sync: person.app.syncStatus, queued: person.app.queued, error: view.error ?? "", cursor: view.cursor, updates: view.updates, shown: clip(stable(view.data)) };
        check.stuck.push(stuck);
      }
    }
    try {
      const server = await settle(person.app.ask(view));
      if (stuck) stuck.server = clip(stable(server));
      if (view.kind === "count" && stable(view.data) !== stable(server)) {
        const team = (view.args.team as { _id: string })._id;
        console.log(`gen: COUNT ${person.user} ${team} shows ${String(view.data)} server ${String(server)} status ${view.status} run ${view.run} cursor ${view.cursor} updated ${view.updates}x store ${JSON.stringify(person.app.openIssuesHeld(team))}`);
      }
      check.compared++;
      const shown = stable(view.data);
      const truth = stable(server);
      if (shown !== truth) {
        check.mismatchCount++;
        if (check.mismatches.length < 20) {
          check.mismatches.push({
            user: person.user,
            kind: view.kind,
            args: view.args,
            status: view.status,
            ...(view.error ? { error: view.error } : {}),
            sync: person.app.syncStatus,
            queued: person.app.queued,
            cursor: view.cursor,
            sentKey: `${actorOf(person.user)}\u0000${QUERY_NAMES[view.kind]}\u0000${argsKey(view.args)}`,
            lastUpdate: Math.round((view.updatedAt - startAt) / 100) / 10,
            updates: view.updates,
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
    clients: people.length,
    light: people.filter((person) => (person.app as unknown as { light?: boolean }).light).length,
    power: people.filter((person) => person.power).length,
    watches: allViews().length,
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
say(`${people.length} clients, report sent`);
for (const person of people) person.app.goOffline();
// Stay up until the conductor ends the run: a container that exits stops them all.
setInterval(() => {}, 1 << 30);
