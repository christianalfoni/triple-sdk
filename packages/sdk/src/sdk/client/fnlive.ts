/**
 * SPEC §6.11 — one watched function on the client.
 *
 * Run locally against the triples already synced for this read set. If every
 * key is covered, the result is `local` until the server agrees (`confirmed`).
 * A key that was never synced is provisional: keep the previous result rather
 * than flash an empty one. Local writes re-run immediately; ack and reject rebase.
 */

import { ConnectionLost } from "./transport.ts";
import {
  argsKey,
  applyResultPatch,
  canonicalJson,
  hashResult,
  executeFunctionQuery,
  overlapsReadSet,
  readSetFromCovered,
  resolveFnLimits,
  wireHash,
  type ExecutedQuery,
  type FunctionQuery,
  type SealedReadSet,
} from "../shared/fnquery.ts";
import type { BuiltSchema } from "../shared/schema.ts";
import type { Readable, Triple } from "../shared/types.ts";
import type { FnRequestMessage, FnResultMessage, FnUnwatchMessage, FnUpdateMessage } from "../shared/protocol.ts";
import { SchemaMismatchError } from "./transport.ts";
import { encodeValue } from "../shared/value.ts";

export type FnSyncPatch = {
  cursor: number;
  reset?: boolean;
  triples?: Triple[];
  added?: Triple[];
  removed?: Triple[];
  covered?: string[];
  /** With a widened read set: the keys as read. What the client holds. */
  exact?: string[];
};

/** How soon a watch whose request a dropped connection cut off asks again, when already reconnected. */
const RETRY_MS = 50;

export type FnLiveHost = {
  schema: BuiltSchema;
  schemaHash: string;
  actorId?: string;
  /** False until the persisted cache has been read. */
  booted(): boolean;
  whenReady(): Promise<void>;
  view(): Readable;
  /** Nothing synced and nothing pending: a local run cannot be covered. */
  empty(): boolean;
  pendingCount(): number;
  /** A pending optimistic delta touches this read set. */
  pendingOverlaps(read: SealedReadSet): boolean;
  connect(): void;
  /** Connected now: a request sent now goes out on a live connection. */
  connected(): boolean;
  /** Which connection is open now (see `Transport.connection`). */
  connection(): number;
  request(message: FnRequestMessage): Promise<FnResultMessage>;
  unwatch(message: FnUnwatchMessage): Promise<void>;
  applySync(live: FunctionLive<any>, patch: FnSyncPatch): void;
  covers(read: SealedReadSet): boolean;
  /** Is this read-set key one the server recorded (or one still in grace)? */
  knows(key: string): boolean;
  /** Schema change kept triples that the server has not reaffirmed yet. */
  unconfirmed(): boolean;
  noteCovered(): void;
  cursorFor(hash: string, argsKey: string): number | undefined;
  /** The facts a closed watch on this query and args left, now held for this one; with them its cursor still holds. */
  adoptParked(hash: string, argsKey: string): { facts: Triple[]; run?: number } | undefined;
  rememberCursor(hash: string, argsKey: string, cursor: number): void;
  reindex(live: FunctionLive<any>, read: SealedReadSet | undefined): void;
  release(live: FunctionLive<any>): void;
};

export type FnStatus = "loading" | "local" | "confirmed" | "provisional" | "error" | "outdated";

export class FunctionLive<Result> {
  readonly query: FunctionQuery<object, Result>;
  readonly args: object;
  /** Triples this watch is holding. Refcounted by the client. */
  facts: Triple[] = [];
  /**
   * The server run this watch follows (`FnUpdateMessage.run`). Versions are
   * a run's own; one from another run (the caller was moved, their answers
   * changed) replaces what this shows, whatever its version.
   */
  #run: number | undefined;

