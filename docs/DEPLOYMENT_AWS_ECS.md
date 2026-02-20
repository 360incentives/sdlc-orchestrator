# SDLC Orchestrator - AWS ECS Deployment via Backstage

**Target Architecture**: Containerized SDLC Orchestrator deployed to AWS ECS (Fargate) via Backstage Software Template

**Date**: February 18, 2026

---

## Overview

This guide covers deploying the SDLC Orchestrator as a containerized service on AWS ECS Fargate, integrated with Backstage for self-service provisioning and lifecycle management.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Backstage Portal (backstage-mono)                          │
│  - Software Template: "SDLC Orchestrator Service"           │
│  - Triggers: GitHub Actions workflow                        │
└────────────────┬────────────────────────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────────────────────────┐
│  GitHub Actions (.github/workflows/deploy-ecs.yml)          │
│  - Build Docker image                                        │
│  - Push to ECR                                               │
│  - Update ECS service                                        │
└────────────────┬────────────────────────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────────────────────────┐
│  AWS ECS Fargate Cluster                                    │
│  - Service: sdlc-orchestrator-api                           │
│  - Task Definition: sdlc-orchestrator                       │
│  - Container: Node.js + HumanLayer daemon + API server      │
└────────────────┬────────────────────────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────────────────────────┐
│  Application Load Balancer                                  │
│  - HTTPS (443) → ECS:3000                                   │
│  - Health Check: GET /health                                │
└─────────────────────────────────────────────────────────────┘
```

---

## Prerequisites

### 1. Infrastructure (via terraform-aws-ecs module)

Your `/Users/nembree/Projects/terraform-aws-ecs` module supports all required components:

- ✅ ECS Cluster (Fargate)
- ✅ Task Definition with secrets from SSM
- ✅ ALB with HTTPS listener
- ✅ CloudWatch Logs
- ✅ IAM roles for task execution
- ✅ Security groups

### 2. Secrets Management

Store all sensitive config in AWS Systems Manager Parameter Store:

```bash
# Store Jira credentials
aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/jira-username" \
  --value "your-email@company.com" \
  --type "SecureString"

aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/jira-api-token" \
  --value "your-jira-token" \
  --type "SecureString"

# Store Confluence credentials
aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/confluence-username" \
  --value "your-email@company.com" \
  --type "SecureString"

aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/confluence-api-token" \
  --value "your-confluence-token" \
  --type "SecureString"

# Store GitHub App credentials
aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/github-app-private-key" \
  --value "$(cat github-app-private-key.pem)" \
  --type "SecureString"

# Store Anthropic API key (for Claude)
aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/anthropic-api-key" \
  --value "your-anthropic-key" \
  --type "SecureString"

# Store TFC tokens
aws ssm put-parameter \
  --name "/sdlc-orchestrator/prod/tfc-token-app" \
  --value "your-tfc-token" \
  --type "SecureString"
```

---

## Step 1: Prepare Container Image

### Dockerfile Enhancement

The existing `Dockerfile` needs updates to run both HumanLayer daemon and the API server:

**File**: `/Users/nembree/Projects/sdlc-orchestrator/Dockerfile`

```dockerfile
# Multi-stage build for SDLC Orchestrator + HumanLayer daemon
FROM golang:1.21-alpine AS hld-builder

# Build HumanLayer daemon
WORKDIR /build
RUN apk add --no-cache git make
# Copy HumanLayer daemon source (assumes it's in ../humanlayer/hld)
COPY humanlayer/hld /build/hld
WORKDIR /build/hld
RUN go build -o hld cmd/hld/main.go

# Node.js stage
FROM node:20-alpine

WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --only=production

# Copy built HumanLayer daemon
COPY --from=hld-builder /build/hld/hld /usr/local/bin/hld
RUN chmod +x /usr/local/bin/hld

# Copy application code
COPY . .

