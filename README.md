# SDLC Orchestrator

An autonomous SDLC pipeline orchestrator that uses AI agents to manage the full software development lifecycle from ticket creation through deployment. Each phase is executed by specialized agents with built-in quality gates and standards validation.

## Quick Start

```bash
# Navigate to the project directory
cd /Users/nembree/Projects/sdlc-orchestrator

# Run the CLI to see available commands
npm run dev -- --help

# Or check pipeline status for a ticket
npm run dev -- status --ticket ENG-123 --working-dir /path/to/your/project
```

## Overview

The SDLC Orchestrator automates the software development lifecycle by orchestrating AI agents through each phase:

1. **Initiation** — Problem analysis, scope definition, risk assessment
2. **Planning** — Architecture decisions, approach selection, ADR publication
3. **Design** — Technical design documents, standards compliance audit
4. **Development** — Code implementation across multiple repositories
5. **Build** — CI/CD pipeline setup, artifact creation
6. **Test** — Test implementation, quality verification
7. **Deploy** — Infrastructure deployment, environment rollout
8. **Release** — Feature flag management, staged rollout
9. **Close** — Documentation, retrospective
10. **Maintenance** — (Future) Ongoing support and optimization

Each layer includes autonomous quality gates that validate outputs against organizational standards. The pipeline automatically proceeds when standards are met or pauses for human review when deviations are detected.

## Features

- **Autonomous Execution** — Agents run end-to-end with minimal human intervention
- **Standards Validation** — Built-in compliance checks against Confluence standards
- **Quality Gates** — Automatic decision points between phases
- **Multi-Repository** — Works across multiple codebases simultaneously
- **Jira Integration** — Creates epics, stories, tracks status transitions
- **Confluence Integration** — Publishes ADRs and design documents
- **GitHub Integration** — Creates repos, PRs, manages code reviews
- **Terraform Cloud** — Workspace creation and configuration
- **Unleash Integration** — Feature flag setup and staged rollouts
- **State Management** — Resumable pipelines with full audit trail
- **Cost Tracking** — Per-layer API usage and cost reporting

## Prerequisites

