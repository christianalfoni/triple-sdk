/**
 * A worker thread that runs function queries for the server, so a server
 * uses more than one core. The main thread keeps writes, sockets and every
 * run's bookkeeping; a worker only executes: it reads the database through
 * its own connection (SQLite lets readers run beside the writer), inside one
 * snapshot per execution, and sends back the result, what it read and the
 * questions it asked about the caller, as data.
 *
 * Started by `FunctionQueryHost` with `workerData`: the database file, the
 * limits, and a module that exports the app (`app`) and its query registry
 * (`queries`), as the server was given them. A worker cannot be handed
 * functions; it imports the same module.
 */

import { parentPort, workerData } from "node:worker_threads";
import { accessAllows, callerFactData, CallerFacts, type CallerFactData } from "../shared/access.ts";
import {
  executeFunctionQuery,
  recordingReadable,
  type FindCache,
  type FnLimits,
  type QueryRegistry,
  type RangeKey,
  type ReadCapture,
} from "../shared/fnquery.ts";
import { subjectEntityName, type BuiltSchema } from "../shared/schema.ts";
import type { Id, Readable, Triple } from "../shared/types.ts";
import { SqliteStorage } from "./sqlite.ts";
import { tripleKey } from "../shared/value.ts";

export type WorkerRequest =
  | {
      kind: "run";
      id: number;
      hash: string;
      args: Record<string, unknown>;
      actorId: Id;
      /** The run's find cache, kept here; a new number is a new cache. */
      cache: number;
      written?: [string, string[]][];
      /**
       * The reply the main thread's copy of this run's triples and keys is at:
       * when it is this worker's last one for the cache, only what changed
       * since is sent.
       */
      base?: number;
    }
  | { kind: "drop"; cache: number };

export type WorkerResult = {
  id: number;
  error?: { message: string; code?: string };
  out?: {
    result: unknown;
    resultJson: string;
    elements?: string[];
    /** This reply's number for the cache: what the next request's `base` names. */
    seq: number;
    /** All of them, or (`changes`) what changed since `base`. */
    triples?: Triple[];
    keys?: string[];
    changes?: { added: Triple[]; removed: Triple[]; keysAdded: string[]; keysRemoved: string[] };
    read: { ranges: RangeKey[]; widened: boolean; exact?: string[] };
    hidden?: string[];
    /** The questions asked; absent when `factsSame`: as the last reply's for the cache. */
    facts?: CallerFactData[];
    factsSame?: boolean;
    version: number;
  };
};

const data = workerData as { path: string; module: string; limits: FnLimits };
const loaded = (await import(data.module)) as { app: { schema: BuiltSchema }; queries: QueryRegistry };
// As the server takes it: `TripleServer` reads `app.schema`.
const schema = loaded.app.schema;
const registry = loaded.queries;
const storage = new SqliteStorage(data.path, { reader: true });
/** Find caches by the number the main thread gave each run. */
const caches = new Map<number, FindCache>();
/** What each cache's last reply held, to send the next as changes. */
const last = new Map<number, { seq: number; triples: Map<string, Triple>; keys: Set<string>; factsSig: string }>();
const MAX_CACHES = 20_000;

function access(log: ReadCapture, actorId: Id, facts: CallerFacts) {
  const recording: Readable = recordingReadable(storage, log);
  return {
    actorId,
    facts,
    canSee: (subject: Id) => {
      const entity = schema.entities[subjectEntityName(subject)];
      if (!entity) return false;
      return accessAllows(recording, entity, actorId, subject, facts);
    },
  };
}

async function run(request: Extract<WorkerRequest, { kind: "run" }>): Promise<WorkerResult> {
  const query = registry.get(request.hash);
  if (!query) return { id: request.id, error: { message: `Unknown function query "${request.hash}".` } };
  let cache = caches.get(request.cache);
  if (!cache) {
    if (caches.size >= MAX_CACHES) {
      caches.clear();
      last.clear();
    }
    caches.set(request.cache, (cache = { lists: new Map(), rows: new Map() }));
  }
  const written = request.written ? new Map(request.written.map(([entity, predicates]) => [entity, new Set(predicates)])) : undefined;
  storage.beginRead();
  try {
    const version = storage.version;
    const facts = new CallerFacts();
    const out = await executeFunctionQuery({
      query,
      args: request.args,
      store: storage,
      schema,
      limits: data.limits,
      widen: true,
      access: (log) => access(log, request.actorId, facts),
      actorId: request.actorId,
      cache,
      ...(written ? { written } : {}),
    });
    // Only what changed, when the main thread holds this cache's last reply:
    // a rename changes one triple of hundreds, and every triple and key sent
    // again was most of what the main thread spent on a reply.
    const triples = new Map<string, Triple>();
    for (const triple of out.triples) triples.set(tripleKey(triple), triple);
    const keys = new Set(out.read.keys);
    const before = last.get(request.cache);
    const seq = (before?.seq ?? 0) + 1;
    const asked = [...facts.asked.values()];
    // Most re-runs ask the same questions and get the same answers: then they
    // are not sent, and the main thread keeps what it has.
    const factsSig = asked.map((fact) => `${fact.key}\u0002${fact.answer}`).join("\u0001");
    last.set(request.cache, { seq, triples, keys, factsSig });
    const factsSame = before !== undefined && request.base === before.seq && before.factsSig === factsSig;
    let sent: Pick<NonNullable<WorkerResult["out"]>, "triples" | "keys" | "changes">;
    if (before && request.base === before.seq) {
      const changes = { added: [] as Triple[], removed: [] as Triple[], keysAdded: [] as string[], keysRemoved: [] as string[] };
      for (const [key, triple] of triples) if (!before.triples.has(key)) changes.added.push(triple);
      for (const [key, triple] of before.triples) if (!triples.has(key)) changes.removed.push(triple);
      for (const key of keys) if (!before.keys.has(key)) changes.keysAdded.push(key);
      for (const key of before.keys) if (!keys.has(key)) changes.keysRemoved.push(key);
      sent = { changes };
    } else {
      sent = { triples: out.triples, keys: [...keys] };
    }
    return {
      id: request.id,
      out: {
        result: out.result,
        resultJson: out.resultJson,
        ...(out.elements ? { elements: out.elements } : {}),
        seq,
        ...sent,
        read: {
          ranges: [...out.read.ranges],
          widened: out.read.widened,
          ...(out.read.exact ? { exact: [...out.read.exact] } : {}),
        },
        ...(out.hidden ? { hidden: [...out.hidden] } : {}),
        ...(factsSame ? { factsSame: true } : { facts: asked.map(callerFactData) }),
        version,
      },
    };
  } catch (cause) {
    const code = (cause as { code?: string }).code;
    return { id: request.id, error: { message: cause instanceof Error ? cause.message : String(cause), ...(code ? { code } : {}) } };
  } finally {
    storage.endRead();
  }
}

// One execution at a time: each holds a read transaction from start to end,
// and a second one would share it.
let chain: Promise<unknown> = Promise.resolve();
parentPort!.on("message", (request: WorkerRequest) => {
  if (request.kind === "drop") {
    caches.delete(request.cache);
    last.delete(request.cache);
    return;
  }
  chain = chain.then(async () => parentPort!.postMessage(await run(request)));
});
