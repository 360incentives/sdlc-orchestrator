import type { LayerName, LayerDetail } from '../types';
import { LAYER_NAMES } from '../types';
import { LayerNode } from './LayerNode';

interface PipelineStepperProps {
  layers: Record<LayerName, LayerDetail>;
  selectedLayer: LayerName;
  onSelectLayer: (layer: LayerName) => void;
}

function connectorColor(
  leftStatus: string,
  rightStatus: string,
): string {
  if (leftStatus === 'completed' && (rightStatus === 'completed' || rightStatus === 'running')) {
    return 'bg-green-500';
  }
  if (leftStatus === 'completed' && rightStatus === 'failed') {
    return 'bg-red-400';
  }
  if (leftStatus === 'completed' && rightStatus === 'denied') {
    return 'bg-orange-400';
  }
  if (leftStatus === 'completed' || leftStatus === 'skipped') {
    return 'bg-gray-600';
  }
  return 'bg-gray-700';
}

export function PipelineStepper({ layers, selectedLayer, onSelectLayer }: PipelineStepperProps) {
  return (
    <div className="rounded-xl border border-border-subtle bg-surface-raised p-6">
      <div className="flex items-start justify-between overflow-x-auto">
        {LAYER_NAMES.map((name, i) => {
          const layer = layers[name];
          return (
            <div key={name} className="flex items-start">
              <LayerNode
                name={name}
                status={layer.status}
                durationMs={layer.durationMs}
                isSelected={selectedLayer === name}
                onClick={() => onSelectLayer(name)}
              />
              {i < LAYER_NAMES.length - 1 && (
                <div className="mt-4 flex items-center px-1">
                  <div
                    className={`h-0.5 w-4 sm:w-6 md:w-8 ${connectorColor(
                      layers[LAYER_NAMES[i]].status,
                      layers[LAYER_NAMES[i + 1]].status,
                    )}`}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
