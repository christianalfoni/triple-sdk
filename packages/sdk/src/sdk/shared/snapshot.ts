/**
 * Immutable group snapshot blobs (SPEC §7.8).
 *
 * A snapshot is the facts of one group at one version. The bytes are the body
 * a future object store or CDN would serve at `groups/{group}/{version}.json`:
 * immutable, keyed by that version, deterministic. `encoding` is `"json"`
 * today so a later `"gzip"` can sit beside it without changing the key.
 * Nothing here talks to object storage.
 */

import type { Id, Triple } from "./types.ts";
import { tripleKey } from "./value.ts";

/** How many snapshots to retain per group: the newest, plus one spare. */
export const SNAPSHOTS_KEPT = 2;

export type SnapshotBlob = {
  encoding: "json";
  group: Id;
  version: number;
  triples: Triple[];
};

/** Canonical JSON. Triple order does not change the bytes. */
export function encodeSnapshot(group: Id, version: number, triples: Triple[]): string {
  const sorted = [...triples].sort((a, b) => {
    const ka = tripleKey(a);
    const kb = tripleKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const blob: SnapshotBlob = { encoding: "json", group, version, triples: sorted };
  return JSON.stringify(blob);
}

export function decodeSnapshot(body: string): SnapshotBlob {
  const blob = JSON.parse(body) as SnapshotBlob;
  if (blob.encoding !== "json") {
    throw new Error(`Unsupported snapshot encoding: ${String(blob.encoding)}`);
  }
  return blob;
}

/**
 * Compaction may forget log entries at or below the newest snapshot, never
 * above it: snapshot + the log after it must still cover the group. With no
 * snapshot, `requested` stands — a stale cursor heals by reading triples.
 */
export function compactionFloor(
  requested: number,
  head: number,
  snapshotVersion: number | null,
): number {
  const capped = Math.min(requested, head);
  if (snapshotVersion === null) return capped;
  return Math.min(capped, snapshotVersion);
}
