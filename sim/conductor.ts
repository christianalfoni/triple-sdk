/**
 * Runs the simulation: hands each load generator its number, sets one start
 * time once the server and every generator are ready, collects their
 * reports, and writes results/report.md and results/report.json. Exits 0
 * when every check passes, 1 otherwise; the whole run stops with it.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { CLIENTS, ISSUES, TEAMS, TIMELINE } from "./model.ts";

const GENS = Number(process.env.SIM_GENS ?? 4);
const OUT = process.env.SIM_RESULTS ?? "/results";
const LIMITS = {
  /** Any shared run that differs from a fresh run for one of its callers fails the run. */
  auditMismatches: 0,
  /** Any client showing something other than the server's answer at the check fails it. */
  checkMismatches: 0,
  /** The longest the server's event loop may stall. */
  stallMs: Number(process.env.SIM_MAX_STALL_MS ?? 250),
  /** Write-to-visible p99 on the team board. */
  listP99Ms: Number(process.env.SIM_MAX_LIST_P99_MS ?? 500),
  /** Every client's watches confirmed again this soon after the storm. */
  stormMs: Number(process.env.SIM_MAX_STORM_MS ?? 10_000),
};

let next = 0;
let serverReady = false;
let startAt: number | undefined;
let serverReport: ServerReport | undefined;
const genReports = new Map<number, GenReport>();

type Series = [number, number][];
type ServerReport = {
  seedMs: number;
  commitsTotal: number;
  stats: { runs: number; matched: number; delivered: number; bytes: number; failed?: number; skipped?: number; forced?: number };
  phases?: Record<string, number>;
  byQuery?: Record<string, { woke: number; reruns: number; ms: number; changed: number; sent?: number; sentBytes?: number; whole?: number }>;
  unhandled?: Record<string, number>;
  sharing: { watches: number; runs: number; groups: number; twins: number; alike: number };
  churn: { joined: number; left: number };
  gc: { pauses: number; longestMs: number };
  stalls: { at: number; ms: number }[];
  blocks: { at: number; name: string; ms: number; cpuMs?: number }[];
  seconds: {
    t: number;
    lagMax: number;
    lagP99: number;
    cpuPct: number;
    rssMb: number;
    commits: number;
    runs: number;
    delivered: number;
    /** Updates sent that second, one per person per update. */
    pushed?: number;
    bytes: number;
    sharing: { watches: number; runs: number; groups: number; twins: number; alike: number };
  }[];
  finalAudit?: { orphanCount: number; strandedCount: number };
  audit: { checked: number; skipped: number; mismatches: { execution: string; hash: string; args: unknown; actorId: string; problem: string; shared: string; fresh: string }[] };
};
type GenReport = {
  clients: number;
  light?: number;
  power: number;
  watches: number;
  visible: Record<string, Series>;
  acks: Series;
  counts: Record<string, number>;
  mutationErrors: Record<string, number>;
  unhandled?: Record<string, number>;
  storm: { recoveryMs: number; unrecovered: number };
  check: { compared: number; mismatchCount: number; notConfirmed: number; errors: number; mismatches: unknown[] };
  genLag: Series;
  genRss?: Series;
};

const http = createServer((request, response) => {
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (request.method === "POST" && request.url === "/register") return reply(200, { index: next++, gens: GENS });
    if (request.method === "POST" && request.url === "/ready") {
      serverReady = true;
      return reply(200, {});
    }
    if (request.url === "/plan") {
      if (startAt === undefined && serverReady && next >= GENS) {
        startAt = Date.now() + 3000;
        console.log(`conductor: ${GENS} generators and the server are ready; starting`);
        setTimeout(() => finish("timed out waiting for reports"), (TIMELINE.end + 180) * 1000 + 3000).unref();
      }
      return reply(200, startAt === undefined ? {} : { startAt });
    }
    if (request.method === "POST" && request.url === "/result") {
      const message = JSON.parse(body) as { role: string; index?: number; report: unknown };
      if (message.role === "server") serverReport = message.report as ServerReport;
      else genReports.set(message.index!, message.report as GenReport);
      reply(200, {});
      if (serverReport && genReports.size >= GENS) finish();
      return;
    }
    reply(404, {});
  });
});
http.listen(9000, () => console.log(`conductor: waiting for the server and ${GENS} generators`));

// ---- the report ----------------------------------------------------------------------------

