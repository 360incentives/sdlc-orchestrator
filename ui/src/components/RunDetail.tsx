import { useState, useEffect, useRef } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { useRunDetail, useRunSSE, useCancelRun, useResumeRun } from '../api/hooks';
import type { LayerName, RunDetail as RunDetailType } from '../types';
import { LAYER_NAMES, LAYER_LABELS } from '../types';
import { StatusBadge } from './StatusBadge';
import { PipelineStepper } from './PipelineStepper';
import { LayerDetailPanel } from './LayerDetailPanel';
import { formatRelativeTime, formatDuration, formatCost } from './utils';
import { VizToolbar, type ViewMode } from './viz/VizToolbar';
import { SwimlaneFlowDiagram } from './viz/SwimlaneFlowDiagram';

const LAYER_STATUS_ICONS: Record<string, string> = {
  completed: '✓',
  failed: '✗',
  denied: '⊘',
  running: '◉',
  pending: '○',
  skipped: '—',
};

function ResumeButton({
  run,
  resumeRun,
}: {
  run: RunDetailType;
  resumeRun: ReturnType<typeof useResumeRun>;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close on click outside
  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  // Find the default resume layer (first non-completed, non-skipped)
  const defaultLayer = LAYER_NAMES.find(
    (n) => run.layers[n].status !== 'completed' && run.layers[n].status !== 'skipped',
  );

  function handleSelect(layer: LayerName) {
    setOpen(false);
    resumeRun.mutate({
      ticketId: run.ticketId,
      workingDir: run.workingDir,
      fromLayer: layer,
    });
  }

  return (
    <div className="relative" ref={menuRef}>
      <button
        onClick={() => setOpen(!open)}
        disabled={resumeRun.isPending}
        className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
      >
        {resumeRun.isPending ? 'Resuming...' : 'Resume ▾'}
      </button>

      {open && (
        <div className="absolute right-0 z-50 mt-1 w-64 overflow-hidden rounded-lg border border-border-subtle bg-surface-raised shadow-xl">
          <div className="border-b border-border-subtle px-3 py-2">
            <p className="text-xs font-medium text-text-muted">Resume from layer</p>
          </div>
          <div className="max-h-80 overflow-y-auto py-1">
            {LAYER_NAMES.map((name) => {
              const status = run.layers[name].status;
              const icon = LAYER_STATUS_ICONS[status] || '○';
              const isDefault = name === defaultLayer;
              const statusColor =
                status === 'completed'
                  ? 'text-green-400'
                  : status === 'failed'
                    ? 'text-red-400'
                    : status === 'denied'
                      ? 'text-orange-400'
                      : status === 'running'
                        ? 'text-blue-400'
                        : 'text-text-muted';

              return (
                <button
                  key={name}
                  onClick={() => handleSelect(name)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-surface-overlay"
                >
                  <span className={`w-4 text-center ${statusColor}`}>{icon}</span>
                  <span className="text-text-primary">{LAYER_LABELS[name]}</span>
                  <span className="ml-auto text-xs text-text-muted">{status}</span>
                  {isDefault && (
                    <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      default
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function RunDetail() {
  const { ticketId } = useParams<{ ticketId: string }>();
  const [searchParams] = useSearchParams();
  const workingDir = searchParams.get('wd') || '';

  const { data: run, isLoading, error } = useRunDetail(ticketId!, workingDir);
  const cancelRun = useCancelRun();
  const resumeRun = useResumeRun();

  // SSE for real-time updates
  useRunSSE(ticketId!, workingDir);

  const [selectedLayer, setSelectedLayer] = useState<LayerName>('initiation');
  const [viewMode, setViewMode] = useState<ViewMode>('stepper');

  // Auto-select the current/most-interesting layer
  useEffect(() => {
    if (!run) return;

    // Find the running layer, or the first failed/denied layer, or the current layer
    const runningLayer = LAYER_NAMES.find((n) => run.layers[n].status === 'running');
    const failedLayer = LAYER_NAMES.find(
      (n) => run.layers[n].status === 'failed' || run.layers[n].status === 'denied',
    );
    const lastCompleted = [...LAYER_NAMES]
      .reverse()
      .find((n) => run.layers[n].status === 'completed');

    setSelectedLayer(runningLayer ?? failedLayer ?? lastCompleted ?? run.currentLayer);
  }, [run?.currentLayer, run?.status]);

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="h-10 w-48 animate-pulse rounded-lg bg-surface-overlay" />
        <div className="h-24 animate-pulse rounded-xl border border-border-subtle bg-surface-raised" />
        <div className="h-64 animate-pulse rounded-xl border border-border-subtle bg-surface-raised" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-4">
        <Link to="/" className="text-sm text-accent hover:text-accent-hover">
          ← Back to Dashboard
        </Link>
        <div className="rounded-lg border border-red-800 bg-red-950 p-4 text-sm text-red-300">
          Failed to load run: {error.message}
        </div>
      </div>
    );
  }

  if (!run) return null;

  // Calculate totals
  const totalCost = LAYER_NAMES.reduce(
    (sum, n) => sum + (run.layers[n].costUsd ?? 0),
    0,
  );
  const totalDuration = LAYER_NAMES.reduce(
    (sum, n) => sum + (run.layers[n].durationMs ?? 0),
    0,
  );
  const completedLayers = LAYER_NAMES.filter(
    (n) => run.layers[n].status === 'completed',
  ).length;

  // Determine if we can show a resume button — covers paused, failed, and stalled (orphaned) runs
  const canResume =
    !run.isActive &&
    run.status !== 'completed';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <Link to="/" className="text-sm text-accent hover:text-accent-hover">
            ← Back to Dashboard
          </Link>
          <div className="mt-2 flex items-center gap-3">
            <h1 className="text-2xl font-bold text-text-primary">{run.ticketId}</h1>
            <StatusBadge status={run.status} />
          </div>
          <p className="mt-1 text-sm text-text-muted" title={run.workingDir}>
            {run.workingDir}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {canResume && <ResumeButton run={run} resumeRun={resumeRun} />}
          {run.isActive && (
            <button
              onClick={() => cancelRun.mutate(run.ticketId)}
              disabled={cancelRun.isPending}
              className="rounded-lg border border-red-700 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-950 disabled:opacity-50"
            >
              {cancelRun.isPending ? 'Cancelling...' : 'Cancel Run'}
            </button>
          )}
        </div>
      </div>

      {/* Summary stats */}
      <div className="flex flex-wrap gap-3">
        <div className="rounded-lg border border-border-subtle bg-surface-raised px-4 py-2.5">
          <p className="text-[10px] uppercase tracking-wide text-text-muted">Progress</p>
          <p className="text-sm font-semibold text-text-primary">
            {completedLayers}/{LAYER_NAMES.length} layers
          </p>
        </div>
        {totalDuration > 0 && (
          <div className="rounded-lg border border-border-subtle bg-surface-raised px-4 py-2.5">
            <p className="text-[10px] uppercase tracking-wide text-text-muted">Total Time</p>
            <p className="text-sm font-semibold text-text-primary">{formatDuration(totalDuration)}</p>
          </div>
        )}
        {totalCost > 0 && (
          <div className="rounded-lg border border-border-subtle bg-surface-raised px-4 py-2.5">
            <p className="text-[10px] uppercase tracking-wide text-text-muted">Total Cost</p>
            <p className="text-sm font-semibold text-text-primary">{formatCost(totalCost)}</p>
          </div>
        )}
        <div className="rounded-lg border border-border-subtle bg-surface-raised px-4 py-2.5">
          <p className="text-[10px] uppercase tracking-wide text-text-muted">Updated</p>
          <p className="text-sm font-semibold text-text-primary">{formatRelativeTime(run.updatedAt)}</p>
        </div>
      </div>

      {/* Pipeline visualization */}
      <div className="flex items-center justify-between">
        <VizToolbar viewMode={viewMode} onViewChange={setViewMode} />
      </div>

      {viewMode === 'stepper' ? (
        <PipelineStepper
          layers={run.layers}
          selectedLayer={selectedLayer}
          onSelectLayer={setSelectedLayer}
        />
      ) : (
        <SwimlaneFlowDiagram
          run={run}
          onSelectLayer={setSelectedLayer}
          selectedLayer={selectedLayer}
        />
      )}

      {/* Layer detail */}
      <LayerDetailPanel
        ticketId={run.ticketId}
        workingDir={run.workingDir}
        layer={selectedLayer}
        layerSummary={run.layers[selectedLayer]}
        layers={run.layers}
      />

      {/* Mutation errors */}
      {cancelRun.error && (
        <div className="rounded-lg border border-red-800 bg-red-950 p-3 text-sm text-red-300">
          Cancel failed: {cancelRun.error.message}
        </div>
      )}
      {resumeRun.error && (
        <div className="rounded-lg border border-red-800 bg-red-950 p-3 text-sm text-red-300">
          Resume failed: {resumeRun.error.message}
        </div>
      )}
    </div>
  );
}
