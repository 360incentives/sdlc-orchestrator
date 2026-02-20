import { useState } from 'react';
import { useApproveGate, useDenyGate } from '../api/hooks';
import type { LayerName } from '../types';

interface GateActionsProps {
  ticketId: string;
  layer: LayerName;
  workingDir: string;
}

export function GateActions({ ticketId, layer, workingDir }: GateActionsProps) {
  const [showDenyInput, setShowDenyInput] = useState(false);
  const [denyReason, setDenyReason] = useState('');
  const approve = useApproveGate();
  const deny = useDenyGate();

  const isPending = approve.isPending || deny.isPending;

  return (
    <div className="rounded-lg border border-orange-800 bg-orange-950 p-4">
      <p className="mb-3 text-sm font-medium text-orange-300">
        This layer requires human review before proceeding.
      </p>

      {approve.error && (
        <p className="mb-2 text-sm text-red-400">
          Approve failed: {approve.error.message}
        </p>
      )}
      {deny.error && (
        <p className="mb-2 text-sm text-red-400">
          Deny failed: {deny.error.message}
        </p>
      )}

      <div className="flex items-center gap-3">
        <button
          onClick={() => approve.mutate({ ticketId, layer, workingDir })}
          disabled={isPending}
          className="rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-500 disabled:opacity-50"
        >
          {approve.isPending ? 'Approving...' : 'Approve & Continue'}
        </button>

        {!showDenyInput ? (
          <button
            onClick={() => setShowDenyInput(true)}
            disabled={isPending}
            className="rounded-lg border border-red-700 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-950 disabled:opacity-50"
          >
            Deny
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <input
              type="text"
              placeholder="Reason (optional)"
              value={denyReason}
              onChange={(e) => setDenyReason(e.target.value)}
              className="rounded-lg border border-border-subtle bg-surface-overlay px-3 py-2 text-sm text-text-primary placeholder-text-muted focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <button
              onClick={() =>
                deny.mutate({
                  ticketId,
                  layer,
                  workingDir,
                  reason: denyReason || undefined,
                })
              }
              disabled={isPending}
              className="rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-500 disabled:opacity-50"
            >
              {deny.isPending ? 'Denying...' : 'Confirm Deny'}
            </button>
            <button
              onClick={() => {
                setShowDenyInput(false);
                setDenyReason('');
              }}
              className="text-sm text-text-muted hover:text-text-secondary"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