function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}
const ms = (value: number) => (Number.isFinite(value) ? `${Math.round(value)} ms` : "–");
const PHASES: [string, number, number][] = [
  ["ramp", 0, TIMELINE.rampEnd],
  ["steady", TIMELINE.rampEnd, TIMELINE.churnStart],
  ["churn", TIMELINE.churnStart, TIMELINE.churnEnd],
  ["hot team", TIMELINE.hotStart, TIMELINE.hotEnd],
  ["storm", TIMELINE.storm, TIMELINE.storm + 10],
  ["after", TIMELINE.storm + 10, TIMELINE.quiesce],
];

const activityWindows: [string, number, number][] = [
  ["steady", TIMELINE.rampEnd, TIMELINE.churnStart],
  ["all writing", TIMELINE.rampEnd, TIMELINE.quiesce],
];

/** Writes, updates pushed and re-runs per second over a window, from the server's seconds. */
function activityIn(from: number, to: number): { writes: number; pushed: number; viewers: number; reruns: number } {
  const secs = serverReport?.seconds.filter((second) => second.t >= from && second.t < to) ?? [];
  const sum = (pick: (second: ServerReport["seconds"][number]) => number) => secs.reduce((total, second) => total + pick(second), 0);
  const span = Math.max(1, secs.length);
  const writes = sum((second) => second.commits);
  const pushed = sum((second) => second.pushed ?? 0);
  return { writes: writes / span, pushed: pushed / span, viewers: writes > 0 ? pushed / writes : 0, reruns: sum((second) => second.runs) / span };
}