- **Node.js** 18+ and npm/yarn
- **HumanLayer Daemon** — Must be running at `http://127.0.0.1:7777` ([installation guide](https://github.com/humanlayer/humanlayer))
- **Git** — For repository operations
- **Jira** (optional) — For ticket management
- **Confluence** (optional) — For ADR/design doc publishing
- **GitHub** (optional) — For repository and PR management
- **Terraform Cloud** (optional) — For workspace provisioning
- **Unleash** (optional) — For feature flag management

### Starting the HumanLayer Daemon

The SDLC Orchestrator requires the HumanLayer daemon to be running. Start it in a separate terminal:

```bash
cd /Users/nembree/Projects/humanlayer/hld
./hld
```

The daemon will start on port 7777 and must remain running for the orchestrator to function.

**Verify the daemon is running:**

```bash
curl http://127.0.0.1:7777/api/v1/health
```

## Installation

### CLI Tool

```bash
# Clone the repository
git clone <repo-url>
cd sdlc-orchestrator

# Install dependencies
npm install

# Build the CLI tool
npm run build

# Link globally (optional)
npm link

# Verify installation
sdlc --help
```

### Configuration

1. Copy the example configuration:

```bash
cp sdlc.config.example.json sdlc.config.json
```

2. Edit `sdlc.config.json` with your credentials:

```json
{
  "daemon": {
    "baseUrl": "http://127.0.0.1:7777/api/v1",
    "port": 7777
  },
  "defaults": {
    "model": "sonnet",
    "maxTurns": 50,
    "permissionPromptTool": "mcp__codelayer__request_permission"
  },
  "confluence": {
    "url": "https://your-instance.atlassian.net/wiki",
    "username": "${CONFLUENCE_USERNAME}",
    "apiToken": "${CONFLUENCE_API_TOKEN}",
    "spaces": {
      "architecture": "EA",
      "techStandards": "Standards",
      "security": "INFOSEC"
    }
  },
  "jira": {
    "url": "https://your-instance.atlassian.net",
    "username": "${JIRA_USERNAME}",
    "apiToken": "${JIRA_API_TOKEN}"
  },
  "github": {
    "org": "your-org",
    "repoSetupWorkflow": "repo-setup.yml",
    "appId": 123456,
    "clientId": "${GITHUB_APP_CLIENT_ID}",
    "installationId": 789012,
    "privateKeyPath": "${GITHUB_APP_PRIVATE_KEY_PATH}"
  },
  "tfc": {
    "resourcesRepoDir": "/path/to/tfc-resources",
    "organizations": {
      "360-app": {
        "apiToken": "${TFC_TOKEN_APP}"
      },
      "360-legacy": {
        "apiToken": "${TFC_TOKEN_LEGACY}"
      }
    }
  },
  "unleash": {
    "baseUrl": "https://unleash.your-company.com",
    "apiToken": "${UNLEASH_API_TOKEN}",
    "projectId": "default",
    "environments": {
      "dev": "development",
      "qa": "qa",
      "staging": "staging",
      "prod": "production"
    }
  },
  "layers": {
    "initiation": { "enabled": true, "model": "sonnet" },
    "planning": { "enabled": true, "model": "opus" },
    "design": { "enabled": true, "model": "sonnet" },
    "development": { "enabled": true, "model": "opus", "maxTurns": 200 },
    "build": { "enabled": true, "model": "sonnet" },
    "test": { "enabled": true, "model": "sonnet" },
    "deploy": { "enabled": false },
    "release": { "enabled": true, "model": "sonnet" },
    "close": { "enabled": true, "model": "sonnet" },
    "maintenance": { "enabled": false }
  }
}
```

**Important**: The `sdlc.config.json` file contains sensitive API tokens and should never be committed to version control. It's already listed in `.gitignore`.

### Environment Variables

You can use environment variables in the config file with `${VAR_NAME}` syntax:

```bash
export CONFLUENCE_USERNAME="your-email@company.com"
export CONFLUENCE_API_TOKEN="your-token"
export JIRA_USERNAME="your-email@company.com"
export JIRA_API_TOKEN="your-token"
export GITHUB_APP_PRIVATE_KEY_PATH="/path/to/private-key.pem"
export TFC_TOKEN_APP="your-tfc-token"
export UNLEASH_API_TOKEN="your-unleash-token"
```

## CLI Usage

The CLI tool can be run in development mode without building, or you can build and install it globally.

### Development Mode (No Build Required)

Run the CLI directly using `npm run dev` followed by `--` and then your command:

```bash
# Create and run a new pipeline
npm run dev -- new \
  --working-dir /path/to/project \
  --project ID \
  --parent PED-1007

# Run pipeline for existing ticket
npm run dev -- run \
  --ticket ENG-123 \
  --working-dir /path/to/project

# Check pipeline status
npm run dev -- status \
  --ticket ENG-123 \
  --working-dir /path/to/project

# Resume a paused pipeline
npm run dev -- resume \
  --ticket ENG-123 \
  --working-dir /path/to/project

# List available layers
npm run dev -- layers

# Get help
npm run dev -- --help
```

### Production Mode (Build and Install)

For easier usage, you can build and install the CLI globally:

```bash
# Build the CLI
npm run build

# Install globally
npm link

# Now you can use the 'sdlc' command directly
sdlc --help
```

### Create and Run a New Pipeline

The `new` command creates a Jira epic and runs the full autonomous pipeline:

```bash
# Using npm run dev
npm run dev -- new \
  --working-dir /path/to/project \
  --project ID \
  --parent PED-1007

# Or if installed globally
sdlc new \
  --working-dir /path/to/project \
  --project ID \
  --parent PED-1007
```

You'll be prompted to provide:
- Problem summary (one line)
- Problem description
- Technical details (accounts, services, technologies)
- Constraints or requirements (optional)

The orchestrator creates the epic and starts the pipeline automatically.

### Run Pipeline for Existing Ticket

```bash
npm run dev -- run \
  --ticket ENG-123 \
  --working-dir /path/to/project
```

### Run Specific Layers

```bash
# Run a single layer
npm run dev -- run --ticket ENG-123 --working-dir /path/to/project --layer planning

# Run from a layer to the end
npm run dev -- run --ticket ENG-123 --working-dir /path/to/project --from design

# Run a range of layers
npm run dev -- run --ticket ENG-123 --working-dir /path/to/project --from design --to build
```

### Check Pipeline Status

```bash
npm run dev -- status --ticket ENG-123 --working-dir /path/to/project
```

Output:
```
Pipeline: ENG-123
Working dir: /path/to/project
Current layer: design
Started: 2026-02-17T10:30:00.000Z
Updated: 2026-02-17T11:45:00.000Z

  ✓ initiation    completed
  ✓ planning      completed
  ▶ design        running
  · development   pending
  · build         pending
  · test          pending
  · deploy        skipped
  · release       pending
  · close         pending
  · maintenance   skipped
```

### Resume a Paused Pipeline

If the pipeline pauses for human review, resolve the issues and resume:

```bash
npm run dev -- resume --ticket ENG-123 --working-dir /path/to/project
```

### List Available Layers

```bash
npm run dev -- layers
```

### Use Custom Config

```bash
npm run dev -- run \
  --ticket ENG-123 \
  --working-dir /path/to/project \
  --config /path/to/custom-config.json
```

## UI Usage

The orchestrator includes a web UI for monitoring pipeline runs and viewing status.

### Setup

```bash
cd ui
npm install
```

### Development Mode

```bash
cd ui
npm run dev
```

Visit `http://localhost:5173`

### Production Build

```bash
cd ui
npm run build
npm run preview
```

### Features

- **Dashboard** — View all pipeline runs across projects
- **Run Detail** — See layer-by-layer progress, artifacts, and costs
- **New Run** — Start a new pipeline from the UI
- **Real-time Status** — Monitor running pipelines

## REST API (Optional)

The orchestrator includes an optional REST API for integration with tools like Backstage.

### Setup

```bash
cd api
npm install
```

### Start API Server

```bash
# Development mode (recommended)
cd api
SDLC_CONFIG_PATH=../sdlc.config.json npx tsx --watch src/index.ts

# Or use the npm script
cd api
npm run dev

# Production mode (requires build first)
npm run build
npm start
```

Default port: `3000`

### Endpoints

- `GET /api/runs` — List all pipeline runs
- `GET /api/runs/:ticketId` — Get run details
- `POST /api/runs` — Start a new pipeline run
- `POST /api/runs/:ticketId/resume` — Resume a paused pipeline
- `GET /api/layers` — List all SDLC layers

## Architecture

### Layer Execution Flow

```
┌─────────────┐
│  Initiation │ → Problem analysis, risk assessment
└──────┬──────┘
       ↓ Quality Gate (Standards validation)
┌─────────────┐
│  Planning   │ → Architecture decision, ADR creation
└──────┬──────┘
       ↓ Quality Gate (ADR completeness)
┌─────────────┐
│   Design    │ → Technical design, compliance audit
└──────┬──────┘
       ↓ Quality Gate (Design compliance)
┌─────────────┐
│ Development │ → Multi-repo code implementation
└──────┬──────┘
       ↓ Quality Gate (Code review readiness)
┌─────────────┐
│    Build    │ → CI/CD setup, artifact creation
└──────┬──────┘
       ↓ Quality Gate (Build success)
┌─────────────┐
│    Test     │ → Test implementation, execution
└──────┬──────┘
       ↓ Quality Gate (Test coverage)
┌─────────────┐
│   Deploy    │ → Infrastructure deployment
└──────┬──────┘
       ↓ Quality Gate (Deployment success)
┌─────────────┐
│   Release   │ → Feature flag staged rollout
└──────┬──────┘
       ↓ Quality Gate (Release verification)
┌─────────────┐
│    Close    │ → Documentation, retrospective
└─────────────┘
```

### Quality Gates

Each layer includes autonomous quality gates that:

1. **Validate outputs** against JSON schemas
2. **Check standards compliance** via Confluence search
3. **Run proof audits** to verify artifacts exist
4. **Flag human review** when deviations or gaps are found
5. **Auto-proceed** when validation passes

### State Management

Pipeline state is stored in `.sdlc-orchestrator/<ticket-id>.json`:

```json
{
  "ticketId": "ENG-123",
  "workingDir": "/path/to/project",
  "currentLayer": "design",
  "layers": {
    "initiation": {
      "status": "completed",
      "sessionIds": ["session-abc"],
      "result": {
        "success": true,
        "summary": "Problem validated, 5 stories created",
        "artifacts": { ... }
      }
    }
  },
  "createdAt": "2026-02-17T10:30:00.000Z",
  "updatedAt": "2026-02-17T11:45:00.000Z"
}
```

### Agent System

Agents are configured per-layer in `sdlc.config.json`:

- **Model**: `opus` (most capable), `sonnet` (balanced), or `haiku` (fast)
- **Max Turns**: Maximum conversation turns before halting
- **Tools**: Allow/deny specific MCP tools per layer
- **Auto-Approval**: Skip human approval for specific environments

### Tool Access Control

Each layer specifies allowed/disallowed tools:

- **Initiation**: Read-only + search (no code changes)
- **Planning**: + Confluence write (for ADRs)
- **Design**: + Confluence write (for design docs)
- **Development**: Full code editing capabilities
- **Build/Test/Deploy**: Layer-specific tool access

## Cost Tracking

Each layer tracks API usage costs:

```bash
sdlc status --ticket ENG-123
```

Output includes per-layer costs:
```
  ✓ initiation    completed ($0.0234)
  ✓ planning      completed ($0.1456)
  ✓ design        completed ($0.0892)
```

## Troubleshooting

### "Cannot connect to HumanLayer daemon"

Ensure the HumanLayer daemon is running:

```bash
# Check if daemon is running
curl http://127.0.0.1:7777/api/v1/health

# Start the daemon (see HumanLayer docs)
```

### "Jira ticket not found"

Verify:
- Ticket ID is correct
- Jira credentials are valid
- User has access to the ticket's project

### "Pipeline paused for human review"

The agent flagged issues requiring human attention. Check the Jira comment for details, resolve the issues, then:

```bash
sdlc resume --ticket <ticket-id> --working-dir <path>
```

### State Corruption

If the state file becomes corrupted:

```bash
# Back up the state
cp .sdlc-orchestrator/ENG-123.json .sdlc-orchestrator/ENG-123.json.bak

# Edit or remove the state file
rm .sdlc-orchestrator/ENG-123.json

# Restart from a specific layer
sdlc run --ticket ENG-123 --working-dir . --from <layer>
```

## Development

### Project Structure

```
sdlc-orchestrator/
├── bin/
│   └── sdlc.ts              # CLI entry point
├── src/
│   ├── client.ts            # HumanLayer daemon client
│   ├── orchestrator.ts      # Main pipeline orchestrator
│   ├── state.ts             # State management
│   ├── config.ts            # Configuration loader
│   ├── jira-client.ts       # Jira API wrapper
│   ├── confluence-client.ts # Confluence API wrapper
│   ├── github-client.ts     # GitHub API wrapper
│   ├── tfc-client.ts        # Terraform Cloud API wrapper
│   ├── unleash-client.ts    # Unleash API wrapper
│   ├── proof-auditor.ts     # Artifact verification
│   ├── pipeline-standards.ts# Quality gate standards loader
│   ├── types.ts             # TypeScript types
│   ├── layers/
│   │   ├── 01-initiation.ts
│   │   ├── 02-planning.ts
│   │   ├── 03-design.ts
│   │   ├── 04-development.ts
│   │   ├── 05-build.ts
│   │   ├── 06-test.ts
│   │   ├── 07-deploy.ts
│   │   ├── 08-release.ts
│   │   ├── 09-close.ts
│   │   └── 10-maintenance.ts
│   └── prompts/
│       ├── initiation.md
│       ├── planning.md
│       ├── design.md
│       ├── development.md
│       └── ...
├── ui/                      # React web interface
├── api/                     # REST API server
└── sdlc.config.example.json # Example configuration
```

### Build

```bash
npm run build        # Build CLI
cd ui && npm run build    # Build UI
cd api && npm run build   # Build API
```

### Type Checking

```bash
npm run typecheck
```

### Watch Mode (Development)

```bash
npm run dev          # CLI in watch mode
cd ui && npm run dev      # UI dev server
cd api && npm run dev     # API dev server
```

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests if applicable
5. Run type checking and builds
6. Submit a pull request

## License

[Your License Here]

## Support

For issues and questions:
- GitHub Issues: [repo-url]/issues
- Documentation: [docs-url]
- Slack: #sdlc-orchestrator
