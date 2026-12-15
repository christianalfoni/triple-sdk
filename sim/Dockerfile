# Build stage: the production build of the app. The server's registry is
# generated from the query source, and the client bundle is built by Vite
# with the functionQueries() plugin, so both carry the same hashes.
FROM node:22.22.2-slim AS build
WORKDIR /app
RUN printf '{"type":"module","private":true}\n' > package.json \
 && npm install --no-audit --no-fund --loglevel=error tsx@4.23.13 yjs@13.6.33 vite@6.4.3 typescript@5.9.3 \
 && mkdir -p packages/sdk \
 && printf '{"name":"triple-sdk","type":"module","private":true}\n' > packages/sdk/package.json
COPY packages/sdk/src /app/packages/sdk/src
COPY packages/sdk/tsconfig.json /app/packages/sdk/tsconfig.json
COPY sim /app/sim
ARG SIM_MINIFY=1
RUN SIM_MINIFY=$SIM_MINIFY TSX="node --import tsx" VITE="npx vite" sh sim/build.sh

# One runtime image for the server, the load generators and the conductor.
# Dependencies at the root: the SDK's sources resolve them by walking up, and
# `node --import tsx` resolves tsx from here, so each service is one process.
FROM node:22.22.2-slim
WORKDIR /app
RUN printf '{"type":"module","private":true}\n' > package.json \
 && npm install --no-audit --no-fund --loglevel=error tsx@4.23.13 yjs@13.6.33 \
 && mkdir -p packages/sdk \
 && printf '{"name":"triple-sdk","type":"module","private":true}\n' > packages/sdk/package.json
COPY --from=build /app/packages/sdk/src /app/packages/sdk/src
COPY --from=build /app/packages/sdk/tsconfig.json /app/packages/sdk/tsconfig.json
COPY --from=build /app/sim /app/sim
