/**
 * Run a registered mutation inside the server's one writer.
 *
 * Calls are serialized. A Durable Object is already single-threaded; the queue
 * is what keeps two async functions from interleaving on a Node cell. There is
 * no multi-writer OCC: the function re-runs against the committed store, and
 * that result is the one that is stored.
 */

import { accessAllows } from "../shared/access.ts";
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
import type { Id, Readable, Triple } from "../shared/types.ts";
import type { TripleServer } from "./server.ts";
import { tracePhase } from "./writetrace.ts";

const emptyRegistry: MutationRegistry = { get: () => undefined };

export class MutationHost {
  #registry: MutationRegistry;
  /**
   * One queue for the whole workspace. A mutation reads, then writes from
   * what it read; two running interleaved — from any two callers — lose an
   * update. The queue moves on as soon as a mutation joins the flush group,
   * so a burst still shares one fsync.
   */
  #tail: Promise<void> = Promise.resolve();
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

  run(message: MutateMessage, actorId: Id): Promise<AckMessage | RejectMessage> {
    const cached = this.#recall(actorId, message.seed);
    if (cached) return Promise.resolve(cached);
    const key = message.seed && typeof message.seed.nonce === "string" ? this.#key(message.seed) : undefined;
    const flying = key ? this.#flying.get(actorId)?.get(key) : undefined;
    if (flying) return flying;
    const previous = this.#tail;
    let release = () => {};
    const enqueued = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The tail releases once this call is on the flush group, not when the
    // fsync returns. The next mutation, from anyone, can join that flush.
    const finished = previous.then(async () => {
      const again = this.#recall(actorId, message.seed);
      if (again) {
        release();
        return again;
      }
      try {
        const { ack } = await this.#prepareAndJoin(message, actorId);
        release();
        const result = await ack;
        if (result.kind === "ack") this.#remember(actorId, message.seed, result);
        return result;
      } catch (cause) {
        release();
        throw cause;
      }
    });
    this.#tail = enqueued.then(
      () => undefined,
      () => undefined,
    );
    if (key) {
      let table = this.#flying.get(actorId);
      if (!table) this.#flying.set(actorId, (table = new Map()));
      table.set(key, finished);
      void finished.finally(() => table.delete(key));
    }
    return finished;
  }

  #key(seed: MutateMessage["seed"]): string {
    return `${seed.nonce}:${seed.now}`;
  }

  #recall(actorId: Id, seed: MutateMessage["seed"] | undefined): AckMessage | undefined {
    if (!seed || typeof seed.nonce !== "string") return undefined;
    return this.#done.get(actorId)?.get(this.#key(seed));
  }

  #remember(actorId: Id, seed: MutateMessage["seed"], ack: AckMessage): void {
    let table = this.#done.get(actorId);
    if (!table) this.#done.set(actorId, (table = new Map()));
    const key = this.#key(seed);
    if (table.has(key)) return;
    table.set(key, ack);
    while (table.size > MutationHost.RECENT) {
      const oldest = table.keys().next().value;
      if (oldest === undefined) break;
      table.delete(oldest);
    }
  }

  async #prepareAndJoin(message: MutateMessage, actorId: Id): Promise<{ ack: Promise<AckMessage | RejectMessage> }> {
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
        // The server decides the time: a client's clock can be wrong, or set
        // on purpose. Ids still come from the seed, so they match the client's.
        now: Date.now(),
        actorId,
        visible: (subject) => this.#visible(subject, actorId, view),
      });
    } catch (cause) {
      if (cause instanceof MutationRejected) {
        return { ack: Promise.resolve(reject(message.mutationId, cause.code, cause.message)) };
      }
      return { ack: Promise.resolve(reject(message.mutationId, "failed", cause instanceof Error ? cause.message : String(cause))) };
    }
    tracePhase("mutation", performance.now() - mutationStarted);

    // The write check runs once, in `transactJoined`, through the server's
    // guard: the same rules a raw transact meets, judged before and after.

    const committed = this.server.transactJoined(
      {
        kind: "transact",
        schema: message.schema,
        mutationId: message.mutationId,
        operations: executed.operations,
      },
      actorId,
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
          subjects: this.#snapshot(executed.subjects, actorId),
        };
      }),
    };
  }

  /** A brand-new id has no triples yet, so it is not hidden. */
  #visible(subject: Id, actorId: Id, view: Readable = this.server.storage): boolean {
    const triples = view.match([subject, undefined, undefined]);
    if (triples.length === 0) return true;
    const entity = this.server.built.entities[subjectEntityName(subject)];
    if (!entity) return false;
    return accessAllows(view, entity, actorId, subject);
  }

  /**
   * The rows this mutation read or wrote, as they are after the commit: only
   * the rows the caller may see, and only the fields they may read. The ack
   * goes to the author alone, but it is still a read.
   */
  #snapshot(subjects: readonly Id[], actorId: Id): Triple[] {
    const visible = subjects.filter((subject) => this.#visible(subject, actorId));
    const triples = subjectSnapshot(this.server.storage, visible);
    const guard = this.server.guard;
    if (!guard) return triples;
    const readable = guard.filterFactory(this.server.storage)(actorId);
    return triples.filter(readable);
  }
}

function reject(
  mutationId: string,
  code: NonNullable<RejectMessage["code"]>,
  reason: string,
): RejectMessage {
  return { kind: "reject", mutationId, code, reason };
}
