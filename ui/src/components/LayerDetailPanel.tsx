import { useState } from 'react';
import type { LayerDetail, LayerName, ProofAuditResult } from '../types';
import { LAYER_NAMES, LAYER_LABELS } from '../types';
import { StatusBadge } from './StatusBadge';
import { GateActions } from './GateActions';
import { formatDuration, formatCost, formatTokens, formatRelativeTime } from './utils';
import { useLayerDetail, useResetLayer } from '../api/hooks';

interface LayerDetailPanelProps {
  ticketId: string;
  workingDir: string;
  layer: LayerName;
  layerSummary: LayerDetail;
  layers: Record<LayerName, LayerDetail>;
}

function ProofAuditSection({ audit }: { audit: ProofAuditResult }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className={`text-sm font-medium ${audit.passed ? 'text-green-400' : 'text-red-400'}`}>
          {audit.passed ? '\u2713 Audit Passed' : '\u2717 Audit Failed'}
        </span>
      </div>
      {audit.proof.length > 0 && (
        <div className="space-y-1">
          {audit.proof.map((check, i) => (
            <div key={i} className="flex items-start gap-2 text-sm">
              <span className={check.passed ? 'text-green-400' : 'text-red-400'}>
                {check.passed ? '\u2713' : '\u2717'}
              </span>
              <div>
                <span className="font-medium text-text-primary">{check.check}</span>
                {check.evidence && (
                  <p className="text-xs text-text-muted mt-0.5">{check.evidence}</p>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {audit.issues.length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-medium text-red-400 mb-1">Issues:</p>
          {audit.issues.map((issue, i) => (
            <p key={i} className="text-xs text-red-300 ml-2">- {issue}</p>
          ))}
        </div>
      )}
      {audit.warnings.length > 0 && (
        <div className="mt-2">
          <p className="text-xs font-medium text-orange-400 mb-1">Warnings:</p>
          {audit.warnings.map((w, i) => (
            <p key={i} className="text-xs text-orange-300 ml-2">- {w}</p>
          ))}
        </div>
      )}
    </div>
  );
}

function ArtifactsSection({ artifacts }: { artifacts: Record<string, unknown> }) {
  const [expanded, setExpanded] = useState(false);

  // Filter out already-displayed keys
  const displayKeys = Object.keys(artifacts).filter(
    (k) =>
      !['proofAudit', 'costUsd', 'durationMs', 'inputTokens', 'outputTokens', 'requiresHumanReview'].includes(k),
  );

  if (displayKeys.length === 0) return null;

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 text-sm font-medium text-text-secondary hover:text-text-primary"
      >
        <span className={`transform transition-transform ${expanded ? 'rotate-90' : ''}`}>
          {'\u25B6'}
        </span>
        Artifacts ({displayKeys.length})
      </button>
      {expanded && (
        <pre className="mt-2 max-h-96 overflow-auto rounded-lg bg-[#0a0e17] border border-border-subtle p-4 text-xs text-green-300">
          {JSON.stringify(
            Object.fromEntries(displayKeys.map((k) => [k, artifacts[k]])),
            null,
            2,
          )}
        </pre>
      )}
    </div>
  );
}

export function LayerDetailPanel({
  ticketId,
  workingDir,
  layer,
  layerSummary,
  layers,
}: LayerDetailPanelProps) {
  const { data: fullDetail } = useLayerDetail(ticketId, layer, workingDir);
  const resetLayer = useResetLayer();

  // Determine if this layer's gate requires action:
  // The gate is paused when the NEXT layer has status 'denied'
  const layerIndex = LAYER_NAMES.indexOf(layer);
  const nextLayer = layerIndex < LAYER_NAMES.length - 1 ? LAYER_NAMES[layerIndex + 1] : null;
  const isGatePaused =
    layerSummary.status === 'completed' && nextLayer && layers[nextLayer].status === 'denied';

  return (
    <div className="rounded-xl border border-border-subtle bg-surface-raised p-6 space-y-5">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold text-text-primary">{LAYER_LABELS[layer]}</h3>
        <div className="flex items-center gap-2">
          <StatusBadge status={layerSummary.status} />
          {(layerSummary.status === 'completed' ||
            layerSummary.status === 'failed' ||
            layerSummary.status === 'denied') && (
            <button
              onClick={() => {
                if (confirm(`Reset ${LAYER_LABELS[layer]} and re-run from this layer?`)) {
                  resetLayer.mutate({ ticketId, layer, workingDir });
                }
              }}
              disabled={resetLayer.isPending}
              title="Reset this layer back to pending and re-run from here"
              className="rounded-md border border-border-subtle px-2.5 py-1 text-xs font-medium text-text-muted hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {resetLayer.isPending ? 'Resetting...' : 'Reset & Re-run'}
            </button>
          )}
        </div>
      </div>
      {resetLayer.error && (
        <div className="rounded-lg border border-red-800 bg-red-950 p-2 text-xs text-red-300">
          Reset failed: {resetLayer.error.message}
        </div>
      )}

      {/* Metrics row */}
      {(layerSummary.costUsd != null ||
        layerSummary.durationMs != null ||
        layerSummary.inputTokens != null) && (
        <div className="flex flex-wrap gap-4">
          {layerSummary.durationMs != null && (
            <div className="rounded-lg bg-surface-overlay px-3 py-2">
              <p className="text-[10px] uppercase tracking-wide text-text-muted">Duration</p>
              <p className="text-sm font-semibold text-text-primary">
                {formatDuration(layerSummary.durationMs)}
              </p>
            </div>
          )}
          {layerSummary.costUsd != null && (
            <div className="rounded-lg bg-surface-overlay px-3 py-2">
              <p className="text-[10px] uppercase tracking-wide text-text-muted">Cost</p>
              <p className="text-sm font-semibold text-text-primary">
                {formatCost(layerSummary.costUsd)}
              </p>
            </div>
          )}
          {layerSummary.inputTokens != null && (
            <div className="rounded-lg bg-surface-overlay px-3 py-2">
              <p className="text-[10px] uppercase tracking-wide text-text-muted">Input Tokens</p>
              <p className="text-sm font-semibold text-text-primary">
                {formatTokens(layerSummary.inputTokens)}
              </p>
            </div>
          )}
          {layerSummary.outputTokens != null && (
            <div className="rounded-lg bg-surface-overlay px-3 py-2">
              <p className="text-[10px] uppercase tracking-wide text-text-muted">Output Tokens</p>
              <p className="text-sm font-semibold text-text-primary">
                {formatTokens(layerSummary.outputTokens)}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Timestamps */}
      {layerSummary.startedAt && (
        <div className="text-xs text-text-muted">
          Started {formatRelativeTime(layerSummary.startedAt)}
          {layerSummary.completedAt && ` · Completed ${formatRelativeTime(layerSummary.completedAt)}`}
        </div>
      )}

      {/* Summary */}
      {layerSummary.summary && (
        <div>
          <h4 className="mb-1 text-xs font-medium uppercase tracking-wide text-text-muted">Summary</h4>
          <p className="text-sm text-text-secondary whitespace-pre-wrap">{layerSummary.summary}</p>
        </div>
      )}

      {/* Error */}
      {layerSummary.error && (
        <div className="rounded-lg border border-red-800 bg-red-950 p-3">
          <h4 className="mb-1 text-xs font-medium text-red-400">Error</h4>
          <p className="text-sm text-red-300 whitespace-pre-wrap">{layerSummary.error}</p>
        </div>
      )}

      {/* Proof Audit */}
      {layerSummary.proofAudit && <ProofAuditSection audit={layerSummary.proofAudit} />}

      {/* Artifacts from full detail */}
      {fullDetail?.result?.artifacts && <ArtifactsSection artifacts={fullDetail.result.artifacts} />}

      {/* Gate Actions */}
      {isGatePaused && (
        <GateActions ticketId={ticketId} layer={layer} workingDir={workingDir} />
      )}

      {/* Running state */}
      {layerSummary.status === 'running' && (
        <div className="flex items-center gap-2 text-sm text-blue-400">
          <span className="h-2 w-2 animate-pulse rounded-full bg-blue-400" />
          Layer is executing...
        </div>
      )}

      {/* Pending state */}
      {layerSummary.status === 'pending' && (
        <p className="text-sm text-text-muted">Waiting for previous layers to complete.</p>
      )}
    </div>
  );
}
