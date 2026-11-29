/**
 * SPEC §5 — the durable storage adapter, on Node's built-in SQLite.
 *
 * The same contract as MemoryStorage, made durable: a `triples` table (the STORE),
 * a per-group `log` (§7.8), membership, and `apply()` as ONE SQL transaction
 * across them. `node:sqlite` is synchronous, which is why this adapter exists
 * before Postgres.
 *
 * The epoch survives restarts. A reopened database is the SAME history, so
 * reconnecting clients replay each group's log instead of resyncing.
 */

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { WORKSPACE_GROUP } from "../shared/groups.ts";
import { compactionFloor, decodeSnapshot, encodeSnapshot, SNAPSHOTS_KEPT } from "../shared/snapshot.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import { isEmptyDelta } from "../shared/types.ts";
import type { Delta, Id, LogEntry, Pattern, Triple } from "../shared/types.ts";
import { decodeValue, encodeValue } from "../shared/value.ts";

export class SqliteStorage implements StorageAdapter {
  readonly #db: DatabaseSync;
  readonly epoch: number;
  /** subject → group, filled on demand and updated in `apply`. */
  readonly #groupCache = new Map<Id, Id | null>();

  readonly #stmt: Record<string, StatementSync>;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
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
    this.#db.exec(`CREATE INDEX IF NOT EXISTS idx_group ON triples (group_id);`);

