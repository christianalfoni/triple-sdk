/**
 * The client bundle, built the way production builds it: the
 * functionQueries() plugin stamps every query and mutation with its hash.
 * For Node, so the load generators can start many copies.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { functionQueries } from "../packages/sdk/src/sdk/fn/extract.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

// A plain object: `vite` itself need not resolve from here.
export default {
  plugins: [functionQueries()],
  logLevel: "warn",
  build: {
    ssr: resolve(here, "app/client.ts"),
    outDir: resolve(here, "dist"),
    emptyOutDir: true,
    target: "node22",
    // SIM_MINIFY=0 keeps names readable in a CPU profile.
    minify: process.env.SIM_MINIFY !== "0",
    rollupOptions: { output: { entryFileNames: "client.mjs" } },
  },
  ssr: { noExternal: true, target: "node" },
};
