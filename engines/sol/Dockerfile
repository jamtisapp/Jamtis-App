# Monerochanpad web service: static site + small Node API.
# Explicit, because the repo root also holds a Rust workspace (the on-chain
# program), which made auto-detecting builders pick Rust and ship without npm.
# Node 24, not 22: the pump.fun SDK imports named exports from @coral-xyz/anchor
# (CommonJS), which Node 22's ESM loader rejects with "Named export 'BN' not found".
FROM node:24-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

ENV NODE_ENV=production
# START_CMD selects the entry point (default: the site and the /api server). `sh -c` is required for that
# expansion; exec form cannot read an environment variable.
# Railway and most hosts inject PORT; serve.mjs reads it.
CMD ["sh", "-c", "exec node \"${START_CMD:-tools/serve.mjs}\""]