    this.#stmt = {
      metaGet: this.#db.prepare("SELECT value FROM meta WHERE key = ?"),
      metaSet: this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      insert: this.#db.prepare(
        "INSERT OR IGNORE INTO triples (subject, predicate, object, group_id) VALUES (?, ?, ?, ?)",
      ),
      remove: this.#db.prepare(
        "DELETE FROM triples WHERE subject = ? AND predicate = ? AND object = ?",
      ),
      subjectLeft: this.#db.prepare("SELECT 1 AS x FROM triples WHERE subject = ? LIMIT 1"),
      appendLog: this.#db.prepare(
        "INSERT INTO log (group_id, version, actor, at, delta) VALUES (?, ?, ?, ?, ?)",
      ),
      maxVersion: this.#db.prepare("SELECT MAX(version) AS v FROM log"),
      groupVersion: this.#db.prepare("SELECT MAX(version) AS v FROM log WHERE group_id = ?"),
      logSince: this.#db.prepare(
        "SELECT group_id, version, actor, at, delta FROM log WHERE group_id = ? AND version > ? ORDER BY version",
      ),
      logCompact: this.#db.prepare("DELETE FROM log WHERE group_id = ? AND version <= ?"),
      tail: this.#db.prepare(
        "SELECT group_id, version, actor, at, delta FROM log ORDER BY at, version LIMIT ? OFFSET ?",
      ),
      all: this.#db.prepare("SELECT * FROM triples"),
      byGroup: this.#db.prepare("SELECT * FROM triples WHERE group_id = ?"),
      s: this.#db.prepare("SELECT * FROM triples WHERE subject = ?"),
      sp: this.#db.prepare("SELECT * FROM triples WHERE subject = ? AND predicate = ?"),
      spo: this.#db.prepare(
        "SELECT * FROM triples WHERE subject = ? AND predicate = ? AND object = ?",
      ),
      so: this.#db.prepare("SELECT * FROM triples WHERE subject = ? AND object = ?"),
      p: this.#db.prepare("SELECT * FROM triples WHERE predicate = ?"),
      po: this.#db.prepare("SELECT * FROM triples WHERE predicate = ? AND object = ?"),
      o: this.#db.prepare("SELECT * FROM triples WHERE object = ?"),
      subjectsIn: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ?`,
      ),
      topAsc: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ?
         ORDER BY t.object ASC, t.subject ASC LIMIT ?`,
      ),
      topDesc: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ?
         ORDER BY t.object DESC, t.subject ASC LIMIT ?`,
      ),
      topAscAfter: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ?
           AND (t.object > ? OR (t.object = ? AND t.subject > ?))
         ORDER BY t.object ASC, t.subject ASC LIMIT ?`,
      ),
      topDescAfter: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ?
           AND (t.object < ? OR (t.object = ? AND t.subject > ?))
         ORDER BY t.object DESC, t.subject ASC LIMIT ?`,
      ),
      subjectGroupGet: this.#db.prepare("SELECT group_id FROM subject_group WHERE subject = ?"),
      subjectGroupSet: this.#db.prepare(
        "INSERT INTO subject_group (subject, group_id) VALUES (?, ?) ON CONFLICT(subject) DO UPDATE SET group_id = excluded.group_id",
      ),
      subjectGroupDel: this.#db.prepare("DELETE FROM subject_group WHERE subject = ?"),
      groupEnsure: this.#db.prepare("INSERT OR IGNORE INTO groups (id) VALUES (?)"),
      listGroups: this.#db.prepare("SELECT id FROM groups"),
      memberAdd: this.#db.prepare("INSERT OR IGNORE INTO membership (group_id, actor) VALUES (?, ?)"),
      memberDel: this.#db.prepare("DELETE FROM membership WHERE group_id = ? AND actor = ?"),
      memberHas: this.#db.prepare(
        "SELECT 1 AS x FROM membership WHERE group_id = ? AND actor = ?",
      ),
      membersOf: this.#db.prepare("SELECT actor FROM membership WHERE group_id = ?"),
      groupsOf: this.#db.prepare("SELECT group_id FROM membership WHERE actor = ?"),
      snapshotPut: this.#db.prepare(
        `INSERT INTO snapshot (group_id, version, body) VALUES (?, ?, ?)
         ON CONFLICT(group_id, version) DO UPDATE SET body = excluded.body`,
      ),
      snapshotLatest: this.#db.prepare(
        "SELECT version, body FROM snapshot WHERE group_id = ? ORDER BY version DESC LIMIT 1",
      ),
      snapshotVersions: this.#db.prepare(
        "SELECT version FROM snapshot WHERE group_id = ? ORDER BY version DESC",
      ),
      snapshotDelete: this.#db.prepare("DELETE FROM snapshot WHERE group_id = ? AND version = ?"),
    };

    const stored = this.#meta("epoch");
    this.epoch = stored !== undefined ? Number(stored) : Date.now();
    if (stored === undefined) this.#stmt.metaSet!.run("epoch", String(this.epoch));
    this.ensureGroup(WORKSPACE_GROUP);
  }

  /**
   * Databases created before sync groups have a version-keyed log and no
   * `group_id` on triples. Fold that history into the workspace group so a
   * reopen is still the same cell.
   */
  #migrate(): void {
    const logCols = this.#db.prepare("PRAGMA table_info(log)").all() as { name: string }[];
    const tripleCols = this.#db.prepare("PRAGMA table_info(triples)").all() as { name: string }[];
    const logExists = logCols.length > 0;
    const logHasGroup = logCols.some((column) => column.name === "group_id");
    const triplesHaveGroup = tripleCols.some((column) => column.name === "group_id");

    if (!logExists) {
      this.#db.exec(`
        CREATE TABLE log (
          group_id TEXT NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL,
          at INTEGER NOT NULL, delta TEXT NOT NULL,
          PRIMARY KEY (group_id, version)
        );
      `);
    } else if (!logHasGroup) {
      this.#db.exec(`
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
      const floor = this.#db.prepare("SELECT value FROM meta WHERE key = 'floor'").get() as
        | { value: string }
        | undefined;
      if (floor) {
        this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
          `floor:${WORKSPACE_GROUP}`,
          floor.value,
        );
      }
    }

    if (!triplesHaveGroup) {
      this.#db.exec(
        `ALTER TABLE triples ADD COLUMN group_id TEXT NOT NULL DEFAULT '${WORKSPACE_GROUP}';`,
      );
    }

    this.#db.exec(`
      INSERT OR IGNORE INTO subject_group (subject, group_id)
      SELECT subject, group_id FROM triples GROUP BY subject;
      INSERT OR IGNORE INTO groups (id) SELECT DISTINCT group_id FROM triples;
      INSERT OR IGNORE INTO groups (id) VALUES ('${WORKSPACE_GROUP}');
    `);
  }

  #meta(key: string): string | undefined {
    const row = this.#stmt.metaGet!.get(key) as { value: string } | undefined;
    return row?.value;
  }

  #floor(group: Id): number {
    return Number(this.#meta(`floor:${group}`) ?? 0);
  }

  get version(): number {
    const row = this.#stmt.maxVersion!.get() as { v: number | null };
    return row.v ?? 0;
  }

  groupVersion(group: Id): number {
    const row = this.#stmt.groupVersion!.get(group) as { v: number | null };
    return row.v ?? this.#floor(group);
  }

  ensureGroup(group: Id): void {
    this.#stmt.groupEnsure!.run(group);
  }

  addMember(group: Id, actor: Id): void {
    this.ensureGroup(group);
    this.#stmt.memberAdd!.run(group, actor);
  }

  removeMember(group: Id, actor: Id): void {
    this.#stmt.memberDel!.run(group, actor);
  }

  isMember(group: Id, actor: Id): boolean {
    return this.#stmt.memberHas!.get(group, actor) !== undefined;
  }

  members(group: Id): Id[] {
    return (this.#stmt.membersOf!.all(group) as { actor: string }[]).map((row) => row.actor);
  }

  groupsOf(actor: Id): Id[] {
    return (this.#stmt.groupsOf!.all(actor) as { group_id: string }[]).map((row) => row.group_id);
  }

  listGroups(): Id[] {
    return (this.#stmt.listGroups!.all() as { id: string }[]).map((row) => row.id);
  }

  groupOf(subject: Id): Id | undefined {
    if (this.#groupCache.has(subject)) {
      const cached = this.#groupCache.get(subject);
      return cached ?? undefined;
    }
    const row = this.#stmt.subjectGroupGet!.get(subject) as { group_id: string } | undefined;
    this.#groupCache.set(subject, row?.group_id ?? null);
    return row?.group_id;
  }

  match([s, p, o]: Pattern): Triple[] {
    const eo = o === undefined ? undefined : encodeValue(o);
    const rows = (
      s !== undefined && p !== undefined && eo !== undefined ? this.#stmt.spo!.all(s, p, eo)
      : s !== undefined && p !== undefined ? this.#stmt.sp!.all(s, p)
      : s !== undefined && eo !== undefined ? this.#stmt.so!.all(s, eo)
      : s !== undefined ? this.#stmt.s!.all(s)
      : p !== undefined && eo !== undefined ? this.#stmt.po!.all(p, eo)
      : p !== undefined ? this.#stmt.p!.all(p)
      : eo !== undefined ? this.#stmt.o!.all(eo)
      : this.#stmt.all!.all()
    ) as { subject: string; predicate: string; object: string }[];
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

    this.#db.exec("BEGIN");
    try {
      const removed: Triple[] = [];
      const added: Triple[] = [];
      for (const t of delta.removed) {
        if (this.#stmt.remove!.run(t[0], t[1], encodeValue(t[2])).changes > 0) removed.push(t);
      }
      for (const t of delta.added) {
        if (this.#stmt.insert!.run(t[0], t[1], encodeValue(t[2]), group).changes > 0) added.push(t);
      }

      const effective = { added, removed };
      if (isEmptyDelta(effective)) {
        this.#db.exec("COMMIT");
        return null;
      }

      for (const subject of touched) {
        const left = this.#stmt.subjectLeft!.get(subject);
        if (left === undefined) {
          this.#stmt.subjectGroupDel!.run(subject);
          this.#groupCache.set(subject, null);
        } else {
          this.#stmt.subjectGroupSet!.run(subject, group);
          this.#groupCache.set(subject, group);
        }
      }

      const entry: LogEntry = {
        version: this.groupVersion(group) + 1,
        group,
        delta: effective,
        actor,
        at: Date.now(),
      };
      this.#stmt.appendLog!.run(group, entry.version, actor, entry.at, JSON.stringify(effective));
      this.#db.exec("COMMIT");
      return entry;
    } catch (cause) {
      this.#db.exec("ROLLBACK");
      throw cause;
    }
  }

  entriesSince(group: Id, since: number): LogEntry[] | null {
    if (since < this.#floor(group)) return null;
    const rows = this.#stmt.logSince!.all(group, since) as {
      group_id: string; version: number; actor: string; at: number; delta: string;
    }[];
    return rows.map((r) => ({
      version: r.version,
      group: r.group_id,
      actor: r.actor,
      at: r.at,
      delta: JSON.parse(r.delta) as Delta,
    }));
  }

  compact(group: Id, upTo: number): void {
    const latest = this.latestSnapshot(group);
    const floor = compactionFloor(upTo, this.groupVersion(group), latest?.version ?? null);
    if (floor <= this.#floor(group)) return;
    this.#db.exec("BEGIN");
    try {
      this.#stmt.logCompact!.run(group, floor);
      this.#stmt.metaSet!.run(`floor:${group}`, String(floor));
      this.#db.exec("COMMIT");
    } catch (cause) {
      this.#db.exec("ROLLBACK");
      throw cause;
    }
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
    const shape = clauses.join(" AND ") || "1=1";
    let statement = this.#rangeStatements.get(shape);
    if (!statement) {
      statement = this.#db.prepare(
        `SELECT subject, predicate, object FROM triples WHERE predicate = ? AND ${shape}`,
      );
      this.#rangeStatements.set(shape, statement);
    }
    const rows = statement.all(...args) as { subject: string; predicate: string; object: string }[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  #rangeStatements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  matchSubjects(subjects: Id[], predicate: Id): Triple[] {
    const rows = this.#stmt.subjectsIn!.all(JSON.stringify(subjects), predicate) as {
      subject: string; predicate: string; object: string;
    }[];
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
    const rows = (
      after
        ? this.#stmt[direction === "desc" ? "topDescAfter" : "topAscAfter"]!.all(
            ids, predicate, after.key, after.key, after.id, take,
          )
        : this.#stmt[direction === "desc" ? "topDesc" : "topAsc"]!.all(ids, predicate, take)
    ) as { subject: string; predicate: string; object: string }[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  snapshot(): { version: number; triples: Triple[] } {
    return { version: this.version, triples: this.match([undefined, undefined, undefined]) };
  }

  latestSnapshot(group: Id): { version: number; triples: Triple[] } | null {
    const row = this.#stmt.snapshotLatest!.get(group) as { version: number; body: string } | undefined;
    if (!row) return null;
    return { version: row.version, triples: decodeSnapshot(row.body).triples };
  }

  snapshotVersions(group: Id): number[] {
    return (this.#stmt.snapshotVersions!.all(group) as { version: number }[]).map((row) => row.version);
  }

  putSnapshot(group: Id, version: number, triples: Triple[]): void {
    this.ensureGroup(group);
    this.#db.exec("BEGIN");
    try {
      this.#stmt.snapshotPut!.run(group, version, encodeSnapshot(group, version, triples));
      const versions = this.snapshotVersions(group);
      for (const old of versions.slice(SNAPSHOTS_KEPT)) this.#stmt.snapshotDelete!.run(group, old);
      this.#db.exec("COMMIT");
    } catch (cause) {
      this.#db.exec("ROLLBACK");
      throw cause;
    }
  }

  snapshotGroup(group: Id): { version: number; triples: Triple[] } {
    const rows = this.#stmt.byGroup!.all(group) as {
      subject: string; predicate: string; object: string;
    }[];
    return {
      version: this.groupVersion(group),
      triples: rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]),
    };
  }

  tail(limit: number): LogEntry[] {
    // OFFSET math: count then skip. A small operator view, not a hot path.
    const count = this.#db.prepare("SELECT COUNT(*) AS n FROM log").get() as { n: number };
    const offset = Math.max(0, count.n - limit);
    const rows = this.#stmt.tail!.all(limit, offset) as {
      group_id: string; version: number; actor: string; at: number; delta: string;
    }[];
    return rows.map((r) => ({
      version: r.version,
      group: r.group_id,
      actor: r.actor,
      at: r.at,
      delta: JSON.parse(r.delta) as Delta,
    }));
  }

  close(): void {
    this.#db.close();
  }
}
