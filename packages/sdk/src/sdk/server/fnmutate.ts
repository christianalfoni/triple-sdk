/**
 * Run a registered mutation inside the server's one writer.
 *
 * Calls are serialized. A Durable Object is already single-threaded; the queue
 * is what keeps two async functions from interleaving on a Node cell. There is
 * no multi-writer OCC: the function re-runs against the committed store, and
 * that result is the one that is stored.
 */

import { accessAllows, fieldsWriteAllowed, writeAllows } from "../shared/access.ts";
import {
  MutationRejected,
  assertSeed,
  executeMutation,
  subjectSnapshot,
  type AnyFunctionMutation,
  type MutationRegistry,
} from "../shared/fnmutate.ts";
import { parseWireHash } from "../shared/fnquery.ts";
import type { AckMessage, MutateMessage, RejectMessage } from "../shared/protocol.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import { subjectEntityName } from "../shared/schema.ts";
import { withDelta } from "../shared/store.ts";
import { compileOperations } from "../shared/transaction.ts";
import type { Id, Readable, Triple } from "../shared/types.ts";
import { createReadFilter } from "./policy.ts";
import type { TripleServer } from "./server.ts";
import { tracePhase } from "./writetrace.ts";

const emptyRegistry: MutationRegistry = { get: () => undefined };

export class MutationHost {
  #registry: MutationRegistry;
  /** Per actor, so one caller stays ordered and different callers can share a flush. */
  #tails = new Map<string, Promise<void>>();
  /** Recent successful calls per actor, keyed by the seed. A retry returns the original ack. */
  #done = new Map<string, Map<string, AckMessage>>();
  /** Calls that have been queued but not acked. A retry of the same seed joins this promise. */
  #flying = new Map<string, Map<string, Promise<AckMessage | RejectMessage>>>();
  static readonly RECENT = 128;

  constructor(
    private readonly server: TripleServer,
    registry?: MutationRegistry,
  ) {
    this.#registry = registry ?? emptyRegistry;
  }

  run(message: MutateMessage, actor: Id): Promise<AckMessage | RejectMessage> {
    const cached = this.#recall(actor, message.seed);
    if (cached) return Promise.resolve(cached);
    const key = message.seed && typeof message.seed.nonce === "string" ? this.#key(message.seed) : undefined;
    const flying = key ? this.#flying.get(actor)?.get(key) : undefined;
    if (flying) return flying;
    const previous = this.#tails.get(actor) ?? Promise.resolve();
    let release = () => {};
    const enqueued = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The tail releases once this call is on the flush group, not when the
    // fsync returns. The next mutation from the same actor can join that flush.
    const finished = previous.then(async () => {
      const again = this.#recall(actor, message.seed);
      if (again) {
        release();
        return again;
      }
      try {
        const { ack } = await this.#prepareAndJoin(message, actor);
        release();
        const result = await ack;
        if (result.kind === "ack") this.#remember(actor, message.seed, result);
        return result;
      } catch (cause) {
        release();
        throw cause;
      }
    });
    this.#tails.set(
      actor,
      enqueued.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (key) {
      let table = this.#flying.get(actor);
      if (!table) this.#flying.set(actor, (table = new Map()));
      table.set(key, finished);
      void finished.finally(() => table.delete(key));
    }
    return finished;
  }