  /** Older than what this watch shows, from the run it follows: a late message, to skip. */
  #stale(message: { run?: number; cursor: number }): boolean {
    const sameRun = message.run === undefined || this.#run === undefined || message.run === this.#run;
    return sameRun && this.cursor !== undefined && message.cursor < this.cursor;
  }
  /** Keys the server said this sync covers. */
  syncedKeys: string[] = [];
  /** The read set the server last sent; an update without one keeps it. */
  #cover: { covered: string[]; exact: boolean } | undefined;
  /** Point keys currently indexed for local invalidation. */
  indexedKeys: string[] = [];
  cursor: number | undefined;
  status: FnStatus = "loading";
  error?: Error;
  data: Result | undefined;
  readonly ready: Promise<void>;

  #host: FnLiveHost;
  #argsKey = "";
  #read: SealedReadSet | undefined;
  #json = "";
  #serverJson: string | undefined;
  /** `hashResult(#serverJson)`, once worked out: the base a patch names. */
  #serverHash: string | undefined;
  #serverResult: Result | undefined;
  #listeners = new Set<(data: Result | undefined) => void>();
  #registered = false;
  /** The connection the server holds this watch on. */
  #registeredOn = -1;
  #closed = false;
  #settled = false;
  #generation = 0;
  #ready!: () => void;

  constructor(host: FnLiveHost, query: FunctionQuery<object, Result>, args: object) {
    this.#host = host;
    this.query = query;
    this.args = args;
    this.ready = new Promise((resolve) => {
      this.#ready = resolve;
    });
    void this.#load();
  }

  readSet(): SealedReadSet | undefined {
    return this.#read;
  }

  subscribe(listener: (data: Result | undefined) => void): () => void {
    this.#listeners.add(listener);
    if (this.status === "local" || this.status === "confirmed") listener(this.data);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    // Only on the connection the watch was made on. That connection's close
    // already let go of it otherwise, and sent over the next one, the unwatch
    // took away another view's watch of the same query: in the 1000-user
    // simulator a person's board stopped updating after a reconnect storm
    // while it showed live.
    const here = this.#registered && this.#registeredOn === this.#host.connection();
    this.#registered = false;
    if (here) {
      void this.#host.unwatch({
        kind: "fnUnwatch",
        schema: this.#host.schemaHash,
        hash: wireHash(this.query.hash, this.#host.schemaHash),
        args: this.args as Record<string, unknown>,
      });
    }
    this.#host.reindex(this, undefined);
    this.#host.release(this);
  }

  markOutdated(): void {
    this.status = "outdated";
    this.#emit();
  }

  /** Re-ask with the cursor. The server diffs, or resets if the cursor aged out. */
  /** The server run its triples came from, once it has answered. */
  get run(): number | undefined {
    return this.#run;
  }

  /** Its last request was cut off by the connection: ask again when it is back. */
  awaitingConnection = false;

  async refresh(): Promise<void> {
    if (this.#closed || this.status === "outdated") return;
    await this.#load();
  }

  onLocal(delta: { added: Triple[]; removed: Triple[] }): void {
    if (this.#closed || !this.#read) return;
    if (
      !overlapsReadSet(this.#read, delta, (entity, predicate) =>
        this.#host.view().match([entity, predicate, undefined]).map((triple) => encodeValue(triple[2])),
      )
    ) {
      return;
    }
    void this.#rerun("local");
  }

  onServer(message: FnUpdateMessage): void {
    if (this.#closed) return;
    // Before the first reply the server's key for these args is not known
    // yet; an update can arrive first, and is this watch's all the same.
    if (message.hash !== this.query.hash || message.argsKey !== (this.#argsKey ?? argsKey(this.args))) return;
    if (this.#stale(message)) return;
    if (message.run !== undefined) this.#run = message.run;
    if (message.serverOnly) {
      this.#takeServerOnly(message);
      return;
    }
    let json: string | undefined;
    if (message.patch && message.result === undefined) {
      // The rows that changed, against the last server result. Applied and
      // checked against the result's hash; anything off, and the watch reloads
      // for the whole result.
      // The JSON and hash checked here are the ones kept: each update used to
      // write out the whole result three times and hash it twice, most of
      // what a client spent on a busy board.
      if (this.#serverJson !== undefined && this.#serverHash === undefined) this.#serverHash = hashResult(this.#serverJson);
      const next = this.#serverJson !== undefined && this.#serverHash === message.patch.base
        ? applyResultPatch(this.#serverResult, message.patch.splices)
        : undefined;
      let nextJson: string | undefined;
      try {
        nextJson = next === undefined ? undefined : canonicalJson(next);
      } catch {
        nextJson = undefined;
      }
      if (next === undefined || nextJson === undefined || hashResult(nextJson) !== message.resultHash) {
        this.#takeSync(message);
        void this.#load();
        return;
      }
      message = { ...message, result: next };
      json = nextJson;
    }
    const coveredBefore = this.syncedKeys;
    this.#takeSync(message);
    if (message.result !== undefined) {
      this.#serverResult = message.result as Result;
      if (json === undefined) json = this.#canonical(message.result);
      this.#serverJson = json;
      this.#serverHash = message.patch ? message.resultHash : undefined;
    }
    // Same read set and no optimistic write: the server already computed the
    // result. Painting it skips another walk of every row in the list.
    const coveredNow = this.syncedKeys;
    const sameCover =
      this.#read !== undefined &&
      coveredBefore.length === coveredNow.length &&
      coveredBefore.every((key, index) => key === coveredNow[index]);
    if (sameCover && this.#host.pendingCount() === 0) {
      if (message.result !== undefined) {
        this.status = "confirmed";
        this.error = undefined;
        this.#assign(message.result as Result, true, json);
      }
      return;
    }
    // A new read set: the server sent it with the result, as it does on the
    // first answer. Take it, rather than re-running the query here just to
    // find it out: on a large list that re-run, on every update, was most of
    // what a client spent. Only an optimistic write it overlaps needs the
    // local run, to keep that write applied.
    const cover = message.covered !== undefined ? { covered: message.covered, exact: message.exact !== undefined } : this.#cover;
    if (message.result !== undefined && cover !== undefined) {
      const read = readSetFromCovered(cover.covered, cover.exact);
      if (!this.#host.pendingOverlaps(read)) {
        this.#read = read;
        this.#host.reindex(this, read);
        this.status = "confirmed";
        this.error = undefined;
        this.#assign(message.result as Result, true, json);
        return;
      }
    }
    void this.#rerun("server");
  }

  async #load(): Promise<void> {
    if (!this.#host.booted()) await this.#host.whenReady();
    if (this.#closed) return;
    this.#host.connect();
    const local = this.#host.empty() ? undefined : await this.#execute();
    const covered = local !== undefined && this.#host.covers(local.read);
    // Unconfirmed triples from a schema change paint now. Covered keys were
    // cleared, so this watch still asks the server, and that answer replaces them.
    if (!this.#closed && local && (covered || this.#host.unconfirmed())) {
      this.#read = local.read;
      this.#host.reindex(this, local.read);
      this.#assign(local.result as Result, false);
      this.status = covered ? "local" : "provisional";
      this.#emit();
      if (covered) this.#settle();
    } else if (!this.#serverJson) {
      this.status = "provisional";
    }
    let since = this.cursor;
    // Which run `since` is a version of, when known: the server answers a
    // cursor from another run with everything.
    let sinceRun = this.#run;
    if (since === undefined) {
      // A cursor left by a closed watch: take over its facts first, so a reply
      // of "nothing changed since" has them to stand on.
      sinceRun = undefined;
      if (this.facts.length === 0) {
        const parked = this.#host.adoptParked(this.query.hash, argsKey(this.args));
        if (parked) {
          this.facts = parked.facts;
          sinceRun = parked.run;
        }
      }
      since = this.#host.cursorFor(this.query.hash, argsKey(this.args));
    }
    this.awaitingConnection = false;
    // A resume on the connection that holds the watch adds no watch on the
    // server; any other request adds one. Each watch the server holds gets one
    // unwatch: `close` sends the one for the watch already held, and a reply
    // that arrives after `close` the one for the watch it added.
    const resumed = this.#registered;
    const resumedOn = this.#registeredOn;
    try {
      const response = await this.#host.request({
        kind: "fn",
        schema: this.#host.schemaHash,
        hash: wireHash(this.query.hash, this.#host.schemaHash),
        args: this.args as Record<string, unknown>,
        watch: true,
        ...(since !== undefined ? { since } : {}),
        ...(since !== undefined && sinceRun !== undefined ? { run: sinceRun } : {}),
        ...(this.#registered ? { resume: true } : {}),
        patches: true,
      });
      // The reply came over the connection open now: a socket that closed
      // after replying is followed by a new one only turns of the loop later.
      const on = this.#host.connection();
      if (this.#closed) {
        const added = !(resumed && resumedOn === on);
        if (added) {
          await this.#host.unwatch({
            kind: "fnUnwatch",
            schema: this.#host.schemaHash,
            hash: wireHash(this.query.hash, this.#host.schemaHash),
            args: this.args as Record<string, unknown>,
          });
        }
        return;
      }
      this.#registered = true;
      this.#registeredOn = on;
      this.#argsKey = response.argsKey;
      // An update newer than this reply arrived while it was in flight: the
      // server re-ran between answering and the reply being handled here.
      // Applying the reply would put the older result back, for good.
      if (this.#stale(response)) {
        this.#settle();
        return;
      }
      if (response.run !== undefined) this.#run = response.run;
      if (response.serverOnly) {
        this.#takeServerOnly(response);
        this.#settle();
        return;
      }
      this.#takeSync(response);
      this.#serverResult = response.result as Result;
      this.#serverJson = canonicalJson(response.result);
      this.#serverHash = undefined;
      // The triples are stored either way. With nothing pending that touches
      // this read set, the server result is already the answer: index the
      // covered keys and paint it. A later update does the same when the cover
      // is unchanged. An overlapping optimistic write still re-runs locally so
      // the pending layer stays applied.
      const read = readSetFromCovered(response.covered, response.widened === true);
      const affects = response.covered !== undefined
        ? this.#host.pendingOverlaps(read)
        : this.#host.pendingCount() > 0;
      if (response.covered !== undefined && !affects) {
        this.#read = read;
        this.#host.reindex(this, read);
        this.status = "confirmed";
        this.error = undefined;
        this.#assign(response.result as Result, false);
      } else {
        await this.#rerun("server");
        if (this.#closed || this.status === "error") {
          this.#settle();
          return;
        }
        if (this.#host.pendingCount() === 0) this.status = "confirmed";
        this.error = undefined;
      }
    } catch (cause) {
      if (this.#closed) return;
      if (cause instanceof ConnectionLost) {
        // Not an answer: the client asks again when it reconnects. What it
        // shows meanwhile (a local run, or an earlier result) stays.
        this.awaitingConnection = true;
        // The old connection's close can come after the new one is up and
        // its greeting handled, which asked every waiting watch again; this
        // one was not waiting yet, and would have stayed provisional.
        if (this.#host.connected()) {
          setTimeout(() => {
            if (!this.#closed && this.awaitingConnection && this.#host.connected()) void this.#load();
          }, RETRY_MS);
        }
        this.#settle();
        return;
      }
      this.status = cause instanceof SchemaMismatchError ? "outdated" : "error";
      this.error = cause instanceof Error ? cause : new Error(String(cause));
    }
    this.#emit();
    this.#settle();
  }

  async #rerun(reason: "local" | "server"): Promise<void> {
    const generation = ++this.#generation;
    const out = await this.#execute();
    if (generation !== this.#generation || this.#closed || !out) return;
    this.#read = out.read;
    this.#host.reindex(this, out.read);
    const covered = this.#host.covers(out.read);
    const pending = this.#host.pendingCount() > 0;
    const matchesServer = this.#serverJson !== undefined && out.resultJson === this.#serverJson;
    if (!covered) {
      // Nothing of this client's own is pending: the store holds only what
      // the server sent, and the server's result for this watch is the
      // answer, sent again when it changes. A local run it does not cover
      // (a rule asked whose an issue is, which the server asks of its
      // callers rather than keeping as a key) made the watch provisional,
      // and with nothing changed on the server, nothing confirmed it again.
      if (this.#serverResult !== undefined && (reason === "server" || this.#host.pendingCount() === 0)) {
        this.status = "confirmed";
        this.error = undefined;
        this.#assign(this.#serverResult as Result, true);
        return;
      }
      this.status = "provisional";
      return;
    }
    if (reason === "server" && !pending && !matchesServer) {
      this.status = "confirmed";
      this.error = undefined;
      this.#assign(this.#serverResult as Result, true);
      return;
    }
    this.status = pending || !matchesServer ? "local" : "confirmed";
    this.error = undefined;
    this.#assign(out.result as Result, true);
  }

  async #execute(): Promise<ExecutedQuery | undefined> {
    try {
      return await executeFunctionQuery({
        query: this.query as FunctionQuery<object, unknown>,
        args: this.args,
        store: this.#host.view(),
        schema: this.#host.schema,
        actorId: this.#host.actorId,
        limits: resolveFnLimits({ maxKeys: Number.MAX_SAFE_INTEGER }),
        widen: false,
        knows: (key) => this.#host.knows(key),
      });
    } catch (cause) {
      if (this.#closed) return undefined;
      this.status = "error";
      this.error = cause instanceof Error ? cause : new Error(String(cause));
      this.#emit();
      return undefined;
    }
  }

  #takeSync(message: FnSyncPatch & { argsKey?: string }): void {
    this.#host.applySync(this, message);
    this.cursor = message.cursor;
    if (message.covered) {
      this.#cover = { covered: message.covered, exact: message.exact !== undefined };
      // A widened read set wakes on whole attributes, which says nothing about
      // which rows are here. The exact keys, when sent, are what is held.
      this.syncedKeys = message.exact ?? message.covered;
      this.#host.noteCovered();
    }
    this.#host.rememberCursor(this.query.hash, argsKey(this.args), message.cursor);
  }

  /**
   * A result the server sends without its triples (`serverOnly`): shown as
   * is. This watch holds no triples, indexes no read set, and claims no keys
   * as covered, so no local write re-runs it here; the server's next result
   * is the next answer.
   */
  #takeServerOnly(message: FnSyncPatch & { result?: unknown; resultHash?: string }): void {
    this.#host.applySync(this, message);
    this.cursor = message.cursor;
    if (this.syncedKeys.length > 0) {
      this.syncedKeys = [];
      this.#host.noteCovered();
    }
    this.#host.rememberCursor(this.query.hash, argsKey(this.args), message.cursor);
    this.#read = undefined;
    this.#host.reindex(this, undefined);
    this.#serverResult = message.result as Result;
    const json = message.result === undefined ? undefined : this.#canonical(message.result);
    this.#serverJson = json;
    this.#serverHash = undefined;
    this.status = "confirmed";
    this.error = undefined;
    this.#assign(message.result as Result, false, json);
    this.#emit();
  }

  /** `canonicalJson`, or undefined for a result it cannot write out. */
  #canonical(value: unknown): string | undefined {
    try {
      return canonicalJson(value);
    } catch {
      return undefined;
    }
  }

  /** `known`: the result's `canonicalJson`, when the caller already has it. */
  #assign(result: Result, emit: boolean, known?: string): void {
    const json = known ?? this.#canonical(result) ?? "";
    const changed = json !== this.#json;
    this.data = result;
    this.#json = json;
    if (emit && changed && (this.status === "local" || this.status === "confirmed")) this.#emit();
  }

  #settle(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#ready();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.data);
  }
}
