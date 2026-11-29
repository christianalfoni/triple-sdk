/**
 * SPEC §3 (Log) and §5 (Storage adapter).
 *
 * The adapter owns BOTH the store and the log, because a write has to land in both
 * atomically — if it lands in the store but not the log, a reconnecting client will
 * never learn about it and will silently diverge.
 *
 * Logs are per sync group (§7.8): each group has its own monotonic version. The
 * store is still one set of triples; every subject records which group owns it.
 * Membership is stored beside the triples so a restart keeps the same members.
 */

import { Store } from "./store.ts";
import { WORKSPACE_GROUP } from "./groups.ts";
import {
  compactionFloor,
  decodeSnapshot,
  encodeSnapshot,
  SNAPSHOTS_KEPT,
} from "./snapshot.ts";
import { encodeValue } from "./value.ts";
import type { Delta, Id, LogEntry, Pattern, Triple } from "./types.ts";
import { isEmptyDelta } from "./types.ts";

export interface StorageAdapter {
  /**
   * A persistent history identity, when the adapter has one (§7.3). Durable storage
   * mints it once and keeps it with the data, so a server restart is the SAME
   * history and clients replay the log instead of resyncing. Absent for in-memory
   * storage, where every boot genuinely IS a new history.
   */
  readonly epoch?: number;

  /**
   * Highest committed version across groups. Cheap — never derived by fetching
   * triples. Per-group cursors use `groupVersion`.
   */
  readonly version: number;

  match(pattern: Pattern): Triple[];
  /**
   * Commit `delta` into `group`'s log and the store, atomically. Subjects already
   * owned by a different group are an error — move them first. Returns the log
   * entry, or null if nothing actually changed. `group` defaults to the workspace.
   */
  apply(delta: Delta, actor: Id, group?: Id): LogEntry | null;
  /**
   * Every entry of `group` with `version > since`.
   *
   * Returns NULL when `since` predates what that group's log still retains.
   * The caller falls back to `snapshotGroup` — the fold is the record.
   */
  entriesSince(group: Id, since: number): LogEntry[] | null;
  snapshot(): { version: number; triples: Triple[] };
  /** Current facts of one group, read from the live triples. */
  snapshotGroup(group: Id): { version: number; triples: Triple[] };
  /**
   * Newest immutable snapshot of `group`, or null. The bytes were stored at
   * that version and are not updated when later commits land — the log tail
   * after `version` is the rest of history.
   */
  latestSnapshot(group: Id): { version: number; triples: Triple[] } | null;
  /** Cached snapshot versions, newest first. At most {@link SNAPSHOTS_KEPT}. */
  snapshotVersions(group: Id): number[];
  /**
   * Store the facts of `group` at `version`. Replacing the same version is
   * idempotent. Older snapshots beyond the newest two are dropped.
   */
  putSnapshot(group: Id, version: number, triples: Triple[]): void;
  /**
   * Forget `group`'s log entries at or below `upTo`, but never above the
   * newest cached snapshot. With no snapshot, `upTo` stands.
   */
  compact(group: Id, upTo: number): void;

  ensureGroup(group: Id): void;
  addMember(group: Id, actor: Id): void;
  removeMember(group: Id, actor: Id): void;
  isMember(group: Id, actor: Id): boolean;
  members(group: Id): Id[];
  groupsOf(actor: Id): Id[];
  listGroups(): Id[];
  groupOf(subject: Id): Id | undefined;
  groupVersion(group: Id): number;
  /** Newest entries across groups, for the operator log. Not a cursor. */
  tail(limit: number): LogEntry[];
}

export class MemoryStorage implements StorageAdapter {
  readonly store = new Store();

  /** Per-group append-only logs. `version = floor + log.length`. */
  readonly #logs = new Map<Id, LogEntry[]>();
  readonly #floors = new Map<Id, number>();
  readonly #groups = new Set<Id>();
  readonly #members = new Map<Id, Set<Id>>();
  readonly #groupOf = new Map<Id, Id>();
  readonly #subjects = new Map<Id, Set<Id>>();
  /** Newest first. */
  readonly #snapshots = new Map<Id, { version: number; body: string }[]>();

  get version(): number {
    let max = 0;
    for (const group of this.#groups) max = Math.max(max, this.groupVersion(group));
    return max;
  }

  match(pattern: Pattern): Triple[] {
    return this.store.match(pattern);
  }

  matchSubjects(subjects: Id[], predicate: Id): Triple[] {
    const out: Triple[] = [];
    for (const subject of subjects) {
      for (const triple of this.store.match([subject, predicate, undefined])) out.push(triple);
    }
    return out;
  }

  /**
   * §6.6 — bounded top-K over the ORDER-PRESERVING encoding, so ranking equals
   * value order with plain string compares. Same contract as the SQL adapter's,
   * which is what lets the deferred-policy window path treat both alike.
   */
  topSubjects(
    subjects: Id[],
    predicate: Id,
    direction: "asc" | "desc",
    take: number,
    after?: { key: string; id: Id },
  ): Triple[] {
    const sign = direction === "desc" ? -1 : 1;
    const beats = (aKey: string, aId: Id, bKey: string, bId: Id): number => {
      const byValue = aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      const directed = sign * byValue;
      return directed !== 0 ? directed : aId < bId ? -1 : aId > bId ? 1 : 0;
    };

    const top: { key: string; triple: Triple }[] = [];
    for (const subject of subjects) {
      for (const triple of this.store.match([subject, predicate, undefined])) {
        const key = encodeValue(triple[2]);
        if (after && beats(key, subject, after.key, after.id) <= 0) continue;
        const worst = top[top.length - 1];
        if (top.length === take && worst && beats(key, subject, worst.key, worst.triple[0]) >= 0) {
          continue;
        }
        let lo = 0;
        let hi = top.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (beats(key, subject, top[mid]!.key, top[mid]!.triple[0]) < 0) hi = mid;
          else lo = mid + 1;
        }
        top.splice(lo, 0, { key, triple });
        if (top.length > take) top.pop();
      }
    }
    return top.map((entry) => entry.triple);
  }

