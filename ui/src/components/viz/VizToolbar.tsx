import { memo } from 'react';

export type ViewMode = 'stepper' | 'swimlane';

interface Props {
  viewMode: ViewMode;
  onViewChange: (mode: ViewMode) => void;
}

const tabs: { mode: ViewMode; label: string }[] = [
  { mode: 'stepper', label: 'Stepper' },
  { mode: 'swimlane', label: 'Flow Diagram' },
];

export const VizToolbar = memo(function VizToolbar({ viewMode, onViewChange }: Props) {
  return (
    <div className="flex items-center gap-1 rounded-lg bg-surface-overlay p-1 border border-border-subtle">
      {tabs.map((tab) => (
        <button
          key={tab.mode}
          onClick={() => onViewChange(tab.mode)}
          className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
            viewMode === tab.mode
              ? 'bg-accent-muted text-accent'
              : 'text-text-secondary hover:text-text-primary hover:bg-surface-raised'
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
});