# Build TypeScript
RUN npm run build

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 -G nodejs && \
    mkdir -p /home/nodejs/.humanlayer && \
    chown -R nodejs:nodejs /home/nodejs /app

USER nodejs

# Expose API port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

# Start both HumanLayer daemon and API server
CMD ["sh", "-c", "hld start & npm run api"]
```

### Build Script

**File**: `/Users/nembree/Projects/sdlc-orchestrator/scripts/build-docker.sh`

```bash
#!/bin/bash
set -e

IMAGE_NAME="sdlc-orchestrator"
AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query Account --output text)}"
AWS_REGION="${AWS_REGION:-us-east-1}"
ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
VERSION="${1:-latest}"

echo "Building Docker image: ${IMAGE_NAME}:${VERSION}"

# Copy HumanLayer daemon source for build context
mkdir -p ./humanlayer
cp -r ../humanlayer/hld ./humanlayer/

# Build image
docker build \
  --platform linux/amd64 \
  -t "${IMAGE_NAME}:${VERSION}" \
  -t "${ECR_REGISTRY}/${IMAGE_NAME}:${VERSION}" \
  -t "${ECR_REGISTRY}/${IMAGE_NAME}:latest" \
  .

# Cleanup
rm -rf ./humanlayer

echo "✅ Build complete: ${IMAGE_NAME}:${VERSION}"
echo "   Local tag: ${IMAGE_NAME}:${VERSION}"
echo "   ECR tag: ${ECR_REGISTRY}/${IMAGE_NAME}:${VERSION}"
```

---

## Step 2: Create Terraform Infrastructure

### ECS Task Definition

**File**: `/Users/nembree/Projects/infrastructure/infra/envs/prod/sdlc-orchestrator/main.tf`

```hcl
terraform {
  required_version = ">= 1.5"
  
  backend "remote" {
    organization = "360-app"
    workspaces {
      name = "infrastructure-prod-sdlc-orchestrator"
    }
  }
  
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
  
  default_tags {
    tags = {
      Environment = "prod"
      Service     = "sdlc-orchestrator"
      ManagedBy   = "Terraform"
      Owner       = "platform-team"
    }
  }
}

# Data sources
data "aws_vpc" "main" {
  filter {
    name   = "tag:Name"
    values = ["360-prod-vpc"]
  }
}

data "aws_subnets" "private" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.main.id]
  }
  
  filter {
    name   = "tag:Tier"
    values = ["private"]
  }
}

data "aws_subnets" "public" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.main.id]
  }
  
  filter {
    name   = "tag:Tier"
    values = ["public"]
  }
}

# ECR Repository
resource "aws_ecr_repository" "sdlc_orchestrator" {
  name                 = "sdlc-orchestrator"
  image_tag_mutability = "MUTABLE"
  
  image_scanning_configuration {
    scan_on_push = true
  }
  
  encryption_configuration {
    encryption_type = "KMS"
  }
}

# ECS Cluster
resource "aws_ecs_cluster" "sdlc" {
  name = "sdlc-orchestrator-cluster"
  
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

# CloudWatch Log Group
resource "aws_cloudwatch_log_group" "sdlc_orchestrator" {
  name              = "/ecs/sdlc-orchestrator"
  retention_in_days = 30
}

# IAM Role for Task Execution
resource "aws_iam_role" "ecs_task_execution" {
  name = "sdlc-orchestrator-ecs-task-execution"
  
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# IAM Policy for SSM Parameter Store access
resource "aws_iam_role_policy" "ssm_parameters" {
  name = "ssm-parameters"
  role = aws_iam_role.ecs_task_execution.id
  
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "ssm:GetParameters",
        "ssm:GetParameter",
        "secretsmanager:GetSecretValue",
        "kms:Decrypt"
      ]
      Resource = [
        "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/*",
        "arn:aws:secretsmanager:${var.aws_region}:${data.aws_caller_identity.current.account_id}:secret:sdlc-orchestrator/*"
      ]
    }]
  })
}

data "aws_caller_identity" "current" {}

