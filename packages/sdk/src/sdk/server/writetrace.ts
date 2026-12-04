/**
 * Phase timings for the sustained-load probe. Off unless WRITE_TRACE=1,
 * which the compare server sets. Percentiles are what the runner spent,
 * not a local guess.
 */

const on = () => process.env.WRITE_TRACE === "1";

const phases = new Map<string, number[]>();

/** Phases that hold the event loop for their whole duration. */
const BLOCKING = new Set(["run", "socket", "walk", "finish", "send", "gc"]);
let longBlock: { ms: number; listener: (name: string, ms: number, cpuMs?: number) => void } | undefined;

/**
 * Hear about every blocking phase of at least `ms`, as it ends. The bench logs
 * them next to its event-loop stalls, so each stall names what caused it.
 */
export function onLongBlock(ms: number, listener: (name: string, ms: number, cpuMs?: number) => void): void {
  longBlock = { ms, listener };
}

/** Whether phases are being recorded, so a caller can skip measuring extra detail. */
export function tracing(): boolean {
  return on();
}

/**
 * `cpuMs`, when given, is the CPU time the block used. Far less than `ms`
 * means the process was waiting for a core, not working.
 */
export function tracePhase(name: string, ms: number, cpuMs?: number): void {
  if (!on()) return;
  if (longBlock && ms >= longBlock.ms && BLOCKING.has(name)) longBlock.listener(name, ms, cpuMs);
  let list = phases.get(name);
  if (!list) phases.set(name, (list = []));
  if (list.length < 20_000) list.push(ms);
}

function percentile(list: number[], q: number): number {
  if (list.length === 0) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((q / 100) * sorted.length))] ?? 0;
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

export function writeTraceSummary(): Record<string, number> | undefined {
  if (!on() || phases.size === 0) return undefined;
  const out: Record<string, number> = {};
  for (const [name, list] of phases) {
    out[`${name}N`] = list.length;
    out[`${name}P50`] = round(percentile(list, 50));
    out[`${name}P99`] = round(percentile(list, 99));
    out[`${name}Max`] = round(percentile(list, 100));
  }
  return out;
}

/** Drop samples so the next read is only the open-loop probe. */
export function resetWriteTrace(): void {
  phases.clear();
}
