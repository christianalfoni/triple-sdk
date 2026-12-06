/**
 * The product's server, as it would be deployed: the schema, and the query
 * and mutation functions from the generated registry (sim/build.sh writes
 * registry.ts from queries.ts). A hash the build did not produce is unknown.
 */

import { TripleServer } from "../../packages/sdk/src/sdk/server/server.ts";
import type { StorageAdapter } from "../../packages/sdk/src/sdk/shared/storage.ts";
import { mutationRegistry, queryRegistry } from "./registry.ts";
import { app } from "./schema.ts";

/** `workers`: query worker threads (`fnWorkers`), each importing `./workers.ts`. */
export function createAppServer(storage: StorageAdapter, workers = 0): TripleServer {
  return new TripleServer({
    app,
    storage,
    queries: queryRegistry,
    mutations: mutationRegistry,
    ...(workers > 0 ? { fnWorkers: { count: workers, module: new URL("./workers.ts", import.meta.url) } } : {}),
  });
}