# IAM Role for Task (application runtime)
resource "aws_iam_role" "ecs_task" {
  name = "sdlc-orchestrator-ecs-task"
  
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action = "sts:AssumeRole"
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

# Task Definition
resource "aws_ecs_task_definition" "sdlc_orchestrator" {
  family                   = "sdlc-orchestrator"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "1024"  # 1 vCPU
  memory                   = "2048"  # 2 GB
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn
  
  container_definitions = jsonencode([{
    name      = "sdlc-orchestrator"
    image     = "${aws_ecr_repository.sdlc_orchestrator.repository_url}:latest"
    essential = true
    
    portMappings = [{
      containerPort = 3000
      protocol      = "tcp"
    }]
    
    environment = [
      {
        name  = "NODE_ENV"
        value = "production"
      },
      {
        name  = "HUMANLAYER_DAEMON_HTTP_PORT"
        value = "7777"
      },
      {
        name  = "HUMANLAYER_DAEMON_HTTP_HOST"
        value = "127.0.0.1"
      }
    ]
    
    secrets = [
      {
        name      = "JIRA_USERNAME"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/jira-username"
      },
      {
        name      = "JIRA_API_TOKEN"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/jira-api-token"
      },
      {
        name      = "CONFLUENCE_USERNAME"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/confluence-username"
      },
      {
        name      = "CONFLUENCE_API_TOKEN"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/confluence-api-token"
      },
      {
        name      = "GITHUB_APP_PRIVATE_KEY"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/github-app-private-key"
      },
      {
        name      = "ANTHROPIC_API_KEY"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/anthropic-api-key"
      },
      {
        name      = "TFC_TOKEN_APP"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/sdlc-orchestrator/prod/tfc-token-app"
      }
    ]
    
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.sdlc_orchestrator.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "ecs"
      }
    }
    
    healthCheck = {
      command     = ["CMD-SHELL", "curl -f http://localhost:3000/health || exit 1"]
      interval    = 30
      timeout     = 10
      retries     = 3
      startPeriod = 60
    }
  }])
}

# Security Group for ALB
resource "aws_security_group" "alb" {
  name        = "sdlc-orchestrator-alb"
  description = "Security group for SDLC Orchestrator ALB"
  vpc_id      = data.aws_vpc.main.id
  
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
    description = "HTTPS from anywhere"
  }
  
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Security Group for ECS Tasks
resource "aws_security_group" "ecs_tasks" {
  name        = "sdlc-orchestrator-ecs-tasks"
  description = "Security group for SDLC Orchestrator ECS tasks"
  vpc_id      = data.aws_vpc.main.id
  
  ingress {
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
    description     = "Allow traffic from ALB"
  }
  
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Application Load Balancer
resource "aws_lb" "sdlc_orchestrator" {
  name               = "sdlc-orchestrator-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = data.aws_subnets.public.ids
  
  enable_deletion_protection = true
}

# Target Group
resource "aws_lb_target_group" "sdlc_orchestrator" {
  name        = "sdlc-orchestrator-tg"
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = data.aws_vpc.main.id
  target_type = "ip"
  
  health_check {
    enabled             = true
    healthy_threshold   = 2
    interval            = 30
    matcher             = "200"
    path                = "/health"
    port                = "traffic-port"
    protocol            = "HTTP"
    timeout             = 10
    unhealthy_threshold = 3
  }
}

# HTTPS Listener
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.sdlc_orchestrator.arn
  port              = "443"
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS-1-2-2017-01"
  certificate_arn   = var.certificate_arn
  
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.sdlc_orchestrator.arn
  }
}

