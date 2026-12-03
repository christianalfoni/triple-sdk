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
  subjectWriteAllowed,
  type AnyFunctionMutation,
  type MutationRegistry,
} from "../shared/fnmutate.ts";
import { parseWireHash } from "../shared/fnquery.ts";
import type { AckMessage, MutateMessage, RejectMessage } from "../shared/protocol.ts";
import { SchemaMismatchError } from "../shared/protocol.ts";
import { subjectEntityName } from "../shared/schema.ts";
import { withDelta } from "../shared/store.ts";
import { compileOperations } from "../shared/transaction.ts";
import type { Id, Triple } from "../shared/types.ts";
import { createReadFilter } from "./policy.ts";
import type { TripleServer } from "./server.ts";

const emptyRegistry: MutationRegistry = { get: () => undefined };

export class MutationHost {
  #registry: MutationRegistry;
  /** Per actor, so one caller stays ordered and different callers can share a flush. */
  #tails = new Map<string, Promise<void>>();
  /** Recent successful calls per actor, keyed by the seed. A retry returns the original ack. */
  #done = new Map<string, Map<string, AckMessage>>();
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
    const previous = this.#tails.get(actor) ?? Promise.resolve();
    const job = previous.then(async () => {
      const again = this.#recall(actor, message.seed);
      if (again) return again;
      const result = await this.#run(message, actor);
      if (result.kind === "ack") this.#remember(actor, message.seed, result);
      return result;
    });
    this.#tails.set(
      actor,
      job.then(
        () => undefined,
        () => undefined,
      ),
    );
    return job;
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

  async #run(message: MutateMessage, actor: Id): Promise<AckMessage | RejectMessage> {
    if (!this.server.acceptedSchemas.has(message.schema)) {
      return reject(message.mutationId, "schema_mismatch", new SchemaMismatchError().message);
    }
    let fn: AnyFunctionMutation | undefined;
    try {
      const parsed = parseWireHash(message.hash);
      if (parsed.schema && !this.server.acceptedSchemas.has(parsed.schema)) {
        return reject(message.mutationId, "schema_mismatch", new SchemaMismatchError().message);
      }
      fn = this.#registry.get(parsed.ast);
    } catch (cause) {
      return reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause));
    }
    if (!fn) {
      return reject(
        message.mutationId,
        "unknown_mutation",
        `Unknown mutation "${message.hash}". The server only runs mutations registered at build time.`,
      );
    }

    let seed;
    try {
      seed = assertSeed(message.seed);
    } catch (cause) {
      return reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause));
    }

    let executed;
    try {
      executed = await executeMutation({
        mutation: fn,
        args: message.args,
        store: this.server.storage,
        schema: this.server.app,
        seed,
        visible: (subject) => this.#visible(subject, actor),
      });
    } catch (cause) {
      if (cause instanceof MutationRejected) return reject(message.mutationId, cause.code, cause.message);
      return reject(message.mutationId, "failed", cause instanceof Error ? cause.message : String(cause));
    }

    if (!this.server.policy) {
      let compiled;
      try {
        compiled = compileOperations(this.server.storage, this.server.schema, executed.operations);
      } catch (cause) {
        return reject(message.mutationId, "invalid", cause instanceof Error ? cause.message : String(cause));
      }
      const after = withDelta(this.server.storage, compiled.delta);
      const written = new Set<Id>();
      for (const triple of [...compiled.delta.added, ...compiled.delta.removed]) written.add(triple[0]);
      for (const subject of written) {
        if (!this.server.app.entities[subjectEntityName(subject)]) continue;
        // A delete is authorized against the row that is going away. Creates and
        // updates are authorized against the row the write leaves behind, so
        // `me("owner")` can see the owner this mutation just set.
        const store = compiled.deleted.has(subject) ? this.server.storage : after;
        if (!subjectWriteAllowed(store, this.server.app, actor, subject)) {
          return reject(message.mutationId, "access", `Not allowed to write ${subject}.`);
        }
      }
    }

    const committed = await this.server.transactJoined(
      {
        kind: "transact",
        schema: message.schema,
        mutationId: message.mutationId,
        operations: executed.operations,
      },
      actor,
    );
    if (committed.kind === "reject") {
      const code = committed.reason.includes("different schema generation") ? "schema_mismatch" : "access";
      return { ...committed, code };
    }
    return {
      ...committed,
      result: executed.result,
      touched: executed.subjects,
      subjects: this.#snapshot(executed.subjects, actor),
    };
  }

  /** A brand-new id has no triples yet, so it is not hidden. */
  #visible(subject: Id, actor: Id): boolean {
    const triples = this.server.storage.match([subject, undefined, undefined]);
    if (triples.length === 0) return true;
    if (this.server.policy) {
      const filter = createReadFilter(this.server.storage, this.server.policy, actor);
      return triples.some((triple) => filter(triple));
    }
    const entity = this.server.app.entities[subjectEntityName(subject)];
    if (!entity) return false;
    return accessAllows(this.server.storage, entity, actor, subject);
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