  #key(seed: MutateMessage["seed"]): string {
    return `${seed.nonce}:${seed.now}`;
  }

  #recall(actor: Id, seed: MutateMessage["seed"] | undefined): AckMessage | undefined {
    if (!seed || typeof seed.nonce !== "string") return undefined;
    return this.#done.get(actor)?.get(this.#key(seed));
  }

  #remember(actor: Id, seed: MutateMessage["seed"], ack: AckMessage): void {
    let table = this.#done.get(actor);
    if (!table) this.#done.set(actor, (table = new Map()));
    const key = this.#key(seed);
    if (table.has(key)) return;
    table.set(key, ack);
    while (table.size > MutationHost.RECENT) {
      const oldest = table.keys().next().value;
      if (oldest === undefined) break;
      table.delete(oldest);
    }
  }

  async #prepareAndJoin(message: MutateMessage, actor: Id): Promise<{ ack: Promise<AckMessage | RejectMessage> }> {
    if (!this.server.acceptedSchemas.has(message.schema)) {
      return { ack: Promise.resolve(reject(message.mutationId, "schema_mismatch", new SchemaMismatchError().message)) };
    }
    let fn: AnyFunctionMutation | undefined;
    try {
      const parsed = parseWireHash(message.hash);
      if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) {
        return { ack: Promise.resolve(reject(message.mutationId, "schema_mismatch", new SchemaMismatchError().message)) };
      }
      fn = this.#registry.get(parsed.ast);
    } catch (cause) {
      return { ack: Promise.resolve(reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause))) };
    }
    if (!fn) {
      return {
        ack: Promise.resolve(
          reject(
            message.mutationId,
            "unknown_mutation",
            `Unknown mutation "${message.hash}". The server only runs mutations registered at build time.`,
          ),
        ),
      };
    }

    let seed;
    try {
      seed = assertSeed(message.seed);
    } catch (cause) {
      return { ack: Promise.resolve(reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause))) };
    }

    const view = this.server.pendingReadable();
    let executed;
    const mutationStarted = performance.now();
    try {
      executed = await executeMutation({
        mutation: fn,
        args: message.args,
        store: view,
        schema: this.server.built,
        seed,
        actor,
        visible: (subject) => this.#visible(subject, actor, view),
      });
    } catch (cause) {
      if (cause instanceof MutationRejected) {
        return { ack: Promise.resolve(reject(message.mutationId, cause.code, cause.message)) };
      }
      return { ack: Promise.resolve(reject(message.mutationId, "failed", cause instanceof Error ? cause.message : String(cause))) };
    }
    tracePhase("mutation", performance.now() - mutationStarted);

    if (!this.server.policy) {
      const grantStarted = performance.now();
      let compiled;
      try {
        compiled = compileOperations(view, this.server.schema, executed.operations);
      } catch (cause) {
        return { ack: Promise.resolve(reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause))) };
      }
      const after = withDelta(view, compiled.delta);
      const written = new Set<Id>();
      for (const triple of [...compiled.delta.added, ...compiled.delta.removed]) written.add(triple[0]);
      for (const subject of written) {
        const entity = this.server.built.entities[subjectEntityName(subject)];
        if (!entity) continue;
        // A delete is authorized against the row that is going away. A create or
        // update is authorized per field against the row the write leaves behind.
        if (compiled.deleted.has(subject)) {
          if (!writeAllows(view, entity, actor, subject)) {
            tracePhase("grant", performance.now() - grantStarted);
            return { ack: Promise.resolve(reject(message.mutationId, "access", `Not allowed to write ${subject}.`)) };
          }
          continue;
        }
        const fields = new Set<string>();
        for (const triple of [...compiled.delta.added, ...compiled.delta.removed]) {
          if (triple[0] !== subject) continue;
          const slash = triple[1].indexOf("/");
          if (slash !== -1) fields.add(triple[1].slice(slash + 1));
        }
        if (!fieldsWriteAllowed(after, entity, actor, subject, [...fields])) {
          tracePhase("grant", performance.now() - grantStarted);
          return { ack: Promise.resolve(reject(message.mutationId, "access", `Not allowed to write ${subject}.`)) };
        }
      }
      tracePhase("grant", performance.now() - grantStarted);
    }

    const committed = this.server.transactJoined(
      {
        kind: "transact",
        schema: message.schema,
        mutationId: message.mutationId,
        operations: executed.operations,
      },
      actor,
    );
    return {
      ack: committed.then((result) => {
        if (result.kind === "reject") {
          const code = result.reason.includes("different schema generation") ? "schema_mismatch" : "access";
          return { ...result, code };
        }
        return {
          ...result,
          result: executed.result,
          touched: executed.subjects,
          subjects: this.#snapshot(executed.subjects, actor),
        };
      }),
    };
  }

  /** A brand-new id has no triples yet, so it is not hidden. */
  #visible(subject: Id, actor: Id, view: Readable = this.server.storage): boolean {
    const triples = view.match([subject, undefined, undefined]);
    if (triples.length === 0) return true;
    if (this.server.policy) {
      const filter = createReadFilter(view, this.server.policy, actor);
      return triples.some((triple) => filter(triple));
    }
    const entity = this.server.built.entities[subjectEntityName(subject)];
    if (!entity) return false;
    return accessAllows(view, entity, actor, subject);
  }

  #snapshot(subjects: readonly Id[], actor: Id): Triple[] {
    const visible = subjects.filter((subject) => this.#visible(subject, actor));
    return subjectSnapshot(this.server.storage, visible);
  }
}

function reject(
  mutationId: string,
  code: NonNullable<RejectMessage["code"]>,
  reason: string,
): RejectMessage {
  return { kind: "reject", mutationId, code, reason };
}
