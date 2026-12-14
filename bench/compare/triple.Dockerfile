# The triple-sdk server for the comparison, in a container like Convex and
# Triplit, so all three sit behind the same port forwarding, write to a
# container filesystem, and are measured by the same `docker stats`.
# Build context: the repo root (see docker-compose.yml).
FROM node:22.22.2-slim
WORKDIR /app
RUN printf '{"type":"module","private":true}\n' > package.json \
 && npm install --no-audit --no-fund --loglevel=error tsx@4.23.13 yjs@13.6.33 \
 && mkdir -p packages/sdk \
 && printf '{"name":"triple-sdk","type":"module","private":true}\n' > packages/sdk/package.json
COPY packages/sdk/src /app/packages/sdk/src
COPY packages/sdk/tsconfig.json /app/packages/sdk/tsconfig.json
COPY bench/compare/load/model.ts bench/compare/load/triple-serve.ts /app/bench/compare/load/
ENV PORT=8788 TRIPLE_DB=/tmp/triple-bench.db
EXPOSE 8788
CMD ["node", "--import", "tsx", "bench/compare/load/triple-serve.ts"]
