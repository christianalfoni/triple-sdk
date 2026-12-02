/**
 * SPEC §6.11 — one watched function on the client.
 *
 * The server streams the facts the function read. Local writes re-run the same
 * function against the local store (confirmed + pending) as soon as the read set
 * overlaps, and the server result replaces that when the authoritative run
 * arrives and nothing is still pending.
 */

import {
  canonicalJson,
  executeFunctionQuery,
  wireHash,
  overlapsReadSet,
  resolveFnLimits,
  type ExecutedQuery,
  type FunctionQuery,
  type SealedReadSet,
} from "../shared/fnquery.ts";
import type { AppSchema } from "../shared/schema.ts";
import type { Readable, Triple } from "../shared/types.ts";
import type { FnRequestMessage, FnResultMessage, FnUnwatchMessage, FnUpdateMessage } from "../shared/protocol.ts";
import { SchemaMismatchError } from "./transport.ts";

export type FnLiveHost = {
  schema: AppSchema;
  schemaHash: string;
  view(): Readable;
  pendingCount(): number;
  connect(): void;
  request(message: FnRequestMessage): Promise<FnResultMessage>;
  unwatch(message: FnUnwatchMessage): Promise<void>;
  replaceFacts(owner: { facts: Triple[] }, triples: Triple[], version: number): void;
  release(live: { facts: Triple[] }): void;
};

export type FnStatus = "loading" | "ready" | "error" | "outdated";

export class FunctionLive<Result> {
  readonly query: FunctionQuery<object, Result>;
  readonly args: object;
  /** Facts currently held for this watch. The client uses this when evicting. */
  facts: Triple[] = [];
  status: FnStatus = "loading";
  error?: Error;
  data: Result | undefined;
  readonly ready: Promise<void>;

  #host: FnLiveHost;
  #argsKey = "";
  #read: SealedReadSet | undefined;
  #json = "";
  #serverJson: string | undefined;
  #serverResult: Result | undefined;
  #listeners = new Set<(data: Result | undefined) => void>();
  #registered = false;
  #closed = false;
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

  subscribe(listener: (data: Result | undefined) => void): () => void {
    this.#listeners.add(listener);
    if (this.status !== "loading") listener(this.data);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    if (this.#registered) {
      this.#registered = false;
      void this.#host.unwatch({
        kind: "fnUnwatch",
        schema: this.#host.schemaHash,
        hash: wireHash(this.query.hash, this.#host.schemaHash),
        args: this.args as Record<string, unknown>,
      });
    }
    this.facts = [];
    this.#host.release(this);
  }

  markOutdated(): void {
    this.status = "outdated";
    this.#emit();
  }

  /** Epoch moved or the stream asked for a rebuild. Re-subscribe and replace facts. */
  async refresh(): Promise<void> {
    if (this.#closed || this.status === "outdated") return;
    await this.#load();
  }

  /** A local or streamed delta. Re-run only when it overlaps this read set. */
  onLocal(delta: { added: Triple[]; removed: Triple[] }): void {
    if (this.#closed || !this.#read) return;
    if (!overlapsReadSet(this.#read, delta)) return;
    void this.#rerun("local");
  }

  onServer(message: FnUpdateMessage): void {
    if (this.#closed) return;
    if (message.hash !== this.query.hash || message.argsKey !== this.#argsKey) return;
    if (message.triples) this.#host.replaceFacts(this, message.triples, message.version);
    if (message.result !== undefined) {
      this.#serverResult = message.result as Result;
      try {
        this.#serverJson = canonicalJson(message.result);
      } catch {
        this.#serverJson = undefined;
      }
    }
    void this.#rerun("server");
  }

  async #load(): Promise<void> {
    this.#host.connect();
    if (this.#registered) {
      await this.#host.unwatch({
        kind: "fnUnwatch",
        schema: this.#host.schemaHash,
        hash: wireHash(this.query.hash, this.#host.schemaHash),
        args: this.args as Record<string, unknown>,
      });
      this.#registered = false;
    }
    try {
      const response = await this.#host.request({
        kind: "fn",
        schema: this.#host.schemaHash,
        hash: wireHash(this.query.hash, this.#host.schemaHash),
        args: this.args as Record<string, unknown>,
        watch: true,
      });
      if (this.#closed) {
        await this.#host.unwatch({
          kind: "fnUnwatch",
          schema: this.#host.schemaHash,
          hash: wireHash(this.query.hash, this.#host.schemaHash),
          args: this.args as Record<string, unknown>,
        });
        return;
      }
      this.#registered = true;
      this.#argsKey = response.argsKey;
      this.#host.replaceFacts(this, response.triples, response.version);
      this.#serverResult = response.result as Result;
      this.#serverJson = canonicalJson(response.result);
      this.#assign(response.result as Result, false);
      await this.#rerun("server");
      if (this.#closed) return;
      this.status = "ready";
      this.error = undefined;
    } catch (cause) {
      if (this.#closed) return;
      this.status = cause instanceof SchemaMismatchError ? "outdated" : "error";
      this.error = cause instanceof Error ? cause : new Error(String(cause));
      if (cause instanceof SchemaMismatchError) this.#host.connect();
    }
    this.#emit();
    this.#ready();
  }

  async #rerun(reason: "local" | "server"): Promise<void> {
    const generation = ++this.#generation;
    let out: ExecutedQuery;
    try {
      out = await executeFunctionQuery({
        query: this.query as FunctionQuery<object, unknown>,
        args: this.args,
        store: this.#host.view(),
        schema: this.#host.schema,
        limits: resolveFnLimits({ maxKeys: Number.MAX_SAFE_INTEGER }),
        widen: false,
      });
    } catch (cause) {
      if (generation !== this.#generation || this.#closed) return;
      this.status = "error";
      this.error = cause instanceof Error ? cause : new Error(String(cause));
      this.#emit();
      return;
    }
    if (generation !== this.#generation || this.#closed) return;
    this.#read = out.read;
    const pending = this.#host.pendingCount() > 0;
    if (reason === "server" && !pending && this.#serverJson !== undefined && out.resultJson !== this.#serverJson) {
      // The authoritative result wins once nothing local is in flight. A function
      // that read the clock or Math.random can disagree with itself; the server's
      // value is the one subscribers keep.
      this.#assign(this.#serverResult as Result, true);
      return;
    }
    this.#assign(out.result as Result, true);
  }

  #assign(result: Result, emit: boolean): void {
    let json: string;
    try {
      json = canonicalJson(result);
    } catch {
      json = "";
    }
    const changed = json !== this.#json;
    this.data = result;
    this.#json = json;
    if (emit && changed && this.status !== "loading") this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.data);
  }
}
