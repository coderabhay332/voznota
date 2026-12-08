#!/usr/bin/env bash
# deploy.sh — Build, push, and redeploy all VozNota services
# Usage: ./deploy.sh [backend|launcher|bot|all]
set -euo pipefail

REGION="${AWS_REGION:-sa-east-1}"
PREFIX="voznota"
CLUSTER="${PREFIX}-cluster"
SERVICE="${1:-all}"

# Get ECR registry from Terraform output
BACKEND_REPO=$(terraform -chdir=infra output -raw backend_repo_url 2>/dev/null || echo "")
LAUNCHER_REPO=$(terraform -chdir=infra output -raw launcher_repo_url 2>/dev/null || echo "")
BOT_REPO=$(terraform -chdir=infra output -raw bot_repo_url 2>/dev/null || echo "")
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ECR_REGISTRY="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"

# ECR login
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$ECR_REGISTRY"

build_and_push() {
  local name=$1
  local context=$2
  local dockerfile=$3
  local repo=$4

  echo "→ Building $name..."
  docker build -f "$dockerfile" -t "${repo}:latest" -t "${repo}:$(git rev-parse --short HEAD)" "$context"
  echo "→ Pushing $name..."
  docker push "${repo}:latest"
  docker push "${repo}:$(git rev-parse --short HEAD)"
}

redeploy_service() {
  local svc=$1
  echo "→ Redeploying ECS service: $svc"
  aws ecs update-service \
    --cluster "$CLUSTER" \
    --service "${PREFIX}-${svc}" \
    --force-new-deployment \
    --region "$REGION" \
    --output json | jq '.service.deployments[0].status'
}

case "$SERVICE" in
  backend|all)
    build_and_push backend backend backend/Dockerfile "$BACKEND_REPO"
    redeploy_service backend
    ;;&
  launcher|all)
    build_and_push launcher bot bot/Dockerfile.launcher "$LAUNCHER_REPO"
    redeploy_service launcher
    ;;&
  bot|all)
    build_and_push bot bot bot/Dockerfile "$BOT_REPO"
    echo "→ Bot task definition updated — new bots will use latest image"
    # Force task def re-registration so RunTask picks up new image
    aws ecs register-task-definition \
      --family "${PREFIX}-bot" \
      --region "$REGION" \
      --cli-input-json "$(aws ecs describe-task-definition --task-definition ${PREFIX}-bot --query taskDefinition --region $REGION)" \
      > /dev/null
    ;;
esac

echo "✓ Deploy complete"
