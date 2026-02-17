#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# The Forge — Build and push Docker image to ECR
# =============================================================================

REPO="471112658805.dkr.ecr.us-east-1.amazonaws.com/infra-forge-api-nonprod"
AWS_PROFILE="shared-services"
REGION="us-east-1"
TAG="${1:-latest}"
BUILD_CONTEXT=".."

echo "==> Authenticating with ECR..."
aws ecr get-login-password --profile "$AWS_PROFILE" --region "$REGION" \
  | docker login --username AWS --password-stdin "471112658805.dkr.ecr.$REGION.amazonaws.com"

echo "==> Building image (linux/amd64)..."
docker build \
  --platform linux/amd64 \
  -f api/Dockerfile \
  -t "$REPO:$TAG" \
  "$BUILD_CONTEXT"

echo "==> Pushing $REPO:$TAG..."
docker push "$REPO:$TAG"

echo "==> Done. Image pushed: $REPO:$TAG"
