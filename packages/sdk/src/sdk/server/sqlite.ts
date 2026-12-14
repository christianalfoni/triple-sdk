/**
 * SPEC §5 — the durable storage adapter, on Node's built-in SQLite.
 *
 * The same four-method contract as MemoryStorage, made durable: a `triples` table
 * (the STORE), a `log` table (the LOG), and `apply()` as ONE SQL transaction across
 * both — the atomicity the interface demands, now enforced by the database.
 * A commit is durable once its WAL is flushed; see below for who flushes it.
 *
 * Checkpoints, which copy the WAL back into the database file and fsync it,
 * run on a worker thread with its own connection. SQLite's default runs one
 * inside whichever commit pushes the WAL past 1,000 pages, on the main
 * thread: on a Linux CI runner that commit took 100 to 370 ms, and every
 * update and confirmation waited behind it.
 *
 * The commit's own WAL flush is ours, not SQLite's: the connection runs at
 * `synchronous = NORMAL`, and after each commit we `fdatasync` the WAL file,
 * which is what `synchronous = FULL` does in WAL mode. `applyMany` does it
 * inline. With `{ defer: true }` it is left to `sync()`, which flushes on a
 * libuv thread, so a slow disk no longer stops the event loop; the server
 * releases nothing that depends on those commits until `sync()` resolves.
 *
 * `node:sqlite` is synchronous, which is why this adapter exists before Postgres:
 * it slots into the synchronous StorageAdapter contract untouched. Postgres forces
 * the async-adapter refactor (§11.1).
 *
 * Durability changes one semantic: the EPOCH survives restarts. A fresh in-memory
 * server is a new history (epoch = process start); a reopened database is the SAME
 * history, so the epoch is minted once and persisted — reconnecting clients replay
 * the log across a server restart instead of resyncing from scratch.
 */

import { journalWrite } from "../shared/journal.ts";
import { forgetActor, isActorSubject } from "../shared/actor.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { closeSync, fdatasync, fdatasyncSync, openSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { StorageAdapter } from "../shared/storage.ts";
import { isEmptyDelta } from "../shared/types.ts";
import type { Delta, Id, LogEntry, Pattern, Triple } from "../shared/types.ts";
import { decodeValue, encodeValue } from "../shared/value.ts";
import { tracePhase } from "./writetrace.ts";

