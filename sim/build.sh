#!/bin/sh
# The production build: the server's registry from the query source, and the
# client bundle with every query stamped by the same hash.
set -e
cd "$(dirname "$0")/.."
TSX="${TSX:-node --import tsx}"
$TSX packages/sdk/src/sdk/fn/extract.ts --out sim/app/registry.ts sim/app/queries.ts
${VITE:-npx vite} build --config sim/vite.config.ts
echo "built sim/dist/client.mjs"
