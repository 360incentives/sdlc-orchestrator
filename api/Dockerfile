# =============================================================================
# The Forge — API Service Docker Image
# =============================================================================
#
# Build context: parent directory containing both sdlc-orchestrator/ and
# humanlayer/ (needed for the file: dependency during npm install).
#
# Build command (from the parent directory):
#   docker build -f sdlc-orchestrator/api/Dockerfile -t the-forge-api .
#
# =============================================================================

# --- Build stage -------------------------------------------------------------
FROM node:20-alpine AS builder

WORKDIR /build

# Copy humanlayer SDK (required for file: dependency resolution during npm ci)
COPY humanlayer/hld/sdk/typescript/ ./humanlayer/hld/sdk/typescript/

# Copy root package files and source
COPY sdlc-orchestrator/package*.json ./sdlc-orchestrator/
COPY sdlc-orchestrator/tsconfig.json ./sdlc-orchestrator/
COPY sdlc-orchestrator/src/ ./sdlc-orchestrator/src/

# Copy API package files and source
COPY sdlc-orchestrator/api/package*.json ./sdlc-orchestrator/api/
COPY sdlc-orchestrator/api/tsconfig.json ./sdlc-orchestrator/api/
COPY sdlc-orchestrator/api/tsup.config.ts ./sdlc-orchestrator/api/
COPY sdlc-orchestrator/api/src/ ./sdlc-orchestrator/api/src/

# Install root dependencies (resolves file:../humanlayer/hld/sdk/typescript)
WORKDIR /build/sdlc-orchestrator
RUN npm ci --ignore-scripts

# Install API dependencies (express, cors, winston + tsup for bundling)
WORKDIR /build/sdlc-orchestrator/api
RUN npm ci

# Bundle the API with tsup.
# This inlines all local source code (../../src/*) and pure-JS packages
# (@humanlayer/hld-sdk, zod, eventsource) into a single dist/index.js.
# Only express, cors, and winston remain as external runtime dependencies.
RUN npx tsup

# --- Runtime stage -----------------------------------------------------------
FROM node:20-alpine

RUN apk add --no-cache dumb-init git gettext \
  && addgroup -g 1001 -S appgroup \
  && adduser -u 1001 -S appuser -G appgroup

WORKDIR /app

# Copy bundled API output
COPY --from=builder /build/sdlc-orchestrator/api/dist ./dist

# Copy only the API's production node_modules (express, cors, winston).
# All other deps were bundled by tsup.
COPY --from=builder /build/sdlc-orchestrator/api/node_modules ./node_modules

# Copy production config (uses ${ENV_VAR} placeholders, no secrets)
COPY sdlc-orchestrator/sdlc.config.production.json ./sdlc.config.json

# Copy entrypoint (writes GitHub PEM key from env var to file)
COPY sdlc-orchestrator/api/entrypoint.sh ./entrypoint.sh

# Create secrets directory for runtime key files
# chown config file so appuser can run envsubst on it at startup
RUN mkdir -p /app/secrets \
  && chown appuser:appgroup /app/secrets \
  && chown appuser:appgroup /app/sdlc.config.json \
  && chown appuser:appgroup /app/entrypoint.sh

USER appuser

ENV PORT=8082
ENV NODE_ENV=production
ENV SDLC_CONFIG_PATH=/app/sdlc.config.json

EXPOSE 8082

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8082/health || exit 1

ENTRYPOINT ["dumb-init", "--"]
CMD ["sh", "/app/entrypoint.sh"]
