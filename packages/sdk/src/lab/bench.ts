/**
 * The benchmark numbers, for the lab's Benchmarks tab. They are read from the
 * files that already hold them, not copied: the published head-to-head in
 * docs/performance.md, and the last simulation run on this machine in
 * sim/results/report.md (not committed; absent until `pnpm sim` has run).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export type Table = { header: string[]; align: ("left" | "right")[]; rows: string[][] };
export type BenchSection = { title: string; about: string; table: Table; highlight?: string };
export type BenchGroup = { title: string; source: string; link?: string; note?: string; sections: BenchSection[] };

/** Inline markdown to plain text: links keep their text, code and emphasis lose their marks. */
function plain(cell: string): string {
  return cell.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*]/g, "").trim();
}

/** The first table under a heading (any level) whose text starts with `heading`. */
function tableAfter(lines: string[], heading: string): Table | undefined {
  const start = lines.findIndex((line) => /^#+\s/.test(line) && line.replace(/^#+\s+/, "").startsWith(heading));
  if (start === -1) return undefined;
  let at = start + 1;
  while (at < lines.length && !lines[at]!.startsWith("|")) {
    if (/^#+\s/.test(lines[at]!)) return undefined;
    at++;
  }
  const rows: string[][] = [];
  for (; at < lines.length && lines[at]!.startsWith("|"); at++) rows.push(lines[at]!.slice(1, -1).split("|").map((cell) => cell.trim()));
  if (rows.length < 2) return undefined;
  const [header, rule, ...body] = rows;
  return {
    header: header!.map(plain),
    align: rule!.map((cell) => (cell.endsWith(":") ? "right" : "left")),
    rows: body.map((row) => row.map(plain)),
  };
}

function read(path: string): string[] | undefined {
  const full = ROOT + path;
  return existsSync(full) ? readFileSync(full, "utf8").split("\n") : undefined;
}

function section(lines: string[], heading: string, title: string, about: string, highlight?: string): BenchSection[] {
  const table = tableAfter(lines, heading);
  return table ? [{ title, about, table: overNetwork(oneTriple(table)), highlight }] : [];
}

/**
 * The docs run the head-to-head twice: on one machine (loopback) and through a
 * proxy that adds about 30 ms round trip (netem). The tab shows the second, a
 * real network, and drops the column that tells them apart.
 */
function overNetwork(table: Table): Table {
  const column = table.header.findIndex((cell) => cell.toLowerCase() === "profile");
  if (column === -1) return table;
  const drop = <T,>(row: T[]) => row.filter((_, index) => index !== column);
  return {
    header: drop(table.header),
    align: drop(table.align),
    rows: table.rows.filter((row) => row[column] === "netem").map(drop),
  };
}

/**
 * The docs measure two access setups: membership (the team through member
 * rows) and claim (the team from the sign-in). They come out the same, so the
 * tab shows membership, the stricter of the two, as plain "triple-sdk".
 */
function oneTriple(table: Table): Table {
  const rows = table.rows
    .filter((row) => !/^triple-sdk, claim/.test(row[0] ?? ""))
    .map((row) => [row[0]!.replace(/^triple-sdk, membership/, "triple-sdk"), ...row.slice(1)]);
  return { ...table, rows };
}

export function benchmarks(): BenchGroup[] {
  const groups: BenchGroup[] = [];
  const perf = read("docs/performance.md");
  if (perf) {
    groups.push({
      title: "Head to head",
      source: "docs/performance.md",
      link: "https://github.com/christianalfoni/triple-sdk/actions/runs/47392000601",
      note: "GitHub ubuntu-latest runner, run 47392000601. 20 teams × 500 issues, 200 subscribers in 4 processes, 4 writers, one write every 500 ms. Median of 3 runs, through a proxy that adds about 30 ms round trip, like a real network.",
      sections: [
        ...section(perf, "Sustained load", "Write to visible, sustained", "How long until another subscriber sees a write. Every read checks that the subscriber is on the issue's team.", "triple-sdk"),
        ...section(perf, "Open-loop probe", "Writes without waiting", "Every 50 ms per writer for 8 s, not waiting for the previous call. Confirmed is the server's ack; Triplit's call returns locally. This probe ran on one machine, without the network proxy.", "triple-sdk"),
      ],
    });
    groups.push({
      title: "One server, many watchers",
      source: "docs/performance.md",
      note: "In-process, Node v22.23.5, median of 3 runs, one process per size.",
      sections: [
        ...section(perf, "What the server spends", "Subscribing a herd", "Time on the server for every subscriber to get its first frame, all watching their team's open count. One query run per team; the rest join it."),
      ],
    });
  }
  const sim = read("sim/results/report.md");
  if (sim) {
    const when = statSync(ROOT + "sim/results/report.md").mtime.toISOString().slice(0, 16).replace("T", " ");
    const headline = sim.find((line) => /clients in/.test(line))?.replace(/^[^·]*·\s*/, "") ?? "";
    groups.push({
      title: "Simulation",
      source: "sim/results/report.md",
      note: `The last \`pnpm sim\` on this machine (${when}): ${headline}. Real WebSocket clients in Docker, reading and writing like people.`,
      sections: [
        ...section(sim, "Pass", "Checks", "What the run had to hold to pass."),
        ...section(sim, "Activity", "Load", "What the server handled while it ran."),
        ...section(sim, "Write to visible", "Write to visible", "From a client sending a write to another client's watch showing it, by the kind of watch."),
      ],
    });
  }
  return groups;
}
