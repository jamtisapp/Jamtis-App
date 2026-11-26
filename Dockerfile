# Build from the Jamtis repository root so the Solana server can reach web/ and indexer/.
FROM node:24-slim

WORKDIR /app/engines/sol
COPY engines/sol/package.json engines/sol/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY engines/sol/ ./
COPY web/ /app/web/
COPY indexer/ /app/indexer/
RUN npm run build && ln -s /data/market /app/indexer/data

ENV NODE_ENV=production
# Railway supplies PORT. Persistent state is configured separately on /data.
CMD ["node", "tools/serve.mjs"]
