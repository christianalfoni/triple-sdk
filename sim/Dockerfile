# One image for the server, the load generators and the conductor.
FROM node:22.22.2-slim
WORKDIR /app
# Dependencies at the root: the SDK's sources resolve them by walking up, and
# `node --import tsx` resolves tsx from here, so each service is one process.
RUN printf '{"type":"module","private":true}\n' > package.json \
 && npm install --no-audit --no-fund --loglevel=error tsx@4.23.13 yjs@13.6.33 \
 && mkdir -p packages/sdk \
 && printf '{"name":"triple-sdk","type":"module","private":true}\n' > packages/sdk/package.json
COPY packages/sdk/src /app/packages/sdk/src
COPY sim /app/sim
