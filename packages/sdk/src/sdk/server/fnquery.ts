/**
 * SPEC §6.11 — server side of function queries.
 *
 * The registry is the only thing that can run. A request is `{ hash, args }`;
 * an unknown hash is an error. There is no path that evaluates a string.
 *
 * Watches with the same hash, the same args, and the same access class share
 * one execution. With no policy every caller is one class. With a policy the
 * class is the actor: a `read` closure may branch on `ctx.actor.id`, and this
 * runtime does not try to prove that two actors see the same world.
 *
 * A commit probes the topic index by hash: (E), (E, A), (A, V), (Model, A),
 * and — only for that attribute — the sorted ranges. One write re-runs each
 * matching execution once. The new result is sent only when it changed.
 */

import { createReadFilter, canSeeSubject, type Policy } from "./policy.ts";
import type { AppSchema } from "../shared/schema.ts";
import type { StorageAdapter } from "../shared/storage.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import type { FnRequestMessage, FnResultMessage, FnUnwatchMessage, FnUpdateMessage } from "../shared/protocol.ts";
import type { Delta, Id, Readable, Triple } from "../shared/types.ts";
import { tripleKey } from "../shared/value.ts";
import {
  FnQueryError,
  KEY_ALL,
  argsKey,
  assertJsonArgs,
  defaultFnLimits,
  encodedInRange,
  executeFunctionQuery,
  hashText,
  keyAV,
  keyE,
  keyEA,
  keyMA,
  recordingReadable,
  writeChanges,
  type EncodedRange,
  type ExecutedQuery,
  type FnLimits,
  type AnyFunctionQuery,
  type QueryRegistry,
  type SealedReadSet,
} from "../shared/fnquery.ts";

export type FnServer = {
  readonly storage: StorageAdapter;
  readonly policy?: Policy;
  readonly app: AppSchema;
  readonly acceptedSchemas: ReadonlySet<string>;
};

type Send = (message: FnUpdateMessage) => void;

type Exec = {
  id: string;
  hash: string;
  args: Record<string, unknown>;
  argsKey: string;
  accessKey: string;
  query: AnyFunctionQuery;
  pointKeys: string[];
  ranges: SealedReadSet["ranges"];
  result: unknown;
  resultJson: string;
  triples: Triple[];
  factsKey: string;
  version: number;
  widened: boolean;
  actors: Map<Id, number>;
};

const emptyRegistry: QueryRegistry = { get: () => undefined };

export class FunctionQueryHost {
  readonly stats = { runs: 0, matched: 0, delivered: 0 };
  readonly #limits: FnLimits;
  readonly #registry: QueryRegistry;
  readonly #execs = new Map<string, Exec>();
  readonly #byKey = new Map<string, Set<Exec>>();
  readonly #ranges = new Map<string, { exec: Exec; range: EncodedRange }[]>();
  readonly #sends = new Map<Id, Set<Send>>();
  readonly #latest = new Map<string, FnUpdateMessage>();
  #inflight = 0;
  #idleResolve: (() => void) | undefined;

  constructor(
    private readonly server: FnServer,
    registry?: QueryRegistry,
    limits?: Partial<FnLimits>,
  ) {
    this.#registry = registry ?? emptyRegistry;
    this.#limits = { ...defaultFnLimits, ...limits };
  }

  resetStats(): void {
    this.stats.runs = 0;
    this.stats.matched = 0;
    this.stats.delivered = 0;
  }

