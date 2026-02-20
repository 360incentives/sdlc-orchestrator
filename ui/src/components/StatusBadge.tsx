import type { LayerStatus, RunStatus } from '../types';

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-gray-800 text-gray-400 border border-gray-700',
  running: 'bg-blue-950 text-blue-300 border border-blue-800',
  completed: 'bg-green-950 text-green-300 border border-green-800',
  failed: 'bg-red-950 text-red-300 border border-red-800',
  skipped: 'bg-gray-800 text-gray-500 border border-gray-700',
  denied: 'bg-orange-950 text-orange-300 border border-orange-800',
  paused: 'bg-orange-950 text-orange-300 border border-orange-800',
  stalled: 'bg-amber-950 text-amber-300 border border-amber-800',
};

export function StatusBadge({ status }: { status: LayerStatus | RunStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLES[status] ?? 'bg-gray-800 text-gray-400'}`}
    >
      {status === 'running' && (
        <span className="mr-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-blue-400" />
      )}
      {status}
    </span>
  );
}
