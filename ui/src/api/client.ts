import type {
  RunSummary,
  RunDetail,
  LayerFullDetail,
  CreateRunParams,
  GitHubRepo,
  JiraProject,
  JiraInitiative,
  LayerName,
} from '../types';

const BASE_URL = '/api/sdlc-orchestrator';

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { 'Content-Type': 'application/json', ...options?.headers },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export const api = {
  // Runs
  listRuns: () => request<RunSummary[]>('/runs'),

  getRunDetail: (ticketId: string, workingDir: string) =>
    request<RunDetail>(
      `/runs/${encodeURIComponent(ticketId)}?workingDir=${encodeURIComponent(workingDir)}`,
    ),

  createRun: (params: CreateRunParams) =>
    request<{ ticketId: string; status: string }>('/runs', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  resumeRun: (ticketId: string, workingDir: string, fromLayer?: LayerName) =>
    request<{ ticketId: string; status: string }>(
      `/runs/${encodeURIComponent(ticketId)}/resume`,
      {
        method: 'POST',
        body: JSON.stringify({ workingDir, fromLayer }),
      },
    ),

  cancelRun: (ticketId: string) =>
    request<{ ticketId: string; status: string }>(
      `/runs/${encodeURIComponent(ticketId)}`,
      { method: 'DELETE' },
    ),

  // Layer actions
  getLayerDetail: (ticketId: string, layer: LayerName, workingDir: string) =>
    request<LayerFullDetail>(
      `/runs/${encodeURIComponent(ticketId)}/layers/${layer}?workingDir=${encodeURIComponent(workingDir)}`,
    ),

  approveGate: (ticketId: string, layer: LayerName, workingDir: string) =>
    request<{ ticketId: string; layer: string; status: string }>(
      `/runs/${encodeURIComponent(ticketId)}/layers/${layer}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ workingDir }),
      },
    ),

  resetLayer: (ticketId: string, layer: LayerName, workingDir: string) =>
    request<{ ticketId: string; layer: string; previousStatus: string; status: string }>(
      `/runs/${encodeURIComponent(ticketId)}/layers/${layer}/reset`,
      {
        method: 'POST',
        body: JSON.stringify({ workingDir }),
      },
    ),

  denyGate: (ticketId: string, layer: LayerName, workingDir: string, reason?: string) =>
    request<{ ticketId: string; layer: string; status: string }>(
      `/runs/${encodeURIComponent(ticketId)}/layers/${layer}/deny`,
      {
        method: 'POST',
        body: JSON.stringify({ workingDir, reason }),
      },
    ),

  // Lookups
  listGithubRepos: () => request<GitHubRepo[]>('/github/repos'),
  listJiraProjects: () => request<JiraProject[]>('/jira/projects'),
  listJiraInitiatives: (project: string) =>
    request<JiraInitiative[]>(`/jira/initiatives?project=${encodeURIComponent(project)}`),

  // SSE
  sseUrl: (ticketId: string, workingDir: string) =>
    `${BASE_URL}/runs/${encodeURIComponent(ticketId)}/events?workingDir=${encodeURIComponent(workingDir)}`,
};
