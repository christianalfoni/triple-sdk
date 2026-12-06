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

export type WorkerRequest =
  | {
      kind: "run";
      id: number;
      hash: string;
      args: Record<string, unknown>;
      actor: Id;
      /** The run's find cache, kept here; a new number is a new cache. */
      cache: number;
      written?: [string, string[]][];
    }
  | { kind: "drop"; cache: number };

export type WorkerResult = {
  id: number;
  error?: { message: string; code?: string };
  out?: {
    result: unknown;
    resultJson: string;
    elements?: string[];
    triples: Triple[];
    read: { keys: string[]; ranges: RangeKey[]; widened: boolean; exact?: string[] };
    hidden?: string[];
    facts: CallerFactData[];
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
const MAX_CACHES = 20_000;

function access(log: ReadCapture, actor: Id, facts: CallerFacts) {
  const recording: Readable = recordingReadable(storage, log);
  return {
    actor,
    facts,
    canSee: (subject: Id) => {
      const entity = schema.entities[subjectEntityName(subject)];
      if (!entity) return false;
      return accessAllows(recording, entity, actor, subject, facts);
    },
  };
}

async function run(request: Extract<WorkerRequest, { kind: "run" }>): Promise<WorkerResult> {
  const query = registry.get(request.hash);
  if (!query) return { id: request.id, error: { message: `Unknown function query "${request.hash}".` } };
  let cache = caches.get(request.cache);
  if (!cache) {
    if (caches.size >= MAX_CACHES) caches.clear();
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
      access: (log) => access(log, request.actor, facts),
      actor: request.actor,
      cache,
      ...(written ? { written } : {}),
    });
    return {
      id: request.id,
      out: {
        result: out.result,
        resultJson: out.resultJson,
        ...(out.elements ? { elements: out.elements } : {}),
        triples: out.triples,
        read: {
          keys: [...out.read.keys],
          ranges: [...out.read.ranges],
          widened: out.read.widened,
          ...(out.read.exact ? { exact: [...out.read.exact] } : {}),
        },
        ...(out.hidden ? { hidden: [...out.hidden] } : {}),
        facts: [...facts.asked.values()].map(callerFactData),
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
    return;
  }
  chain = chain.then(async () => parentPort!.postMessage(await run(request)));
});
