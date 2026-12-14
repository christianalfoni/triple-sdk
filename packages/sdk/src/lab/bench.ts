/**
 * The benchmark numbers, for the lab's Benchmarks tab: only what is measured
 * against the other systems, read from the published head-to-head in
 * docs/performance.md rather than copied.
 */
import { existsSync, readFileSync } from "node:fs";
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
      link: "https://github.com/christianalfoni/triple-sdk/actions/runs/49290578573",
      note: "GitHub ubuntu-latest runner (4 vCPU), run 49290578573. Every server in its own container, measured the same way. 20 teams × 500 issues, 200 subscribers in 4 processes, 4 writers, one write every 500 ms. Median of 3 runs, through a proxy that adds about 30 ms round trip, like a real network. InstantDB did not become ready on this runner.",
      sections: [
        ...section(perf, "Sustained load", "Write to visible, sustained", "How long until another subscriber sees a write. Every read checks that the subscriber is on the issue's team.", "triple-sdk"),
        ...section(perf, "Open-loop probe", "Writes without waiting", "Every 50 ms per writer for 8 s, not waiting for the previous call. Confirmed is the server's ack; Triplit's call returns locally. This probe ran on one machine, without the network proxy.", "triple-sdk"),
      ],
    });
  }
  return groups;
}
