export const LAYER_NAMES = [
  'initiation',
  'planning',
  'design',
  'development',
  'build',
  'ci-pipeline',
  'test',
  'deploy',
  'release',
  'close',
  'maintenance',
] as const;

export type LayerName = (typeof LAYER_NAMES)[number];

export type LayerStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'failed' | 'denied';

export interface Step {
  name: string;
  description: string;
  promptKey?: string;
}

export interface TicketInfo {
  title?: string;
  body?: string;
  labels?: string[];
  url?: string;
}

export interface LayerResult {
  success: boolean;
  summary: string;
  sessionIds: string[];
  artifacts?: Record<string, unknown>;
  error?: string;
}

export interface LayerState {
  status: LayerStatus;
  sessionIds: string[];
  approvalId?: string;
  result?: LayerResult;
  startedAt?: string;
  completedAt?: string;
}

export interface RunState {
  ticketId: string;
  workingDir: string;
  currentLayer: LayerName;
  layers: Record<LayerName, LayerState>;
  createdAt: string;
  updatedAt: string;
}

export interface RunContext {
  ticketId: string;
  workingDir: string;
  previousResults: Record<string, LayerResult>;
  config: SDLCConfig;
  ticket?: TicketInfo;
  pipelineStandards?: import('./pipeline-standards.js').PipelineStandards;
}

export interface LayerConfig {
  enabled: boolean;
  model?: 'opus' | 'sonnet' | 'haiku';
  maxTurns?: number;
  customInstructions?: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  additionalDirectories?: string[];
  autoApproveEnvironments?: string[]; // Deploy layer: environments to auto-approve (default: all)
}

export interface DaemonConfig {
  baseUrl: string;
  port: number;
}

export interface ConfluenceConfig {
  url: string;
  username: string;
  apiToken: string;
  spaces: {
    architecture: string;
    techStandards: string;
    security: string;
  };
}

export interface JiraConfig {
  url: string;
  username: string;
  apiToken: string;
}

export interface GitHubConfig {
  org: string; // e.g., '360incentives'
  repoSetupWorkflow: string; // e.g., 'repo-setup.yml'
  appId?: number; // GitHub App ID
  clientId?: string; // GitHub App Client ID
  installationId?: number; // GitHub App Installation ID
  privateKeyPath?: string; // Path to GitHub App PEM private key file
}

export interface TfcOrgConfig {
  apiToken?: string; // Terraform Cloud API token for this org
}

export interface TfcConfig {
  resourcesRepoDir: string; // local path to tfc-resources repo
  organizations: Record<string, TfcOrgConfig>; // keyed by org name, e.g., '360-app'
}

export interface PipelineStandardsConfig {
  qualityGatesPath: string;   // path to quality-gates.yml
  framework?: string;          // optional: 'nodejs' | 'dotnet' | 'python' | 'terraform' | etc.
}

export interface UnleashConfig {
  baseUrl: string;                 // e.g., 'https://unleash.internal.company.com'
  apiToken: string;                // Admin API token
  projectId: string;               // Unleash project ID (default: 'default')
  environments: {
    dev: string;                   // Unleash environment name for dev
    qa: string;
    staging: string;
    prod: string;
  };
  segments?: {
    internal: string;              // Segment key for internal employees
    beta: string;                  // Segment key for beta users
  };
  defaultBetaPercentage?: number;  // Default: 25
  rolloutDwellTimeMs?: {           // Dwell time between rollout stages
    internal?: number;             // ms to wait after internal rollout (default: 0)
    beta?: number;                 // ms to wait after beta rollout (default: 0)
  };
}

export interface DefaultsConfig {
  model: 'opus' | 'sonnet' | 'haiku';
  maxTurns: number;
  permissionPromptTool: string;
  dangerouslySkipPermissions: boolean;
  dangerouslySkipPermissionsTimeoutMinutes: number;
}

export interface SDLCConfig {
  daemon: DaemonConfig;
  defaults: DefaultsConfig;
  confluence?: ConfluenceConfig;
  jira?: JiraConfig;
  github?: GitHubConfig;
  tfc?: TfcConfig;
  unleash?: UnleashConfig;
  pipelineStandards?: PipelineStandardsConfig;
  layers: Record<LayerName, LayerConfig>;
}

export interface RunOptions {
  ticketId: string;
  workingDir: string;
  fromLayer?: LayerName;
  toLayer?: LayerName;
  singleLayer?: LayerName;
  configPath?: string;
  ticketTitle?: string;
  ticketBody?: string;
}

export interface ValidationResult {
  ok: boolean;
  missing: string[];
}

export interface ProofAuditCheck {
  check: string;
  passed: boolean;
  evidence: string;
}

export interface ProofAuditResult {
  passed: boolean;
  issues: string[];
  warnings: string[];
  proof: ProofAuditCheck[];
}
