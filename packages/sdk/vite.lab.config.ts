import { defineConfig } from "vite";
import { functionQueries } from "./src/sdk/fn/extract.ts";

/**
 * The lab: three clients and an inspector, on :5174. The lab server
 * (src/lab/server.ts) serves WebSockets on :3001 and the inspector on :3002.
 */
export default defineConfig({
  plugins: [functionQueries()],
  root: "src/lab/client",
  server: {
    port: 5174,
    proxy: {
      "/api/ws": { target: "ws://localhost:3001", ws: true },
      "/inspect": "http://localhost:3002",
    },
  },
});