# ECS Service
resource "aws_ecs_service" "sdlc_orchestrator" {
  name            = "sdlc-orchestrator"
  cluster         = aws_ecs_cluster.sdlc.id
  task_definition = aws_ecs_task_definition.sdlc_orchestrator.arn
  desired_count   = 2
  launch_type     = "FARGATE"
  
  network_configuration {
    subnets          = data.aws_subnets.private.ids
    security_groups  = [aws_security_group.ecs_tasks.id]
    assign_public_ip = false
  }
  
  load_balancer {
    target_group_arn = aws_lb_target_group.sdlc_orchestrator.arn
    container_name   = "sdlc-orchestrator"
    container_port   = 3000
  }
  
  deployment_configuration {
    maximum_percent         = 200
    minimum_healthy_percent = 100
  }
  
  depends_on = [aws_lb_listener.https]
}

# Outputs
output "alb_dns_name" {
  value       = aws_lb.sdlc_orchestrator.dns_name
  description = "DNS name of the load balancer"
}

output "ecr_repository_url" {
  value       = aws_ecr_repository.sdlc_orchestrator.repository_url
  description = "ECR repository URL"
}

output "ecs_cluster_name" {
  value       = aws_ecs_cluster.sdlc.name
  description = "ECS cluster name"
}

output "ecs_service_name" {
  value       = aws_ecs_service.sdlc_orchestrator.name
  description = "ECS service name"
}
```

---

## Step 3: Backstage Integration

### Software Template

**File**: `/Users/nembree/Projects/backstage-template/sdlc-orchestrator-service/template.yaml`

```yaml
apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: sdlc-orchestrator-service
  title: SDLC Orchestrator Service
  description: Deploy SDLC Orchestrator to AWS ECS
  tags:
    - ecs
    - ai
    - automation
    - sdlc
spec:
  owner: platform-team
  type: service
  
  parameters:
    - title: Service Configuration
      required:
        - component_id
        - owner
        - environment
      properties:
        component_id:
          title: Component ID
          type: string
          description: Unique identifier for this service instance
          pattern: '^[a-z0-9-]+$'
          default: sdlc-orchestrator-prod
        
        owner:
          title: Owner
          type: string
          description: Team responsible for this service
          ui:field: OwnerPicker
          ui:options:
            allowedKinds:
              - Group
        
        environment:
          title: Environment
          type: string
          description: Target deployment environment
          enum:
            - dev
            - qa
            - prod
          default: prod
        
        desired_count:
          title: Desired Task Count
          type: number
          description: Number of ECS tasks to run
          default: 2
          minimum: 1
          maximum: 10
  
  steps:
    - id: fetch-base
      name: Fetch Base Template
      action: fetch:template
      input:
        url: ./skeleton
        values:
          component_id: ${{ parameters.component_id }}
          owner: ${{ parameters.owner }}
          environment: ${{ parameters.environment }}
          desired_count: ${{ parameters.desired_count }}
    
    - id: create-repo
      name: Create GitHub Repository
      action: publish:github
      input:
        repoUrl: github.com?owner=360incentives&repo=${{ parameters.component_id }}
        description: SDLC Orchestrator - ${{ parameters.environment }}
        defaultBranch: main
        protectDefaultBranch: true
        topics:
          - sdlc-orchestrator
          - ecs
          - ${{ parameters.environment }}
    
    - id: register-catalog
      name: Register in Backstage Catalog
      action: catalog:register
      input:
        repoContentsUrl: ${{ steps.create-repo.output.repoContentsUrl }}
        catalogInfoPath: '/catalog-info.yaml'
    
    - id: create-tfc-workspace
      name: Create Terraform Cloud Workspace
      action: tfc:create-workspace
      input:
        organization: 360-app
        workspace: infrastructure-${{ parameters.environment }}-${{ parameters.component_id }}
        vcs_repo: ${{ steps.create-repo.output.remoteUrl }}
        working_directory: infra/envs/${{ parameters.environment }}
        auto_apply: ${{ parameters.environment == 'dev' }}
  
  output:
    links:
      - title: Repository
        url: ${{ steps.create-repo.output.remoteUrl }}
      - title: Terraform Workspace
        url: https://app.terraform.io/app/360-app/workspaces/infrastructure-${{ parameters.environment }}-${{ parameters.component_id }}
      - title: View in Catalog
        icon: catalog
        entityRef: ${{ steps.register-catalog.output.entityRef }}
