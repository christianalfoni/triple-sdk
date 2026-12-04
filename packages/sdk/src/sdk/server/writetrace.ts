/**
 * Phase timings for the sustained-load probe. Off unless WRITE_TRACE=1,
 * which the compare server sets. Percentiles are what the runner spent,
 * not a local guess.
 */

const on = () => process.env.WRITE_TRACE === "1";

const phases = new Map<string, number[]>();

export function tracePhase(name: string, ms: number): void {
  if (!on()) return;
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