function finish(problem?: string): void {
  const gens = [...genReports.values()];
  const server = serverReport;
  const lines: string[] = [];
  const verdicts: { check: string; value: string; limit: string; pass: boolean }[] = [];
  const merge = (pick: (report: GenReport) => Series) => gens.flatMap(pick);
  const shapes = ["board", "count", "mine", "detail", "urgent"];

  lines.push(`# Simulation report`, "");
  lines.push(`${new Date().toISOString()} · ${CLIENTS} clients in ${GENS} generators · ${TEAMS} teams · ${ISSUES} issues · ${TIMELINE.end} s`, "");
  const env = (name: string) => process.env[name] || "default";
  lines.push(`Activity profile: ${process.env.SIM_ACTIVITY ?? "stress"} (write every ${env("SIM_WRITE_EVERY_S")} s, power users ${env("SIM_POWER_SHARE")} writing every ${env("SIM_POWER_WRITE_EVERY_S")} s).`, "");
  if (problem) lines.push(`**Incomplete: ${problem}.** Reports received: server ${server ? "yes" : "no"}, generators ${genReports.size}/${GENS}.`, "");

  // Verdicts.
  const auditMismatches = server?.audit.mismatches.length ?? NaN;
  verdicts.push({ check: "shared runs match a fresh run (audit)", value: `${auditMismatches} mismatches in ${server?.audit.checked ?? 0} checked`, limit: "0", pass: auditMismatches === 0 && (server?.audit.checked ?? 0) > 0 });
  const checkMismatches = gens.reduce((sum, report) => sum + report.check.mismatchCount, 0);
  const compared = gens.reduce((sum, report) => sum + report.check.compared, 0);
  verdicts.push({ check: "clients show the server's answer (final check)", value: `${checkMismatches} of ${compared}`, limit: "0", pass: checkMismatches === 0 && compared > 0 && gens.length === GENS });
  const orphans = server?.finalAudit?.orphanCount ?? NaN;
  const stranded = server?.finalAudit?.strandedCount ?? NaN;
  verdicts.push({ check: "every watch on a run, every run's people watching it", value: `${orphans} watches without a run, ${stranded} people on runs they do not watch`, limit: "0", pass: orphans === 0 && stranded === 0 });
  // From the start on: the seed and start-up are not the run.
  // To 5 s after writes stop: then the server audits every run from scratch
  // (the simulator checking itself, not load).
  const stallEnd = startAt === undefined ? Infinity : startAt + (TIMELINE.quiesce + 5) * 1000;
  const longestStall = Math.max(0, ...(server?.stalls.filter((stall) => (startAt === undefined || stall.at >= startAt) && stall.at < stallEnd).map((stall) => stall.ms) ?? []), ...(server?.seconds.filter((second) => second.t >= 0 && second.t < TIMELINE.quiesce + 5).map((second) => second.lagMax) ?? []));
  verdicts.push({ check: "longest server stall", value: ms(longestStall), limit: `< ${LIMITS.stallMs} ms`, pass: server !== undefined && longestStall < LIMITS.stallMs });
  const listP99 = percentile(merge((report) => report.visible.board ?? []).map(([, value]) => value), 99);
  verdicts.push({ check: "write-to-visible p99, team board", value: ms(listP99), limit: `< ${LIMITS.listP99Ms} ms`, pass: listP99 < LIMITS.listP99Ms });
  const storm = Math.max(...gens.map((report) => (report.storm.recoveryMs < 0 ? Infinity : report.storm.recoveryMs)));
  verdicts.push({ check: "every watch confirmed after the storm", value: Number.isFinite(storm) ? ms(storm) : "not recovered", limit: `< ${LIMITS.stormMs} ms`, pass: storm < LIMITS.stormMs });
  const unhandledTotal = gens.reduce((sum, report) => sum + Object.values(report.unhandled ?? {}).reduce((a, b) => a + b, 0), 0);
  verdicts.push({ check: "no unhandled rejections in clients", value: String(unhandledTotal), limit: "0", pass: unhandledTotal === 0 });
  const serverUnhandled = Object.values(server?.unhandled ?? {}).reduce((a, b) => a + b, 0);
  verdicts.push({ check: "no unhandled rejections on the server", value: String(serverUnhandled), limit: "0", pass: server !== undefined && serverUnhandled === 0 });
  verdicts.push({ check: "re-runs that failed (time or read budget)", value: String(server?.stats.failed ?? 0), limit: "0", pass: (server?.stats.failed ?? 0) === 0 });
  const pass = !problem && verdicts.every((verdict) => verdict.pass);
  lines.push(`## ${pass ? "Pass" : "Fail"}`, "", "| check | value | limit | |", "| --- | --- | --- | --- |");
  for (const verdict of verdicts) lines.push(`| ${verdict.check} | ${verdict.value} | ${verdict.limit} | ${verdict.pass ? "ok" : "**fail**"} |`);
  lines.push("");

  // Activity: what the server sustained, in the units a product's load is
  // known in, not people (how active people are is the product's to know).
  lines.push("## Activity", "", "| window | writes/s | updates pushed/s | viewers per write | query re-runs/s |", "| --- | ---: | ---: | ---: | ---: |");
  for (const [name, from, to] of activityWindows) {
    const value = activityIn(from, to);
    lines.push(`| ${name} (${from}–${to} s) | ${value.writes.toFixed(0)} | ${value.pushed.toFixed(0)} | ${value.viewers.toFixed(1)} | ${value.reruns.toFixed(0)} |`);
  }
  lines.push("");

  // Latency.
  lines.push("## Write to visible", "", "From the moment a client sent a write to the moment another client's watch showed it.", "");
  lines.push("| watch | n | p50 | p95 | p99 | max |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const shape of shapes) {
    const values = merge((report) => report.visible[shape] ?? []).map(([, value]) => value);
    if (values.length === 0) continue;
    lines.push(`| ${shape} | ${values.length} | ${ms(percentile(values, 50))} | ${ms(percentile(values, 95))} | ${ms(percentile(values, 99))} | ${ms(values.reduce((a, b) => Math.max(a, b), 0))} |`);
  }
  const ackValues = merge((report) => report.acks).map(([, value]) => value);
  lines.push("", `Mutation round trip (sent to confirmed): p50 ${ms(percentile(ackValues, 50))}, p99 ${ms(percentile(ackValues, 99))}, n ${ackValues.length}.`, "");

  // By phase.
  lines.push("## By phase", "", "| phase | seconds | board p99 | server lag max | commits/s | re-runs/s | watches per run |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |");
  const list = merge((report) => report.visible.board ?? []);
  for (const [name, from, to] of PHASES) {
    const inPhase = list.filter(([t]) => t >= from && t < to).map(([, value]) => value);
    const secs = server?.seconds.filter((second) => second.t >= from && second.t < to) ?? [];
    const avg = (pick: (second: ServerReport["seconds"][number]) => number) => (secs.length ? secs.reduce((sum, second) => sum + pick(second), 0) / secs.length : NaN);
    const lagMax = secs.length ? Math.max(...secs.map((second) => second.lagMax)) : NaN;
    const ratio = avg((second) => (second.sharing.runs ? second.sharing.watches / second.sharing.runs : 0));
    lines.push(`| ${name} | ${from}–${to} | ${ms(percentile(inPhase, 99))} | ${ms(lagMax)} | ${avg((second) => second.commits).toFixed(0)} | ${avg((second) => second.runs).toFixed(0)} | ${ratio.toFixed(1)} |`);
  }
  lines.push("");

  // Server.
  if (server) {
    const cpu = server.seconds.map((second) => second.cpuPct);
    const rss = server.seconds.map((second) => second.rssMb);
    lines.push("## Server", "");
    lines.push(`Seed ${ms(server.seedMs)}. ${server.commitsTotal} commits in all. CPU average ${(cpu.reduce((a, b) => a + b, 0) / Math.max(1, cpu.length)).toFixed(0)}%, peak ${Math.max(0, ...cpu).toFixed(0)}%. Memory peak ${Math.max(0, ...rss).toFixed(0)} MB.`);
    for (const [message, count] of Object.entries(server.unhandled ?? {})) lines.push(`- unhandled on the server, ${count}×: ${message}`);
    lines.push(`Garbage collection: ${server.gc.pauses} pauses, longest ${ms(server.gc.longestMs)}. Stalls over 50 ms: ${server.stalls.length}. Membership churn: ${server.churn.joined} joins, ${server.churn.left} leaves.`, "");
    const byName = new Map<string, { count: number; max: number; total: number }>();
    for (const block of server.blocks) {
      const entry = byName.get(block.name) ?? { count: 0, max: 0, total: 0 };
      entry.count++;
      entry.max = Math.max(entry.max, block.ms);
      entry.total += block.ms;
      byName.set(block.name, entry);
    }
    if (byName.size > 0) {
      lines.push("Blocks of 20 ms or more on the event loop, by what they were:", "", "| block | count | longest | total |", "| --- | ---: | ---: | ---: |");
      for (const [name, entry] of [...byName].sort((a, b) => b[1].max - a[1].max)) lines.push(`| ${name} | ${entry.count} | ${ms(entry.max)} | ${ms(entry.total)} |`);
      lines.push("");
    }
    if (server.stalls.length > 0) {
      lines.push("The longest stalls, with the blocks that ended inside them:", "");
      for (const stall of [...server.stalls].sort((a, b) => b.ms - a.ms).slice(0, 8)) {
        const t = startAt ? ((stall.at - startAt) / 1000).toFixed(1) : "?";
        const inside = server.blocks.filter((block) => block.at <= stall.at && block.at >= stall.at - stall.ms - 5).map((block) => `${block.name} ${Math.round(block.ms)}${block.cpuMs === undefined ? "" : ` (cpu ${Math.round(block.cpuMs)})`}`);
        lines.push(`- ${ms(stall.ms)} at ${t} s: ${inside.length ? inside.join(", ") : "no block of 20 ms recorded"}`);
      }
      lines.push("");
    }

    // Phases.
    const phases = server.phases ?? {};
    const names = Object.keys(phases).filter((key) => key.endsWith("N")).map((key) => key.slice(0, -1));
    if (names.length > 0) {
      lines.push("Where server time went, by phase (ms; `waitUpdate` and `waitFirst` are re-runs and first runs waiting for their turn):", "", "| phase | n | p50 | p99 | max |", "| --- | ---: | ---: | ---: | ---: |");
      for (const name of names.sort()) lines.push(`| ${name} | ${phases[`${name}N`]} | ${phases[`${name}P50`]} | ${phases[`${name}P99`]} | ${phases[`${name}Max`]} |`);
      lines.push("");
    }

    const byQuery = Object.entries(server.byQuery ?? {});
    if (byQuery.length > 0) {
      lines.push("Re-runs after writes, by query:", "", "| query | re-runs | changed | total ms | ms each | updates sent | of them whole | MB sent | KB each |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const [name, entry] of byQuery.sort((a, b) => b[1].ms - a[1].ms)) {
        const sent = entry.sent ?? 0;
        const bytes = entry.sentBytes ?? 0;
        lines.push(`| ${name} | ${entry.reruns} | ${entry.changed} | ${Math.round(entry.ms)} | ${(entry.ms / Math.max(1, entry.reruns)).toFixed(1)} | ${sent} | ${entry.whole ?? 0} | ${(bytes / 1e6).toFixed(1)} | ${(bytes / Math.max(1, sent) / 1024).toFixed(1)} |`);
      }
      lines.push("");
    }

    // Sharing.
    const peak = [...server.seconds].sort((a, b) => b.sharing.watches - a.sharing.watches)[0];
    lines.push("## Sharing", "");
    if (peak) {
      lines.push(`At the peak, ${peak.sharing.watches} watches were served by ${peak.sharing.runs} runs over ${peak.sharing.groups} distinct (query, args): ${(peak.sharing.watches / Math.max(1, peak.sharing.runs)).toFixed(1)} watches per run.`);
    }
    const twins = Math.max(0, ...server.seconds.map((second) => second.sharing.twins));
    const alike = Math.max(0, ...server.seconds.map((second) => second.sharing.alike));
    lines.push(`Twins (a run that asked and answered the same as another, which should not exist): at most ${twins} at once. Groups where two runs not asking "who I am" held the same result (a question asked that may not have been needed): at most ${alike} at once.`, "");
    lines.push(`Audit: ${server.audit.checked} shared runs recomputed from scratch for one of their callers, ${server.audit.skipped} skipped mid-update, ${server.audit.mismatches.length} mismatches.`, "");
    for (const mismatch of server.audit.mismatches.slice(0, 5)) {
      lines.push("```", `${mismatch.problem}: ${mismatch.hash.slice(0, 8)} ${JSON.stringify(mismatch.args)} for ${mismatch.actorId}`, `shared: ${mismatch.shared}`, `fresh:  ${mismatch.fresh}`, "```");
    }
  }

  // Clients.
  lines.push("## Clients", "");
  const total = (key: string) => gens.reduce((sum, report) => sum + (report.counts[key] ?? 0), 0);
  lines.push(`${gens.reduce((sum, report) => sum + report.clients, 0)} clients (${gens.reduce((sum, report) => sum + (report.light ?? 0), 0)} of them lightweight, ${gens.reduce((sum, report) => sum + report.power, 0)} power users), ${gens.reduce((sum, report) => sum + report.watches, 0)} watches at the end. ${total("mutations")} mutations, ${total("mutationErrors")} failed. ${total("switches")} team switches, ${total("details")} issues opened, ${total("offline")} trips offline, ${total("connects")} connects.`);
  const errors = new Map<string, number>();
  for (const report of gens) for (const [message, count] of Object.entries(report.mutationErrors)) errors.set(message, (errors.get(message) ?? 0) + count);
  for (const [message, count] of errors) lines.push(`- ${count}× ${message}`);
  const unhandled = new Map<string, number>();
  for (const report of gens) for (const [message, count] of Object.entries(report.unhandled ?? {})) unhandled.set(message, (unhandled.get(message) ?? 0) + count);
  if (unhandled.size > 0) {
    lines.push("", "Unhandled rejections in the clients (an SDK bug each):");
    for (const [message, count] of unhandled) lines.push(`- ${count}× ${message}`);
  }
  const genLagMax = Math.max(0, ...gens.flatMap((report) => report.genLag.map(([, value]) => value)));
  lines.push("", `Final check: ${compared} watches compared, ${checkMismatches} differed, ${gens.reduce((sum, report) => sum + report.check.notConfirmed, 0)} not confirmed, ${gens.reduce((sum, report) => sum + report.check.errors, 0)} errors.`);
  for (const report of gens) for (const mismatch of report.check.mismatches.slice(0, 3)) lines.push("```", JSON.stringify(mismatch, null, 1).slice(0, 1500), "```");
  const genRssMax = Math.max(0, ...gens.flatMap((report) => (report.genRss ?? []).map(([, value]) => value)));
  lines.push("", `Generator event-loop lag peaked at ${ms(genLagMax)}, memory at ${genRssMax} MB per generator. Latencies are measured in the generators; a busy generator adds to them.`, "");

  // Timeline.
  if (server) {
    lines.push("## Timeline (every 5 s)", "", "| t | commits/s | re-runs/s | KB sent/s | lag max | cpu | rss | watches | runs |", "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const second of server.seconds.filter((entry) => entry.t % 5 === 0)) {
      lines.push(`| ${second.t} | ${second.commits} | ${second.runs} | ${(second.bytes / 1024).toFixed(0)} | ${ms(second.lagMax)} | ${second.cpuPct.toFixed(0)}% | ${second.rssMb.toFixed(0)} MB | ${second.sharing.watches} | ${second.sharing.runs} |`);
    }
  }

  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/report.md`, `${lines.join("\n")}\n`);
  const activity = Object.fromEntries(activityWindows.map(([name, from, to]) => [name, activityIn(from, to)]));
  writeFileSync(`${OUT}/report.json`, JSON.stringify({ limits: LIMITS, verdicts, activity, pass, server, gens: Object.fromEntries(genReports) }));
  console.log(lines.slice(0, 40).join("\n"));
  console.log(`conductor: ${pass ? "PASS" : "FAIL"}; report in ${OUT}/report.md`);
  process.exit(pass ? 0 : 1);
}