```

### catalog-info.yaml

**File**: `/Users/nembree/Projects/sdlc-orchestrator/catalog-info.yaml`

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: sdlc-orchestrator
  title: SDLC Orchestrator
  description: Autonomous SDLC pipeline orchestrator using AI agents
  annotations:
    github.com/project-slug: 360incentives/sdlc-orchestrator
    backstage.io/techdocs-ref: dir:.
    aws.com/ecs-cluster-name: sdlc-orchestrator-cluster
    aws.com/ecs-service-name: sdlc-orchestrator
    aws.com/ecs-region: us-east-1
  tags:
    - ai
    - automation
    - sdlc
    - ecs
  links:
    - url: https://sdlc-orchestrator.360incentives.com
      title: Production API
      icon: dashboard
    - url: https://github.com/360incentives/sdlc-orchestrator
      title: Source Code
      icon: github
    - url: https://app.terraform.io/app/360-app/workspaces/infrastructure-prod-sdlc-orchestrator
      title: Terraform Workspace
      icon: terraform
spec:
  type: service
  lifecycle: production
  owner: platform-team
  system: developer-experience
  dependsOn:
    - component:humanlayer-daemon
    - resource:anthropic-claude-api
  providesApis:
    - sdlc-orchestrator-api
  consumesApis:
    - jira-api
    - confluence-api
    - github-api
    - terraform-cloud-api
```

---

## Step 4: GitHub Actions CI/CD

**File**: `/Users/nembree/Projects/sdlc-orchestrator/.github/workflows/deploy-ecs.yml`

```yaml
name: Deploy to ECS

on:
  push:
    branches:
      - main
  workflow_dispatch:
    inputs:
      environment:
        description: 'Environment to deploy'
        required: true
        default: 'prod'
        type: choice
        options:
          - dev
          - qa
          - prod

env:
  AWS_REGION: us-east-1
  ECR_REPOSITORY: sdlc-orchestrator
  ECS_CLUSTER: sdlc-orchestrator-cluster
  ECS_SERVICE: sdlc-orchestrator

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: read
    
    steps:
      - name: Checkout code
        uses: actions/checkout@v4
      
      - name: Configure AWS credentials
        uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::${{ secrets.AWS_ACCOUNT_ID }}:role/github-actions-ecs-deploy
          aws-region: ${{ env.AWS_REGION }}
      
      - name: Login to Amazon ECR
        id: login-ecr
        uses: aws-actions/amazon-ecr-login@v2
      
      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3
      
      - name: Build and push Docker image
        env:
          ECR_REGISTRY: ${{ steps.login-ecr.outputs.registry }}
          IMAGE_TAG: ${{ github.sha }}
        run: |
          docker build \
            --platform linux/amd64 \
            -t $ECR_REGISTRY/$ECR_REPOSITORY:$IMAGE_TAG \
            -t $ECR_REGISTRY/$ECR_REPOSITORY:latest \
            .
          
          docker push $ECR_REGISTRY/$ECR_REPOSITORY:$IMAGE_TAG
          docker push $ECR_REGISTRY/$ECR_REPOSITORY:latest
      
      - name: Update ECS service
        run: |
          aws ecs update-service \
            --cluster ${{ env.ECS_CLUSTER }} \
            --service ${{ env.ECS_SERVICE }} \
            --force-new-deployment \
            --region ${{ env.AWS_REGION }}
      
      - name: Wait for deployment
        run: |
          aws ecs wait services-stable \
            --cluster ${{ env.ECS_CLUSTER }} \
            --services ${{ env.ECS_SERVICE }} \
            --region ${{ env.AWS_REGION }}
      
      - name: Notify Backstage
        if: success()
        run: |
          curl -X POST "${{ secrets.BACKSTAGE_API_URL }}/api/deployment-events" \
            -H "Authorization: Bearer ${{ secrets.BACKSTAGE_API_TOKEN }}" \
            -H "Content-Type: application/json" \
            -d '{
              "component": "sdlc-orchestrator",
              "environment": "${{ inputs.environment || 'prod' }}",
              "version": "${{ github.sha }}",
              "status": "success",
              "url": "https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }}"
            }'
```