  /** Resolves when every re-run scheduled by the writes so far has finished. */
  idle(): Promise<void> {
    if (this.#inflight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const previous = this.#idleResolve;
      this.#idleResolve = () => {
        previous?.();
        resolve();
      };
    });
  }

  attach(actor: Id, send: Send): void {
    let sends = this.#sends.get(actor);
    if (!sends) this.#sends.set(actor, (sends = new Set()));
    sends.add(send);
    const prefix = `${actor}\u0000`;
    for (const [key, message] of this.#latest) {
      if (!key.startsWith(prefix)) continue;
      send(message);
      this.#latest.delete(key);
    }
  }

  detach(actor: Id, send: Send): void {
    const sends = this.#sends.get(actor);
    if (!sends) return;
    sends.delete(send);
    if (sends.size === 0) this.#sends.delete(actor);
  }

  async run(message: FnRequestMessage, actor: Id): Promise<FnResultMessage> {
    const { query, args, id } = this.#parse(message, actor);
    const existing = this.#execs.get(id);
    if (existing) return this.#result(existing);
    const out = await this.#execute(query, args, actor);
    return this.#resultFrom(query.hash, argsKey(args), this.server.storage.version, out);
  }

  async watch(message: FnRequestMessage, actor: Id): Promise<FnResultMessage> {
    const { query, args, id, accessKey } = this.#parse(message, actor);
    const existing = this.#execs.get(id);
    if (existing) {
      existing.actors.set(actor, (existing.actors.get(actor) ?? 0) + 1);
      return this.#result(existing);
    }
    const out = await this.#execute(query, args, actor);
    const raced = this.#execs.get(id);
    if (raced) {
      raced.actors.set(actor, (raced.actors.get(actor) ?? 0) + 1);
      return this.#result(raced);
    }
    const exec = this.#adopt(id, query, args, accessKey, actor, out);
    this.#index(exec);
    return this.#result(exec);
  }

  unwatch(message: FnUnwatchMessage, actor: Id): void {
    this.#checkSchema(message.schema);
    const args = assertJsonArgs(message.args);
    const id = this.#id(message.hash, args, actor);
    const exec = this.#execs.get(id);
    if (!exec) return;
    const next = (exec.actors.get(actor) ?? 1) - 1;
    if (next > 0) {
      exec.actors.set(actor, next);
      return;
    }
    exec.actors.delete(actor);
    this.#latest.delete(`${actor}\u0000${exec.id}`);
    if (exec.actors.size === 0) {
      this.#unindex(exec);
      this.#execs.delete(exec.id);
    }
  }

  /**
   * After a commit. No-op replaces (old value == new value) match nothing.
   * Each overlapping execution re-runs once, shared across its subscribers.
   */
  afterWrite(delta: Delta, version: number): void {
    const execs = this.#affected(delta);
    this.stats.matched += execs.size;
    for (const exec of execs) {
      this.#inflight++;
      void this.#rerun(exec, version).finally(() => {
        this.#inflight--;
        if (this.#inflight === 0) {
          const resolve = this.#idleResolve;
          this.#idleResolve = undefined;
          resolve?.();
        }
      });
    }
  }

  async #rerun(exec: Exec, version: number): Promise<void> {
    this.stats.runs++;
    const actor = actorFrom(exec);
    const out = await this.#execute(exec.query, exec.args, actor);
    this.#unindex(exec);
    exec.pointKeys = [...out.read.keys];
    exec.ranges = out.read.ranges;
    exec.widened = out.read.widened;
    const resultChanged = out.resultJson !== exec.resultJson;
    const facts = factKey(out.triples);
    const factsChanged = facts !== exec.factsKey;
    exec.result = out.result;
    exec.resultJson = out.resultJson;
    exec.triples = out.triples;
    exec.factsKey = facts;
    exec.version = version;
    this.#index(exec);
    if (!resultChanged && !factsChanged) return;
    if (resultChanged) this.stats.delivered++;
    const message: FnUpdateMessage = {
      kind: "fn",
      hash: exec.hash,
      argsKey: exec.argsKey,
      version,
      resultHash: hashText(out.resultJson),
      ...(resultChanged ? { result: out.result } : {}),
      ...(factsChanged || resultChanged ? { triples: out.triples } : {}),
    };
    for (const subscriber of exec.actors.keys()) this.#deliver(subscriber, exec, message);
  }

  #affected(delta: Delta): Set<Exec> {
    const out = new Set<Exec>();
    for (const change of writeChanges(delta)) {
      this.#collect(out, KEY_ALL);
      this.#collect(out, keyE(change.entity));
      this.#collect(out, keyEA(change.entity, change.attribute));
      this.#collect(out, keyMA(change.attribute));
      for (const value of change.values) this.#collect(out, keyAV(change.attribute, value));
      const ranges = this.#ranges.get(change.attribute);
      if (!ranges) continue;
      for (const entry of ranges) {
        if (change.values.some((value) => encodedInRange(value, entry.range))) out.add(entry.exec);
      }
    }
    return out;
  }

  #collect(out: Set<Exec>, key: string): void {
    const set = this.#byKey.get(key);
    if (!set) return;
    for (const exec of set) out.add(exec);
  }

  #index(exec: Exec): void {
    for (const key of exec.pointKeys) {
      let set = this.#byKey.get(key);
      if (!set) this.#byKey.set(key, (set = new Set()));
      set.add(exec);
    }
    for (const range of exec.ranges) {
      let list = this.#ranges.get(range.predicate);
      if (!list) this.#ranges.set(range.predicate, (list = []));
      list.push({ exec, range });
    }
  }

  #unindex(exec: Exec): void {
    for (const key of exec.pointKeys) {
      const set = this.#byKey.get(key);
      if (!set) continue;
      set.delete(exec);
      if (set.size === 0) this.#byKey.delete(key);
    }
    for (const range of exec.ranges) {
      const list = this.#ranges.get(range.predicate);
      if (!list) continue;
      const next = list.filter((entry) => entry.exec !== exec);
      if (next.length === 0) this.#ranges.delete(range.predicate);
      else this.#ranges.set(range.predicate, next);
    }
  }

  #adopt(
    id: string,
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    accessKey: string,
    actor: Id,
    out: ExecutedQuery,
  ): Exec {
    const exec: Exec = {
      id,
      hash: query.hash,
      args,
      argsKey: argsKey(args),
      accessKey,
      query,
      pointKeys: [...out.read.keys],
      ranges: out.read.ranges,
      result: out.result,
      resultJson: out.resultJson,
      triples: out.triples,
      factsKey: factKey(out.triples),
      version: this.server.storage.version,
      widened: out.read.widened,
      actors: new Map([[actor, 1]]),
    };
    this.#execs.set(id, exec);
    return exec;
  }

  async #execute(
    query: AnyFunctionQuery,
    args: Record<string, unknown>,
    actor: Id,
  ): Promise<ExecutedQuery> {
    let out: ExecutedQuery | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const version = this.server.storage.version;
      out = await executeFunctionQuery({
        query,
        args,
        store: this.server.storage,
        schema: this.server.app,
        limits: this.#limits,
        widen: true,
        access: (log) => this.#access(log, actor),
      });
      if (this.server.storage.version === version) return out;
    }
    throw new FnQueryError(
      "failed",
      `Function query "${query.hash}" did not settle; writes landed while it ran.`,
    );
  }

  #access(log: Parameters<typeof recordingReadable>[1], actor: Id) {
    const policy = this.server.policy;
    if (!policy) return {};
    const recording: Readable = recordingReadable(this.server.storage, log);
    const filter = createReadFilter(recording, policy, actor);
    return {
      canSee: (subject: Id) => canSeeSubject(recording, policy, actor, subject),
      allow: (triple: Triple) => filter(triple),
    };
  }

  #parse(message: FnRequestMessage, actor: Id) {
    this.#checkSchema(message.schema);
    const args = assertJsonArgs(message.args);
    const query = this.#require(message.hash);
    const accessKey = this.#accessKey(actor);
    return { query, args, accessKey, id: `${message.hash}\u0000${argsKey(args)}\u0000${accessKey}` };
  }

  #id(hash: string, args: Record<string, unknown>, actor: Id): string {
    return `${hash}\u0000${argsKey(args)}\u0000${this.#accessKey(actor)}`;
  }

  #accessKey(actor: Id): string {
    // No policy: every caller sees the same store. A policy closure may branch
    // on the actor id, so distinct actors do not share an execution.
    return this.server.policy ? `actor:${actor}` : "*";
  }

  #require(hash: string): AnyFunctionQuery {
    const query = this.#registry.get(hash);
    if (!query) {
      throw new FnQueryError(
        "unknown_query",
        `Unknown function query "${hash}". The server only runs queries registered at build time.`,
      );
    }
    return query;
  }

  #checkSchema(schema: string): void {
    if (!this.server.acceptedSchemas.has(schema)) throw new SchemaMismatchError();
  }

  #deliver(actor: Id, exec: Exec, message: FnUpdateMessage): void {
    const sends = this.#sends.get(actor);
    if (!sends || sends.size === 0) {
      this.#latest.set(`${actor}\u0000${exec.id}`, message);
      return;
    }
    for (const send of sends) send(message);
  }

  #result(exec: Exec): FnResultMessage {
    return this.#resultFrom(exec.hash, exec.argsKey, exec.version, {
      result: exec.result,
      resultJson: exec.resultJson,
      triples: exec.triples,
      read: { keys: new Set(exec.pointKeys), ranges: exec.ranges, widened: exec.widened },
    });
  }

  #resultFrom(
    hash: string,
    key: string,
    version: number,
    out: Pick<ExecutedQuery, "result" | "resultJson" | "triples" | "read">,
  ): FnResultMessage {
    return {
      kind: "fnResult",
      hash,
      argsKey: key,
      version,
      result: out.result,
      resultHash: hashText(out.resultJson),
      triples: out.triples,
      ...(out.read.widened ? { widened: true } : {}),
    };
  }
}

function actorFrom(exec: Exec): Id {
  if (exec.accessKey.startsWith("actor:")) return exec.accessKey.slice("actor:".length);
  return exec.actors.keys().next().value ?? "system";
}

function factKey(triples: Triple[]): string {
  return triples.map(tripleKey).sort().join("\n");
}