/** Runs in the checkpoint worker: a PASSIVE checkpoint every second, which never blocks writers. */
const CHECKPOINTER = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 1000");
const timer = setInterval(() => {
  const began = performance.now();
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  } catch {}
  parentPort.postMessage(performance.now() - began);
}, workerData.everyMs);
parentPort.on("message", () => {
  clearInterval(timer);
  db.close();
  parentPort.close();
});
`;

/** Entries kept of each cache before starting over. */
const FIELD_CACHE = 500_000;
const COUNT_CACHE = 10_000;
const ROW_CACHE = 100_000;

export class SqliteStorage implements StorageAdapter {
  readonly #db: DatabaseSync;
  readonly epoch: number;
  readonly #checkpointer: Worker | undefined;

  readonly #stmt: Record<string, StatementSync>;

  /**
   * `reader`: a second connection to a file another storage writes, for a
   * worker thread that runs queries. It writes nothing; `beginRead` opens a
   * snapshot and catches its caches up from the log first.
   */
  readonly reader: boolean;

  constructor(path: string, options?: { reader?: boolean }) {
    this.reader = options?.reader === true;
    this.#db = this.reader ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
    this.#path = path === ":memory:" || path === "" ? undefined : path;
    if (!this.reader) this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS triples (
        subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL,
        PRIMARY KEY (subject, predicate, object)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_po ON triples (predicate, object);
      -- An index on the value alone served no read: every lookup names a
      -- predicate. It cost a third of the file and slowed every insert.
      DROP INDEX IF EXISTS idx_o;
      CREATE TABLE IF NOT EXISTS log (
        version INTEGER PRIMARY KEY, actorId TEXT NOT NULL,
        at INTEGER NOT NULL, delta TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    // A database in memory has no WAL to checkpoint; a reader leaves it to the writer.
    if (!this.reader && path !== ":memory:" && path !== "") {
      // SQLite's own checkpoint stays as a backstop, at 10,000 pages (about
      // 40 MB) instead of 1,000, for a burst the worker has not caught up on.
      // A WAL grown by a burst is cut back to 4 MB once it is reused.
      this.#db.exec("PRAGMA wal_autocheckpoint = 10000; PRAGMA journal_size_limit = 4194304");
      const worker = new Worker(CHECKPOINTER, { eval: true, workerData: { path, everyMs: 1_000 } });
      worker.on("message", (ms: number) => tracePhase("checkpoint", ms));
      // A failed checkpointer leaves the WAL growing, not the data wrong.
      // Hand checkpoints back to SQLite's own.
      worker.on("error", () => {
        try {
          this.#db.exec("PRAGMA wal_autocheckpoint = 1000");
        } catch {
          // Already closed.
        }
      });
      worker.unref();
      this.#checkpointer = worker;
    }

    this.#stmt = {
      metaGet: this.#db.prepare("SELECT value FROM meta WHERE key = ?"),
      metaSet: this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      insert: this.#db.prepare("INSERT OR IGNORE INTO triples VALUES (?, ?, ?)"),
      remove: this.#db.prepare(
        "DELETE FROM triples WHERE subject = ? AND predicate = ? AND object = ?",
      ),
      appendLog: this.#db.prepare("INSERT INTO log VALUES (?, ?, ?, ?)"),
      maxVersion: this.#db.prepare("SELECT MAX(version) AS v FROM log"),
      logSince: this.#db.prepare("SELECT * FROM log WHERE version > ? ORDER BY version"),
      logCompact: this.#db.prepare("DELETE FROM log WHERE version <= ?"),
      all: this.#db.prepare("SELECT * FROM triples"),
      s: this.#db.prepare("SELECT * FROM triples WHERE subject = ?"),
      sp: this.#db.prepare("SELECT * FROM triples WHERE subject = ? AND predicate = ?"),
      spo: this.#db.prepare(
        "SELECT * FROM triples WHERE subject = ? AND predicate = ? AND object = ?",
      ),
      so: this.#db.prepare("SELECT * FROM triples WHERE subject = ? AND object = ?"),
      p: this.#db.prepare("SELECT * FROM triples WHERE predicate = ?"),
      po: this.#db.prepare("SELECT * FROM triples WHERE predicate = ? AND object = ?"),
      o: this.#db.prepare("SELECT * FROM triples WHERE object = ?"),
      // json_each turns an id array into a table: ONE cached statement regardless
      // of how many subjects — statement preparation was 95% of the chunked cost.
      // CROSS JOIN pins the join order (SQLite's documented lever): the id list
      // DRIVES with PK seeks; letting the planner flip it means probing an
      // unindexed ephemeral table once per row of the predicate. That hangs.
      countPo: this.#db.prepare(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM triples WHERE predicate = ? AND object = ? LIMIT ?)",
      ),
      valueIn: this.#db.prepare(
        `SELECT t.subject, t.predicate, t.object FROM json_each(?) AS j
         CROSS JOIN triples AS t
         WHERE t.subject = j.value AND t.predicate = ? AND t.object = ?`,
      ),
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
    };

    // The epoch is part of the DATA's identity, so it lives with the data (§7.3).
    const stored = this.#meta("epoch");
    this.epoch = stored !== undefined ? Number(stored) : Date.now();
    if (stored === undefined && !this.reader) {
      this.#stmt.metaSet!.run("epoch", String(this.epoch));
      this.#syncNow();
    }
  }

  /** The database file, for a reader on another thread; undefined in memory. */
  get path(): string | undefined {
    return this.#path;
  }

  /** The last version a reader's caches were caught up to. */
  #seen: number | undefined;

  /**
   * A reader opens one snapshot for a whole run: everything it reads is as of
   * one version, which it reports as `version`. The log since the last
   * snapshot says which cached rows, fields and counts are now stale.
   */
  beginRead(): void {
    if (!this.reader) throw new Error("beginRead is for a reader.");
    this.#db.exec("BEGIN");
    // The first read fixes the snapshot.
    const row = this.#stmt.maxVersion!.get() as { v: number | null };
    const version = row.v ?? this.#floor;
    this.#catchUp(version);
    this.#version = version;
  }

  endRead(): void {
    this.#db.exec("COMMIT");
    this.#version = undefined;
  }

  #catchUp(version: number): void {
    const seen = this.#seen;
    this.#seen = version;
    // Nothing cached yet, or nothing new.
    if (seen === undefined || version <= seen) return;
    const rows = this.#stmt.logSince!.all(seen) as { version: number; delta: string }[];
    // Compacted past what this reader saw: start over.
    if (rows.length === 0 || rows[0]!.version !== seen + 1) {
      this.#fields.clear();
      this.#rows.clear();
      this.#counts.clear();
    }
    for (const entry of rows) {
      if (entry.version > version) break;
      const delta = JSON.parse(entry.delta) as Delta;
      for (const triple of [...delta.added, ...delta.removed]) {
        this.#forget(triple);
        if (isActorSubject(triple[0])) forgetActor(this, triple[0]);
      }
      journalWrite(this, entry.version, delta);
    }
  }

  #meta(key: string): string | undefined {
    const row = this.#stmt.metaGet!.get(key) as { value: string } | undefined;
    return row?.value;
  }

  get #floor(): number {
    return Number(this.#meta("floor") ?? 0);
  }

  /**
   * Read once from the log, then kept: this storage is the file's one writer,
   * and only `applyMany` moves it. Callers read the version on every access
   * check (it keys their caches), so a query per read was a query per row.
   */
  #version: number | undefined;
  /** The database file, or undefined in memory, where there is no WAL to flush. */
  readonly #path: string | undefined;
  /** A read-only handle on the WAL file, opened once it exists, for fdatasync. */
  #walFd: number | undefined;
  /** A deferred commit has not been flushed yet. */
  #unsynced = false;

  #wal(): number | undefined {
    if (this.#walFd !== undefined || this.#path === undefined) return this.#walFd;
    try {
      this.#walFd = openSync(`${this.#path}-wal`, "r");
    } catch {
      // No WAL yet: nothing has been written to flush.
    }
    return this.#walFd;
  }

  /** Flush the WAL now, on this thread. */
  #syncNow(): void {
    const fd = this.#wal();
    if (fd !== undefined) fdatasyncSync(fd);
    this.#unsynced = false;
  }

  sync(): Promise<void> {
    const fd = this.#wal();
    if (!this.#unsynced || fd === undefined) return Promise.resolve();
    this.#unsynced = false;
    const began = performance.now();
    return new Promise((resolve, reject) => {
      fdatasync(fd, (error) => {
        tracePhase("fsync", performance.now() - began);
        if (error) reject(error);
        else resolve();
      });
    });
  }

  get version(): number {
    if (this.#version === undefined) {
      const row = this.#stmt.maxVersion!.get() as { v: number | null };
      this.#version = row.v ?? this.#floor;
    }
    return this.#version;
  }

  /**
   * Reads of one row's field, and capped counts of one value, kept until a
   * write changes them. Runs re-read the same rows after every write (each
   * re-run loads its rows' fields; each find counts its equalities to pick
   * one): at 1,000 clients those SQLite reads were a fifth of the server's
   * time. This store makes every write, so it drops exactly what each one
   * touched.
   */
  readonly #fields = new Map<string, Triple[]>();
  /** By predicate and encoded value, then by cap. */
  readonly #counts = new Map<string, Map<number, number>>();
  /** Every triple of a subject: `match([s, _, _])`, a whole row, by subject. */
  readonly #rows = new Map<Id, Triple[]>();

  #forget(triple: Triple): void {
    this.#rows.delete(triple[0]);
    this.#fields.delete(`${triple[0]}\u0000${triple[1]}`);
    this.#counts.delete(`${triple[1]}\u0000${encodeValue(triple[2])}`);
  }

  #remember(subject: Id, predicate: Id, triples: Triple[]): void {
    if (this.#fields.size >= FIELD_CACHE) this.#fields.clear();
    this.#fields.set(`${subject}\u0000${predicate}`, triples);
  }

  match([s, p, o]: Pattern): Triple[] {
    if (s !== undefined && p !== undefined) {
      const key = `${s}\u0000${p}`;
      let triples = this.#fields.get(key);
      if (!triples) {
        triples = (this.#stmt.sp!.all(s, p) as { subject: string; predicate: string; object: string }[]).map(
          (r): Triple => [r.subject, r.predicate, decodeValue(r.object)],
        );
        this.#remember(s, p, triples);
      }
      if (o === undefined) return triples.slice();
      const encoded = encodeValue(o);
      return triples.filter((triple) => encodeValue(triple[2]) === encoded);
    }
    // A whole row: loading a row a query shows, or a rule reads, asked SQLite
    // dozens of times per write. Cached like a field, dropped when written.
    if (s !== undefined && p === undefined && o === undefined) {
      let row = this.#rows.get(s);
      if (!row) {
        row = (this.#stmt.s!.all(s) as { subject: string; predicate: string; object: string }[]).map(
          (r): Triple => [r.subject, r.predicate, decodeValue(r.object)],
        );
        if (this.#rows.size >= ROW_CACHE) this.#rows.clear();
        this.#rows.set(s, row);
      }
      return row.slice();
    }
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

  apply(delta: Delta, actorId: Id): LogEntry | null {
    const [entry] = this.applyMany([{ delta, actorId }]);
    return entry ?? null;
  }

  /**
   * One BEGIN/COMMIT for every delta in the batch, so callers that arrived
   * together share a single WAL flush. Each delta still gets its own version.
   */
  applyMany(items: readonly { delta: Delta; actorId: Id }[], options?: { defer?: boolean }): (LogEntry | null)[] {
    const began = performance.now();
    let version = this.version;
    this.#db.exec("BEGIN");
    try {
      const out: (LogEntry | null)[] = [];
      for (const item of items) {
        const removed: Triple[] = [];
        const added: Triple[] = [];
        for (const triple of item.delta.removed) {
          if (this.#stmt.remove!.run(triple[0], triple[1], encodeValue(triple[2])).changes > 0) removed.push(triple);
        }
        for (const triple of item.delta.added) {
          if (this.#stmt.insert!.run(triple[0], triple[1], encodeValue(triple[2])).changes > 0) added.push(triple);
        }
        const effective = { added, removed };
        if (isEmptyDelta(effective)) {
          out.push(null);
          continue;
        }
        const entry: LogEntry = {
          version: ++version,
          delta: effective,
          actorId: item.actorId,
          at: Date.now(),
        };
        this.#stmt.appendLog!.run(entry.version, item.actorId, entry.at, JSON.stringify(effective));
        out.push(entry);
      }
      const wrote = performance.now();
      this.#db.exec("COMMIT");
      this.#version = version;
      for (const entry of out) {
        if (!entry) continue;
        for (const triple of entry.delta.added) this.#forget(triple);
        for (const triple of entry.delta.removed) this.#forget(triple);
      }
      for (const entry of out) if (entry) journalWrite(this, entry.version, entry.delta);
      if (options?.defer) this.#unsynced = true;
      else this.#syncNow();
      tracePhase("wal", performance.now() - wrote);
      tracePhase("sql", wrote - began);
      return out;
    } catch (cause) {
      this.#db.exec("ROLLBACK");
      this.#version = undefined;
      throw cause;
    }
  }

  entriesSince(since: number): LogEntry[] | null {
    if (since < this.#floor) return null;
    const rows = this.#stmt.logSince!.all(since) as {
      version: number; actorId: string; at: number; delta: string;
    }[];
    return rows.map((r) => ({
      version: r.version, actorId: r.actorId, at: r.at,
      delta: JSON.parse(r.delta) as Delta,
    }));
  }

  compact(upTo: number): void {
    const floor = Math.min(upTo, this.version);
    if (floor <= this.#floor) return;
    this.#db.exec("BEGIN");
    try {
      this.#stmt.logCompact!.run(floor);
      this.#stmt.metaSet!.run("floor", String(floor));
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
    // Built per bound-shape and cached: `object` HOLDS the encoded form, so SQL
    // comparison IS value comparison, riding idx_po (§6.9).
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

  /** Capped: counting a 60,000-row value costs more than the choice it informs. */
  count(predicate: Id, encoded: string, cap: number): number {
    const key = `${predicate}\u0000${encoded}`;
    let byCap = this.#counts.get(key);
    const known = byCap?.get(cap);
    if (known !== undefined) return known;
    const n = (this.#stmt.countPo!.get(predicate, encoded, cap) as { n: number }).n;
    if (!byCap) {
      if (this.#counts.size >= COUNT_CACHE) this.#counts.clear();
      this.#counts.set(key, (byCap = new Map()));
    }
    byCap.set(cap, n);
    return n;
  }

  matchValueIn(subjects: Id[], predicate: Id, encoded: string): Triple[] {
    const rows = this.#stmt.valueIn!.all(JSON.stringify(subjects), predicate, encoded) as {
      subject: string; predicate: string; object: string;
    }[];
    return rows.map((r) => [r.subject, r.predicate, decodeValue(r.object)]);
  }

  matchSubjects(subjects: Id[], predicate: Id): Triple[] {
    const out: Triple[] = [];
    const missing: Id[] = [];
    for (const subject of new Set(subjects)) {
      const known = this.#fields.get(`${subject}\u0000${predicate}`);
      if (known) for (const triple of known) out.push(triple);
      else missing.push(subject);
    }
    if (missing.length === 0) return out;
    const rows = this.#stmt.subjectsIn!.all(JSON.stringify(missing), predicate) as {
      subject: string; predicate: string; object: string;
    }[];
    const found = new Map<Id, Triple[]>();
    for (const r of rows) {
      const triple: Triple = [r.subject, r.predicate, decodeValue(r.object)];
      out.push(triple);
      const list = found.get(r.subject);
      if (list) list.push(triple);
      else found.set(r.subject, [triple]);
    }
    // A row without the field is remembered too, as none.
    for (const subject of missing) this.#remember(subject, predicate, found.get(subject) ?? []);
    return out;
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

  close(): void {
    this.#checkpointer?.postMessage("stop");
    if (this.#unsynced) this.#syncNow();
    if (this.#walFd !== undefined) closeSync(this.#walFd);
    this.#db.close();
  }
}
