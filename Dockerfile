# ── Stage 1: Build ─────────────────────────────────────────────────────────────
#
# Installs all deps (including devDeps) and transpiles TypeScript via tsx.
# tsx is a zero-config ts-node replacement that handles ESM natively in Node 20+.
#
# The Node image is named by version and digest, so two builds of one commit run the same Node.
# To move it: both FROM lines here, the three in packages/api/Dockerfile, NODE_LEAST in
# docker-entrypoint.sh and node-version in ci.yml and full-suite.yml.
#
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder

WORKDIR /build

# Copy manifests first for layer caching
COPY package.json package-lock.json ./
COPY packages/api/package.json ./packages/api/
COPY packages/cli/package.json ./packages/cli/
COPY packages/mcp/package.json ./packages/mcp/

# Install all workspace deps (including devDeps for tsx)
RUN npm ci --ignore-scripts

# Copy source
COPY packages/ ./packages/

# Verify TypeScript compiles (non-blocking for runtime, but catches errors early)
# tsx does not require a build step — we use it directly in the runtime stage.
# We still run a type-check here to catch issues during image build.
RUN cd packages/api && npx tsc --noEmit --skipLibCheck 2>/dev/null || true


# ── Stage 2: Runtime ───────────────────────────────────────────────────────────
#
# Slimmer image — only production deps + the tsx runner.
# tsx is kept in runtime because we run TypeScript source directly
# (no separate compile step keeps the image minimal and avoids stale JS).
#
FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runtime

WORKDIR /app

# Create a non-root user for security
RUN addgroup -S faultline && adduser -S faultline -G faultline

# Copy manifests and install production deps only
COPY package.json package-lock.json ./
COPY packages/api/package.json ./packages/api/
COPY packages/cli/package.json ./packages/cli/
# POST /mcp builds its tool from packages/mcp: its manifest makes npm link the
# workspace and install its dependencies (the MCP SDK, zod).
COPY packages/mcp/package.json ./packages/mcp/

RUN npm ci --omit=dev --ignore-scripts && \
    # Re-install tsx (devDep, needed at runtime since we run TS source directly),
    # at the version package-lock.json holds, so a build cannot pick up a newer one
    npm install --ignore-scripts "tsx@$(node -p "require('./package-lock.json').packages['node_modules/tsx'].version")"

# The language file for reading pictures: here from the start, not fetched with the first picture.
RUN wget -qO- https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int/eng.traineddata.gz | gunzip > eng.traineddata \
  && echo "5dc5d8d640a212c9d6184921ba103b186f50e0fed9ee716c53e6b312b400d747  eng.traineddata" | sha256sum -c

# Copy source from builder (no node_modules — already installed above)
COPY --from=builder /build/packages ./packages

# Healthcheck — polls the /health endpoint every 30s, fails after 3 misses
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:${PORT:-3001}/health || exit 1

# Ledger directory for the append-only provider-spend, grounding-prompt and
# scan-cost logs. /var/log is root-owned, so without this the non-root process
# cannot create it and every ledger write fails (N-230 instrument:
# GET /usage -> ledgerWriteFailures).
# On Fly this path is the `faultline_ledgers` volume (packages/api/fly.toml), which
# mounts root-owned over this chown; docker-entrypoint.sh fixes the owner at start.
RUN apk add --no-cache su-exec && \
    mkdir -p /var/log/faultline && chown faultline:faultline /var/log/faultline
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# The start check runs here too: an image with another Node is not built.
RUN docker-entrypoint.sh check-node

# No USER line: the entrypoint starts as root, chowns the ledger directory, then
# drops to the faultline user with su-exec before the app starts.

# The commit this image was built from, echoed by GET /health as `commit`
# (fly-deploy.yml passes --build-arg FAULTLINE_GIT_SHA=<sha>). Empty means unknown.
ARG FAULTLINE_GIT_SHA=""
ENV FAULTLINE_GIT_SHA=${FAULTLINE_GIT_SHA}

# Expose default port (override with PORT env var)
EXPOSE 3001

# Environment defaults (all overridable at run time)
ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    FAULTLINE_PROVIDER=mock

# Entry point — run the TypeScript source directly, one process, with tsx as a loader.
# --max-old-space-size keeps Node's own store at about 600 MB. Without it Node may take
# 1,100 MB on the 2 GB machine (packages/api/fly.toml), beside what is kept outside that
# store (store/places.ts) and the process that reads files (500 MB).
# Semgrep wants a USER line; by design there is none (see above): the entrypoint
# chowns the Fly volume as root, then execs the app as faultline via su-exec.
# nosemgrep: dockerfile.security.missing-user-entrypoint.missing-user-entrypoint
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh", "node", "--max-old-space-size=550", "--import", "tsx/esm", "packages/api/src/index.ts"]