  ensureGroup(group: Id): void {
    this.#groups.add(group);
    if (!this.#logs.has(group)) this.#logs.set(group, []);
    if (!this.#members.has(group)) this.#members.set(group, new Set());
    if (!this.#subjects.has(group)) this.#subjects.set(group, new Set());
  }

  addMember(group: Id, actor: Id): void {
    this.ensureGroup(group);
    this.#members.get(group)!.add(actor);
  }

  removeMember(group: Id, actor: Id): void {
    this.#members.get(group)?.delete(actor);
  }

  isMember(group: Id, actor: Id): boolean {
    return this.#members.get(group)?.has(actor) ?? false;
  }

  members(group: Id): Id[] {
    return [...(this.#members.get(group) ?? [])];
  }

  groupsOf(actor: Id): Id[] {
    const out: Id[] = [];
    for (const [group, members] of this.#members) {
      if (members.has(actor)) out.push(group);
    }
    return out;
  }

  listGroups(): Id[] {
    return [...this.#groups];
  }

  groupOf(subject: Id): Id | undefined {
    return this.#groupOf.get(subject);
  }

  groupVersion(group: Id): number {
    return (this.#floors.get(group) ?? 0) + (this.#logs.get(group)?.length ?? 0);
  }

  apply(delta: Delta, actor: Id, group: Id = WORKSPACE_GROUP): LogEntry | null {
    this.ensureGroup(group);
    const touched = new Set<Id>();
    for (const [subject] of [...delta.removed, ...delta.added]) {
      touched.add(subject);
      const owner = this.#groupOf.get(subject);
      if (owner !== undefined && owner !== group) {
        throw new Error(
          `${subject} belongs to ${owner}, not ${group}. Move it before writing.`,
        );
      }
    }

    const effective = this.store.apply(delta);
    if (isEmptyDelta(effective)) return null;

    for (const subject of touched) this.#retarget(subject, group);

    const entry: LogEntry = {
      version: this.groupVersion(group) + 1,
      group,
      delta: effective,
      actor,
      at: Date.now(),
    };
    this.#logs.get(group)!.push(entry);
    return entry;
  }

  #retarget(subject: Id, group: Id): void {
    const left = this.store.match([subject, undefined, undefined]);
    if (left.length === 0) {
      const previous = this.#groupOf.get(subject);
      this.#groupOf.delete(subject);
      if (previous) this.#subjects.get(previous)?.delete(subject);
      return;
    }
    this.#groupOf.set(subject, group);
    this.#subjects.get(group)!.add(subject);
  }

  entriesSince(group: Id, since: number): LogEntry[] | null {
    const floor = this.#floors.get(group) ?? 0;
    if (since < floor) return null;
    const log = this.#logs.get(group) ?? [];
    return log.slice(since - floor);
  }

  compact(group: Id, upTo: number): void {
    const version = this.groupVersion(group);
    const floor = compactionFloor(upTo, version, this.#snapshots.get(group)?.[0]?.version ?? null);
    const current = this.#floors.get(group) ?? 0;
    if (floor <= current) return;
    const log = this.#logs.get(group);
    if (log) log.splice(0, floor - current);
    this.#floors.set(group, floor);
  }

  latestSnapshot(group: Id): { version: number; triples: Triple[] } | null {
    const top = this.#snapshots.get(group)?.[0];
    if (!top) return null;
    return { version: top.version, triples: decodeSnapshot(top.body).triples };
  }

  snapshotVersions(group: Id): number[] {
    return (this.#snapshots.get(group) ?? []).map((snapshot) => snapshot.version);
  }

  putSnapshot(group: Id, version: number, triples: Triple[]): void {
    this.ensureGroup(group);
    const body = encodeSnapshot(group, version, triples);
    const next = (this.#snapshots.get(group) ?? []).filter((snapshot) => snapshot.version !== version);
    next.push({ version, body });
    next.sort((a, b) => b.version - a.version);
    this.#snapshots.set(group, next.slice(0, SNAPSHOTS_KEPT));
  }

  snapshot(): { version: number; triples: Triple[] } {
    return { version: this.version, triples: this.store.snapshot() };
  }

  snapshotGroup(group: Id): { version: number; triples: Triple[] } {
    const triples: Triple[] = [];
    for (const subject of this.#subjects.get(group) ?? []) {
      for (const triple of this.store.match([subject, undefined, undefined])) triples.push(triple);
    }
    return { version: this.groupVersion(group), triples };
  }

  tail(limit: number): LogEntry[] {
    const all: LogEntry[] = [];
    for (const log of this.#logs.values()) all.push(...log);
    all.sort((a, b) => a.at - b.at || a.version - b.version);
    return all.slice(-limit);
  }
}