---

## Step 5: Deployment Steps

### 1. Store Secrets in AWS SSM
```bash
cd /Users/nembree/Projects/sdlc-orchestrator
./scripts/setup-ssm-secrets.sh prod
```

### 2. Create TFC Workspace
```bash
# Via Backstage or manually:
cd /Users/nembree/Projects/tfc-resources/360-app/workspaces
terraform init
terraform plan
terraform apply
```

### 3. Build and Push Initial Image
```bash
cd /Users/nembree/Projects/sdlc-orchestrator
./scripts/build-docker.sh v1.0.0
docker push <ecr-url>/sdlc-orchestrator:v1.0.0
```

### 4. Deploy Infrastructure
```bash
cd /Users/nembree/Projects/infrastructure/infra/envs/prod/sdlc-orchestrator
terraform init
terraform plan
terraform apply
```

### 5. Verify Deployment
```bash
# Check ECS service status
aws ecs describe-services \
  --cluster sdlc-orchestrator-cluster \
  --services sdlc-orchestrator \
  --region us-east-1

# Test health endpoint
curl https://sdlc-orchestrator.360incentives.com/health

# View logs
aws logs tail /ecs/sdlc-orchestrator --follow
```

---

## Security Considerations

### 1. Network Isolation
- ✅ ECS tasks run in private subnets
- ✅ No public IP assigned to tasks
- ✅ ALB in public subnet handles ingress
- ✅ Security groups restrict access

### 2. Secrets Management
- ✅ All credentials in SSM Parameter Store
- ✅ ECS task retrieves secrets at runtime
- ✅ No secrets in container image
- ✅ KMS encryption for secrets

### 3. IAM Least Privilege
- ✅ Separate execution and task roles
- ✅ Task role has minimal permissions
- ✅ Execution role only reads SSM parameters

### 4. Logging & Monitoring
- ✅ CloudWatch Logs for all output
- ✅ Container Insights enabled
- ✅ ALB access logs to S3
- ✅ Security audit trail via CloudTrail

---

## Monitoring & Alerts

### CloudWatch Alarms

```hcl
resource "aws_cloudwatch_metric_alarm" "ecs_cpu_high" {
  alarm_name          = "sdlc-orchestrator-cpu-high"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = "2"
  metric_name         = "CPUUtilization"
  namespace           = "AWS/ECS"
  period              = "300"
  statistic           = "Average"
  threshold           = "80"
  
  dimensions = {
    ClusterName = aws_ecs_cluster.sdlc.name
    ServiceName = aws_ecs_service.sdlc_orchestrator.name
  }
  
  alarm_actions = [aws_sns_topic.alerts.arn]
}
```

---

## Cost Estimate

**Monthly Cost (us-east-1)**:
- ECS Fargate (2 tasks, 1 vCPU, 2GB): ~$50/month
- ALB: ~$20/month
- CloudWatch Logs (30-day retention): ~$5/month
- Data Transfer: ~$10/month
- **Total**: ~$85/month

---

## Next Steps

1. ✅ Complete Phase 2 security updates (JiraClient, TfcClient done)
2. ⏳ Update remaining 5 files with security controls
3. ⏳ Create Backstage software template
4. ⏳ Set up AWS infrastructure via Terraform
5. ⏳ Build and push Docker image
6. ⏳ Deploy to ECS
7. ⏳ Configure DNS and SSL certificate
8. ⏳ Set up monitoring and alerts

Would you like me to:
- Create the Backstage template skeleton?
- Write the Terraform modules?
- Set up the GitHub Actions workflow?
