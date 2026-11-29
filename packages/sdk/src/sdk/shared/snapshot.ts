/**
 * Immutable piece-instance snapshot blobs (SPEC §7.8).
 *
 * A snapshot is the facts of one piece instance at one version. The bytes are
 * the body a future object store could put at `pieces/{instance}/{version}.json`:
 * immutable, keyed by that version, deterministic. `encoding` is `"json"` today
 * so a later `"gzip"` can sit beside it without changing the key.
 *
 * The blob is the whole instance, including facts retention will hide. Filtering
 * happens when the bytes are sent, because a time-based answer changes without
 * a new version. Nothing here talks to object storage, and nothing here is a
 * table in the triple database — the sync engine holds these as a cache.
 */

import type { Triple } from "./types.ts";
import { tripleKey } from "./value.ts";

/** How many snapshots to retain per instance: the newest, plus one spare. */
export const SNAPSHOTS_KEPT = 2;

export type SnapshotBlob = {
  encoding: "json";
  piece: string;
  version: number;
  triples: Triple[];
};

/** Canonical JSON. Triple order does not change the bytes. */
export function encodeSnapshot(piece: string, version: number, triples: Triple[]): string {
  const sorted = [...triples].sort((a, b) => {
    const ka = tripleKey(a);
    const kb = tripleKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const blob: SnapshotBlob = { encoding: "json", piece, version, triples: sorted };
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
 * above it: snapshot + the log after it must still cover the instance. With no
 * snapshot, `requested` stands — a stale cursor heals by folding the instance.
 */
export function compactionFloor(
  requested: number,
  head: number,
  snapshotVersion: number | null,
): number {
  const capped = Math.min(Math.max(requested, 0), head);
  if (snapshotVersion === null) return capped;
  return Math.min(capped, snapshotVersion);
}
