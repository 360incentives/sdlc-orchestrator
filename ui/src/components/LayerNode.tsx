import type { LayerStatus, LayerName } from '../types';
import { LAYER_LABELS } from '../types';
import { formatDuration } from './utils';

const STATUS_ICON: Record<LayerStatus, string> = {
  pending: '',
  running: '',
  completed: '\u2713',
  failed: '\u2717',
  skipped: '\u2014',
  denied: '\u29B8',
};

const NODE_STYLES: Record<LayerStatus, string> = {
  pending: 'border-gray-600 bg-surface-overlay text-gray-500',
  running: 'border-blue-400 bg-blue-500 text-white animate-pulse-ring',
  completed: 'border-green-400 bg-green-500 text-white',
  failed: 'border-red-400 bg-red-500 text-white',
  skipped: 'border-gray-600 bg-surface-overlay text-gray-500',
  denied: 'border-orange-400 bg-orange-500 text-white',
};

interface LayerNodeProps {
  name: LayerName;
  status: LayerStatus;
  durationMs?: number;
  isSelected: boolean;
  onClick: () => void;
}

export function LayerNode({ name, status, durationMs, isSelected, onClick }: LayerNodeProps) {
  return (
    <button
      onClick={onClick}
      className={`group flex flex-col items-center gap-1.5 ${isSelected ? '' : 'opacity-70 hover:opacity-100'}`}
    >
      <div
        className={`flex h-9 w-9 items-center justify-center rounded-full border-2 text-sm font-bold transition-all ${NODE_STYLES[status]} ${isSelected ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface-raised' : ''}`}
      >
        {status === 'running' ? (
          <span className="h-2 w-2 animate-spin-slow rounded-full border-2 border-white border-t-transparent" />
        ) : (
          STATUS_ICON[status]
        )}
      </div>
      <span
        className={`text-[11px] font-medium leading-tight ${
          isSelected ? 'text-accent' : status === 'skipped' ? 'text-text-muted line-through' : 'text-text-secondary'
        }`}
      >
        {LAYER_LABELS[name]}
      </span>
      {durationMs != null && status !== 'pending' && (
        <span className="text-[10px] text-text-muted">{formatDuration(durationMs)}</span>
      )}
    </button>
  );
}
