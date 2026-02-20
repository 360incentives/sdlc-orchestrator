import { Link } from 'react-router-dom';
import type { RunSummary } from '../types';
import { LAYER_NAMES, LAYER_LABELS } from '../types';
import { StatusBadge } from './StatusBadge';
import { formatRelativeTime } from './utils';
import { ProgressDonut } from './viz/ProgressDonut';

export function RunCard({ run }: { run: RunSummary }) {
  const completedCount = LAYER_NAMES.filter(
    (n) => run.layerStatuses[n] === 'completed',
  ).length;
  const totalCount = LAYER_NAMES.length;

  return (
    <Link
      to={`/runs/${encodeURIComponent(run.ticketId)}?wd=${encodeURIComponent(run.workingDir)}`}
      className="block rounded-xl border border-border-subtle bg-surface-raised p-5 transition-all hover:border-border-default hover:bg-surface-overlay"
    >
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-base font-semibold text-text-primary">{run.ticketId}</h3>
          <p className="mt-1 text-sm text-text-muted truncate max-w-md" title={run.workingDir}>
            {run.workingDir.split('/').pop()}
          </p>
        </div>
        <StatusBadge status={run.status} />
      </div>

      {/* Progress donut + status */}
      <div className="mt-4 flex items-center gap-3">
        <ProgressDonut layerStatuses={run.layerStatuses} size={48} />
        <div className="flex-1 text-xs text-text-muted">
          <span>
            {run.status === 'running'
              ? `Running: ${LAYER_LABELS[run.currentLayer]}`
              : `${completedCount}/${totalCount} layers`}
          </span>
        </div>
        <span className="text-xs text-text-muted">{formatRelativeTime(run.updatedAt)}</span>
      </div>
    </Link>
  );
}
