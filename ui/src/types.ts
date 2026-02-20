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
export type RunStatus = 'running' | 'paused' | 'failed' | 'completed' | 'stalled';

export const LAYER_LABELS: Record<LayerName, string> = {
  initiation: 'Initiation',
  planning: 'Planning',
  design: 'Design',
  development: 'Development',
  build: 'Build',
  'ci-pipeline': 'CI Pipeline',
  test: 'Test',
  deploy: 'Deploy',
  release: 'Release',
  close: 'Close',
  maintenance: 'Maintenance',
};

// GET /runs list response
export interface RunSummary {
  ticketId: string;
  workingDir: string;
  currentLayer: LayerName;
  status: RunStatus;
  layerStatuses: Record<LayerName, LayerStatus>;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// GET /runs/:ticketId response
export interface RunDetail {
  ticketId: string;
  workingDir: string;
  currentLayer: LayerName;
  status: RunStatus;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  layers: Record<LayerName, LayerDetail>;
}

export interface LayerDetail {
  name: string;
  status: LayerStatus;
  sessionIds: string[];
  proofAudit?: ProofAuditResult;
  costUsd?: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  requiresHumanReview?: boolean;
  summary?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ProofAuditResult {
  passed: boolean;
  issues: string[];
  warnings: string[];
  proof: Array<{ check: string; passed: boolean; evidence: string }>;
}

// GET /runs/:ticketId/layers/:layer response
export interface LayerFullDetail {
  name: string;
  status: LayerStatus;
  sessionIds: string[];
  approvalId?: string;
  result?: {
    success: boolean;
    summary: string;
    sessionIds: string[];
    artifacts?: Record<string, unknown>;
    error?: string;
  };
  startedAt?: string;
  completedAt?: string;
}

// SSE raw RunState (as persisted to disk)
export interface RunState {
  ticketId: string;
  workingDir: string;
  currentLayer: LayerName;
  layers: Record<LayerName, LayerState>;
  createdAt: string;
  updatedAt: string;
}

export interface LayerState {
  status: LayerStatus;
  sessionIds: string[];
  approvalId?: string;
  result?: {
    success: boolean;
    summary: string;
    sessionIds: string[];
    artifacts?: Record<string, unknown>;
    error?: string;
  };
  startedAt?: string;
  completedAt?: string;
}

// POST /runs request body
export interface CreateRunParams {
  ticketId?: string;
  supplementalContext?: string;
  createEpic?: boolean;
  jiraProject?: string;
  initiativeKey?: string;
  epicSummary?: string;
  epicDescription?: string;
  githubRepoMode?: 'existing' | 'new';
  githubRepo?: string;
  newRepoName?: string;
  fromLayer?: LayerName;
  toLayer?: LayerName;
  singleLayer?: LayerName;
}

// Lookup types
export interface GitHubRepo {
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface JiraProject {
  key: string;
  name: string;
}

export interface JiraInitiative {
  key: string;
  summary: string;
}
