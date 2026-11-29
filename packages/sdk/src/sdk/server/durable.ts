/**
 * SPEC §5 — the Durable Objects adapter: the same contract as SqliteStorage,
 * against Cloudflare's same-isolate synchronous SQLite (`ctx.storage.sql`).
 *
 * Group logs, membership and subject ownership match sqlite.ts (§7.8). Durability
 * and the loss window belong to the platform's output gate.
 */

import type { SqlStorage, DurableObjectStorage } from "@cloudflare/workers-types";
import { WORKSPACE_GROUP } from "../shared/groups.ts";
import { compactionFloor, decodeSnapshot, encodeSnapshot, SNAPSHOTS_KEPT } from "../shared/snapshot.ts";
import { decodeValue, encodeValue } from "../shared/value.ts";
import type { Delta, Id, LogEntry, Pattern, Triple } from "../shared/types.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import { isEmptyDelta } from "../shared/types.ts";

type Row = { subject: string; predicate: string; object: string };

export class DurableStorage implements StorageAdapter {
  readonly #sql: SqlStorage;
  readonly #storage: DurableObjectStorage;
  readonly epoch: number;
  readonly #groupCache = new Map<Id, Id | null>();

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#sql = storage.sql;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS triples (
        subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '${WORKSPACE_GROUP}',
        PRIMARY KEY (subject, predicate, object)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_po ON triples (predicate, object);
      CREATE INDEX IF NOT EXISTS idx_o  ON triples (object);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS membership (
        group_id TEXT NOT NULL, actor TEXT NOT NULL,
        PRIMARY KEY (group_id, actor)
      );
      CREATE TABLE IF NOT EXISTS subject_group (
        subject TEXT PRIMARY KEY, group_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot (
        group_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (group_id, version)
      );
    `);
    this.#migrate();
    this.#sql.exec(`CREATE INDEX IF NOT EXISTS idx_group ON triples (group_id);`);
    const stored = this.#meta("epoch");
    this.epoch = stored !== undefined ? Number(stored) : Date.now();
    if (stored === undefined) this.#metaSet("epoch", String(this.epoch));
    this.ensureGroup(WORKSPACE_GROUP);
  }

  #cols(table: string): string[] {
    return this.#sql.exec(`PRAGMA table_info(${table})`).toArray().map((row) => String(row.name));
  }

  /** Same upgrade as SqliteStorage: a pre-group cell becomes the workspace group. */
  #migrate(): void {
    const logCols = this.#cols("log");
    const tripleCols = this.#cols("triples");
    if (logCols.length === 0) {
      this.#sql.exec(`
        CREATE TABLE log (
          group_id TEXT NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL,
          at INTEGER NOT NULL, delta TEXT NOT NULL,
          PRIMARY KEY (group_id, version)
        );
      `);
    } else if (!logCols.includes("group_id")) {
      this.#sql.exec(`
        CREATE TABLE log_v2 (
          group_id TEXT NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL,
          at INTEGER NOT NULL, delta TEXT NOT NULL,
          PRIMARY KEY (group_id, version)
        );
        INSERT INTO log_v2 (group_id, version, actor, at, delta)
        SELECT '${WORKSPACE_GROUP}', version, actor, at, delta FROM log;
        DROP TABLE log;
        ALTER TABLE log_v2 RENAME TO log;
      `);
      const floor = this.#meta("floor");
      if (floor !== undefined) this.#metaSet(`floor:${WORKSPACE_GROUP}`, floor);
    }
    if (!tripleCols.includes("group_id")) {
      this.#sql.exec(
        `ALTER TABLE triples ADD COLUMN group_id TEXT NOT NULL DEFAULT '${WORKSPACE_GROUP}';`,
      );
    }
    this.#sql.exec(`
      INSERT OR IGNORE INTO subject_group (subject, group_id)
      SELECT subject, group_id FROM triples GROUP BY subject;
      INSERT OR IGNORE INTO groups (id) SELECT DISTINCT group_id FROM triples;
      INSERT OR IGNORE INTO groups (id) VALUES ('${WORKSPACE_GROUP}');
    `);
  }

  #meta(key: string): string | undefined {
    const row = this.#sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row === undefined ? undefined : String(row.value);
  }

  #metaSet(key: string, value: string): void {
    this.#sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key, value,
    );
  }

  #floor(group: Id): number {
    return Number(this.#meta(`floor:${group}`) ?? 0);
  }

  get version(): number {
    const row = this.#sql.exec("SELECT max(version) AS v FROM log").toArray()[0];
    const v = row?.v;
    return typeof v === "number" ? v : 0;
  }

  groupVersion(group: Id): number {
    const row = this.#sql.exec(
      "SELECT max(version) AS v FROM log WHERE group_id = ?", group,
    ).toArray()[0];
    const v = row?.v;
    return typeof v === "number" ? v : this.#floor(group);
  }

  ensureGroup(group: Id): void {
    this.#sql.exec("INSERT INTO groups (id) VALUES (?) ON CONFLICT(id) DO NOTHING", group);
  }

  addMember(group: Id, actor: Id): void {
    this.ensureGroup(group);
    this.#sql.exec(
      "INSERT INTO membership (group_id, actor) VALUES (?, ?) ON CONFLICT(group_id, actor) DO NOTHING",
      group, actor,
    );
  }

  removeMember(group: Id, actor: Id): void {
    this.#sql.exec("DELETE FROM membership WHERE group_id = ? AND actor = ?", group, actor);
  }

  isMember(group: Id, actor: Id): boolean {
    return this.#sql.exec(
      "SELECT 1 AS x FROM membership WHERE group_id = ? AND actor = ?", group, actor,
    ).toArray().length > 0;
  }

  members(group: Id): Id[] {
    return this.#sql.exec("SELECT actor FROM membership WHERE group_id = ?", group)
      .toArray()
      .map((row) => String(row.actor));
  }

  groupsOf(actor: Id): Id[] {
    return this.#sql.exec("SELECT group_id FROM membership WHERE actor = ?", actor)
      .toArray()
      .map((row) => String(row.group_id));
  }

  listGroups(): Id[] {
    return this.#sql.exec("SELECT id FROM groups").toArray().map((row) => String(row.id));
  }

  groupOf(subject: Id): Id | undefined {
    if (this.#groupCache.has(subject)) {
      const cached = this.#groupCache.get(subject);
      return cached ?? undefined;
    }
    const row = this.#sql.exec(
      "SELECT group_id FROM subject_group WHERE subject = ?", subject,
    ).toArray()[0];
    const group = row === undefined ? null : String(row.group_id);
    this.#groupCache.set(subject, group);
    return group ?? undefined;
  }

  match([s, p, o]: Pattern): Triple[] {
    const eo = o === undefined ? undefined : encodeValue(o);
    const rows = (
      s !== undefined && p !== undefined && eo !== undefined
        ? this.#sql.exec("SELECT * FROM triples WHERE subject = ? AND predicate = ? AND object = ?", s, p, eo)
        : s !== undefined && p !== undefined
          ? this.#sql.exec("SELECT * FROM triples WHERE subject = ? AND predicate = ?", s, p)
          : s !== undefined && eo !== undefined
            ? this.#sql.exec("SELECT * FROM triples WHERE subject = ? AND object = ?", s, eo)
            : p !== undefined && eo !== undefined
              ? this.#sql.exec("SELECT * FROM triples WHERE predicate = ? AND object = ?", p, eo)
              : s !== undefined
                ? this.#sql.exec("SELECT * FROM triples WHERE subject = ?", s)
                : p !== undefined
                  ? this.#sql.exec("SELECT * FROM triples WHERE predicate = ?", p)
                  : eo !== undefined
                    ? this.#sql.exec("SELECT * FROM triples WHERE object = ?", eo)
                    : this.#sql.exec("SELECT * FROM triples")
    ).toArray() as unknown as Row[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  matchSubjects(subjects: Id[], predicate: Id): Triple[] {
    const rows = this.#sql.exec(
      `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
       CROSS JOIN triples AS t ON t.subject = j.value AND t.predicate = ?`,
      JSON.stringify(subjects), predicate,
    ).toArray() as unknown as Row[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  topSubjects(
    subjects: Id[],
    predicate: Id,
    direction: "asc" | "desc",
    take: number,
    after?: { key: string; id: Id },
  ): Triple[] {
    const ids = JSON.stringify(subjects);
    const dir = direction === "asc" ? "ASC" : "DESC";
    const cmp = direction === "asc" ? ">" : "<";
    const rows = (
      after === undefined
        ? this.#sql.exec(
            `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
             CROSS JOIN triples AS t ON t.subject = j.value AND t.predicate = ?
             ORDER BY t.object ${dir}, t.subject ASC LIMIT ?`,
            ids, predicate, take,
          )
        : this.#sql.exec(
            `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
             CROSS JOIN triples AS t ON t.subject = j.value AND t.predicate = ?
             AND (t.object ${cmp} ? OR (t.object = ? AND t.subject > ?))
             ORDER BY t.object ${dir}, t.subject ASC LIMIT ?`,
            ids, predicate, after.key, after.key, after.id, take,
          )
    ).toArray() as unknown as Row[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  matchRange(
    predicate: Id,
    range: { gt?: string; gte?: string; lt?: string; lte?: string },
  ): Triple[] {
    const clauses: string[] = [];
    const args: string[] = [predicate];
    if (range.gt !== undefined) { clauses.push("object > ?"); args.push(range.gt); }
    if (range.gte !== undefined) { clauses.push("object >= ?"); args.push(range.gte); }
    if (range.lt !== undefined) { clauses.push("object < ?"); args.push(range.lt); }
    if (range.lte !== undefined) { clauses.push("object <= ?"); args.push(range.lte); }
    const rows = this.#sql.exec(
      `SELECT * FROM triples WHERE predicate = ? AND ${clauses.join(" AND ") || "1=1"}`,
      ...args,
    ).toArray() as unknown as Row[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  apply(delta: Delta, actor: Id, group: Id = WORKSPACE_GROUP): LogEntry | null {
    this.ensureGroup(group);
    const touched = new Set<Id>();
    for (const [subject] of [...delta.removed, ...delta.added]) {
      touched.add(subject);
      const owner = this.groupOf(subject);
      if (owner !== undefined && owner !== group) {
        throw new Error(
          `${subject} belongs to ${owner}, not ${group}. Move it before writing.`,
        );
      }
    }

    return this.#storage.transactionSync(() => {
      const applied: { added: Triple[]; removed: Triple[] } = { added: [], removed: [] };
      for (const [s, p, o] of delta.removed) {
        const eo = encodeValue(o);
        const hit = this.#sql.exec(
          "SELECT 1 AS x FROM triples WHERE subject = ? AND predicate = ? AND object = ?", s, p, eo,
        ).toArray().length > 0;
        if (hit) {
          this.#sql.exec("DELETE FROM triples WHERE subject = ? AND predicate = ? AND object = ?", s, p, eo);
          applied.removed.push([s, p, o]);
        }
      }
      for (const [s, p, o] of delta.added) {
        const eo = encodeValue(o);
        const hit = this.#sql.exec(
          "SELECT 1 AS x FROM triples WHERE subject = ? AND predicate = ? AND object = ?", s, p, eo,
        ).toArray().length > 0;
        if (!hit) {
          this.#sql.exec(
            "INSERT INTO triples (subject, predicate, object, group_id) VALUES (?, ?, ?, ?)",
            s, p, eo, group,
          );
          applied.added.push([s, p, o]);
        }
      }
      if (isEmptyDelta(applied)) return null;

      for (const subject of touched) {
        const left = this.#sql.exec(
          "SELECT 1 AS x FROM triples WHERE subject = ? LIMIT 1", subject,
        ).toArray().length > 0;
        if (!left) {
          this.#sql.exec("DELETE FROM subject_group WHERE subject = ?", subject);
          this.#groupCache.set(subject, null);
        } else {
          this.#sql.exec(
            `INSERT INTO subject_group (subject, group_id) VALUES (?, ?)
             ON CONFLICT(subject) DO UPDATE SET group_id = excluded.group_id`,
            subject, group,
          );
          this.#groupCache.set(subject, group);
        }
      }

      const entry: LogEntry = {
        version: this.groupVersion(group) + 1,
        group,
        actor,
        at: Date.now(),
        delta: applied,
      };
      this.#sql.exec(
        "INSERT INTO log (group_id, version, actor, at, delta) VALUES (?, ?, ?, ?, ?)",
        group, entry.version, actor, entry.at, JSON.stringify(applied),
      );
      return entry;
    });
  }

  entriesSince(group: Id, since: number): LogEntry[] | null {
    if (since < this.#floor(group)) return null;
    const rows = this.#sql.exec(
      "SELECT group_id, version, actor, at, delta FROM log WHERE group_id = ? AND version > ? ORDER BY version ASC",
      group, since,
    ).toArray() as unknown as { group_id: string; version: number; actor: string; at: number; delta: string }[];
    return rows.map((r) => ({
      version: r.version,
      group: r.group_id,
      actor: r.actor,
      at: r.at,
      delta: JSON.parse(r.delta) as Delta,
    }));
  }

  snapshot(): { version: number; triples: Triple[] } {
    return { version: this.version, triples: this.match([undefined, undefined, undefined]) };
  }

  snapshotGroup(group: Id): { version: number; triples: Triple[] } {
    const rows = this.#sql.exec("SELECT * FROM triples WHERE group_id = ?", group).toArray() as unknown as Row[];
    return {
      version: this.groupVersion(group),
      triples: rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]),
    };
  }

  latestSnapshot(group: Id): { version: number; triples: Triple[] } | null {
    const row = this.#sql.exec(
      "SELECT version, body FROM snapshot WHERE group_id = ? ORDER BY version DESC LIMIT 1",
      group,
    ).toArray()[0] as { version: number; body: string } | undefined;
    if (!row) return null;
    return { version: row.version, triples: decodeSnapshot(String(row.body)).triples };
  }

  snapshotVersions(group: Id): number[] {
    return this.#sql.exec(
      "SELECT version FROM snapshot WHERE group_id = ? ORDER BY version DESC",
      group,
    ).toArray().map((row) => Number(row.version));
  }

  putSnapshot(group: Id, version: number, triples: Triple[]): void {
    this.ensureGroup(group);
    this.#storage.transactionSync(() => {
      this.#sql.exec(
        `INSERT INTO snapshot (group_id, version, body) VALUES (?, ?, ?)
         ON CONFLICT(group_id, version) DO UPDATE SET body = excluded.body`,
        group, version, encodeSnapshot(group, version, triples),
      );
      for (const old of this.snapshotVersions(group).slice(SNAPSHOTS_KEPT)) {
        this.#sql.exec("DELETE FROM snapshot WHERE group_id = ? AND version = ?", group, old);
      }
    });
  }

  compact(group: Id, upTo: number): void {
    const latest = this.latestSnapshot(group);
    const floor = compactionFloor(upTo, this.groupVersion(group), latest?.version ?? null);
    if (floor <= this.#floor(group)) return;
    this.#storage.transactionSync(() => {
      this.#sql.exec("DELETE FROM log WHERE group_id = ? AND version <= ?", group, floor);
      this.#metaSet(`floor:${group}`, String(floor));
    });
  }

  tail(limit: number): LogEntry[] {
    const count = this.#sql.exec("SELECT COUNT(*) AS n FROM log").toArray()[0];
    const n = typeof count?.n === "number" ? count.n : 0;
    const offset = Math.max(0, n - limit);
    const rows = this.#sql.exec(
      "SELECT group_id, version, actor, at, delta FROM log ORDER BY at, version LIMIT ? OFFSET ?",
      limit, offset,
    ).toArray() as unknown as { group_id: string; version: number; actor: string; at: number; delta: string }[];
    return rows.map((r) => ({
      version: r.version,
      group: r.group_id,
      actor: r.actor,
      at: r.at,
      delta: JSON.parse(r.delta) as Delta,
    }));
  }
}
