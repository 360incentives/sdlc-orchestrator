#!/bin/sh
set -e

# Write GitHub App private key from env var to file
# (ECS injects the PEM content via Secrets Manager)
if [ -n "$GITHUB_APP_PRIVATE_KEY" ]; then
  mkdir -p /app/secrets
  printf '%s' "$GITHUB_APP_PRIVATE_KEY" > /app/secrets/github-private-key.pem
  chmod 600 /app/secrets/github-private-key.pem
fi

# Substitute environment variables in the config template
# Produces the final config with real values from ECS secrets/env
if [ -f /app/sdlc.config.json ]; then
  envsubst < /app/sdlc.config.json > /tmp/sdlc.config.resolved.json
  cat /tmp/sdlc.config.resolved.json > /app/sdlc.config.json
  rm -f /tmp/sdlc.config.resolved.json
fi

exec node dist/index.js
