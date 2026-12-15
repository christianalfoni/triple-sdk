/**
 * Summed phase timings for the herd probe. Off unless PROFILE=1, captured
 * once so the hot path is a boolean check.
 */

let enabled: boolean | undefined;

export function profileOn(): boolean {
  // Shared code runs in browsers too, where there is no `process`.
  if (enabled === undefined) enabled = typeof process !== "undefined" && process.env?.PROFILE === "1";
  return enabled;
}

const buckets = new Map<string, { n: number; ms: number }>();

export function profileAdd(name: string, ms: number): void {
  if (!profileOn()) return;
  const bucket = buckets.get(name) ?? { n: 0, ms: 0 };
  bucket.n += 1;
  bucket.ms += ms;
  buckets.set(name, bucket);
}

export function profileCount(name: string, n = 1): void {
  if (!profileOn()) return;
  const bucket = buckets.get(name) ?? { n: 0, ms: 0 };
  bucket.n += n;
  buckets.set(name, bucket);
}

export function profileDump(label: string): void {
  if (!profileOn() || buckets.size === 0) return;
  const rows = [...buckets.entries()]
    .map(([name, bucket]) => ({
      name,
      n: bucket.n,
      ms: Math.round(bucket.ms * 100) / 100,
    }))
    .sort((a, b) => b.ms - a.ms);
  console.error(`PROFILE ${label} ${JSON.stringify(rows)}`);
}

export function profileReset(): void {
  buckets.clear();
}
