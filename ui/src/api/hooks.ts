import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from './client';
import type {
  RunDetail,
  RunState,
  RunStatus,
  LayerDetail,
  LayerName,
  CreateRunParams,
} from '../types';
import { LAYER_NAMES } from '../types';

// ---- Queries ----

export function useRuns() {
  return useQuery({
    queryKey: ['runs'],
    queryFn: api.listRuns,
    refetchInterval: (query) =>
      query.state.status === 'error' ? false : 15000,
    retry: 1,
  });
}

export function useRunDetail(ticketId: string, workingDir: string) {
  return useQuery({
    queryKey: ['run', ticketId],
    queryFn: () => api.getRunDetail(ticketId, workingDir),
    enabled: !!ticketId && !!workingDir,
    refetchInterval: (query) => {
      const run = query.state.data as RunDetail | undefined;
      if (query.state.status === 'error') return false;
      // Poll faster when the run is active
      if (run?.isActive || run?.status === 'running') return 3000;
      return 10000;
    },
  });
}

export function useLayerDetail(ticketId: string, layer: LayerName, workingDir: string) {
  return useQuery({
    queryKey: ['layer', ticketId, layer],
    queryFn: () => api.getLayerDetail(ticketId, layer, workingDir),
    enabled: !!ticketId && !!layer && !!workingDir,
    refetchInterval: 5000,
  });
}

export function useGithubRepos() {
  return useQuery({
    queryKey: ['github-repos'],
    queryFn: api.listGithubRepos,
    staleTime: 60_000,
  });
}

export function useJiraProjects() {
  return useQuery({
    queryKey: ['jira-projects'],
    queryFn: api.listJiraProjects,
    staleTime: 60_000,
  });
}

export function useJiraInitiatives(project: string) {
  return useQuery({
    queryKey: ['jira-initiatives', project],
    queryFn: () => api.listJiraInitiatives(project),
    enabled: !!project,
    staleTime: 60_000,
  });
}

// ---- Mutations ----

export function useCreateRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: CreateRunParams) => api.createRun(params),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['runs'] }),
  });
}

export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ticketId: string) => api.cancelRun(ticketId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['runs'] }),
  });
}

export function useResumeRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      ticketId,
      workingDir,
      fromLayer,
    }: {
      ticketId: string;
      workingDir: string;
      fromLayer?: LayerName;
    }) => api.resumeRun(ticketId, workingDir, fromLayer),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['run', vars.ticketId] });
      qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useApproveGate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      ticketId,
      layer,
      workingDir,
    }: {
      ticketId: string;
      layer: LayerName;
      workingDir: string;
    }) => api.approveGate(ticketId, layer, workingDir),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['run', vars.ticketId] });
      qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useResetLayer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      ticketId,
      layer,
      workingDir,
    }: {
      ticketId: string;
      layer: LayerName;
      workingDir: string;
    }) => api.resetLayer(ticketId, layer, workingDir),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['run', vars.ticketId] });
      qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
}

export function useDenyGate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      ticketId,
      layer,
      workingDir,
      reason,
    }: {
      ticketId: string;
      layer: LayerName;
      workingDir: string;
      reason?: string;
    }) => api.denyGate(ticketId, layer, workingDir, reason),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['run', vars.ticketId] });
    },
  });
}

// ---- SSE Hook ----

function deriveRunStatus(state: RunState, isActive: boolean): RunStatus {
  const statuses = LAYER_NAMES.map((n) => state.layers[n].status);
  if (statuses.some((s) => s === 'running')) return 'running';
  if (statuses.some((s) => s === 'denied')) return 'paused';
  if (statuses.some((s) => s === 'failed')) return 'failed';
  if (statuses.every((s) => s === 'completed' || s === 'skipped')) return 'completed';
  // Layers partially complete but nothing actively running
  if (isActive) return 'running';
  return 'stalled';
}

function transformSSEToRunDetail(raw: RunState): RunDetail {
  return {
    ticketId: raw.ticketId,
    workingDir: raw.workingDir,
    currentLayer: raw.currentLayer,
    // SSE events only fire when state changes, so the process is likely active
    status: deriveRunStatus(raw, true),
    isActive: true,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    layers: Object.fromEntries(
      LAYER_NAMES.map((name) => {
        const ls = raw.layers[name];
        return [
          name,
          {
            name,
            status: ls.status,
            sessionIds: ls.sessionIds,
            proofAudit: ls.result?.artifacts?.proofAudit as LayerDetail['proofAudit'],
            costUsd: ls.result?.artifacts?.costUsd as number | undefined,
            durationMs: ls.result?.artifacts?.durationMs as number | undefined,
            inputTokens: ls.result?.artifacts?.inputTokens as number | undefined,
            outputTokens: ls.result?.artifacts?.outputTokens as number | undefined,
            requiresHumanReview: ls.result?.artifacts?.requiresHumanReview as
              | boolean
              | undefined,
            summary: ls.result?.summary,
            error: ls.result?.error,
            startedAt: ls.startedAt,
            completedAt: ls.completedAt,
          },
        ];
      }),
    ) as Record<LayerName, LayerDetail>,
  };
}

export function useRunSSE(ticketId: string, workingDir: string) {
  const qc = useQueryClient();

  useEffect(() => {
    if (!ticketId || !workingDir) return;

    const url = api.sseUrl(ticketId, workingDir);
    const eventSource = new EventSource(url);

    eventSource.addEventListener('state', (event) => {
      try {
        const state: RunState = JSON.parse(event.data);
        const runDetail = transformSSEToRunDetail(state);
        qc.setQueryData(['run', ticketId], runDetail);
        qc.invalidateQueries({ queryKey: ['runs'] });
      } catch {
        // Ignore parse errors from partial writes
      }
    });

    return () => eventSource.close();
  }, [ticketId, workingDir, qc]);
}
