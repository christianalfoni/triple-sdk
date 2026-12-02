/** Shared percentile and result row for every system in the compare harness. */

export type Row = {
  system: string;
  version?: string;
  subscribers?: number;
  ready?: boolean;
  ttfrP50ms?: number;
  ttfrP99ms?: number;
  writeP50ms?: number;
  writeP99ms?: number;
  samples?: number;
  updated?: number;
  heapMb?: number;
  rssMb?: number;
  serviceMb?: number;
  error?: string;
  note: string;
};

export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export function round(n: number): number {
  return Number(n.toFixed(2));
}

export function mb(bytes: number): number {
  return Number((bytes / 1024 / 1024).toFixed(1));
}

/** First number in `12.3MiB / 7GiB`, in megabytes. */
export function parseDockerMem(usage: string): number | undefined {
  const match = usage.trim().match(/^([0-9.]+)\s*([KMG]i?B)/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  if (unit.startsWith("g")) return Number((value * 1024).toFixed(1));
  if (unit.startsWith("k")) return Number((value / 1024).toFixed(1));
  return Number(value.toFixed(1));
}
