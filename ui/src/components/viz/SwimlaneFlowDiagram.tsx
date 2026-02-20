import { useState, useMemo, useCallback, memo } from 'react';
import type { RunDetail, LayerName } from '../../types';
import { useD3 } from '../../d3/useD3';
import { buildPipelineGraph, type GraphNode } from '../../data/pipelineGraph';
import { STEP_BY_ID } from '../../data/sdlcSteps';
import { renderSwimlane, type SwimlaneOptions } from './SwimlaneSVG';
import { D3_STATUS_COLORS } from '../../d3/theme';

interface Props {
  run: RunDetail;
  onSelectLayer: (layer: LayerName) => void;
  selectedLayer?: LayerName;
}

interface TooltipState {
  nodeId: string;
  x: number;
  y: number;
}

export const SwimlaneFlowDiagram = memo(function SwimlaneFlowDiagram({ run, onSelectLayer, selectedLayer }: Props) {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  const graph = useMemo(() => buildPipelineGraph(run), [run]);

  // Find the selected node ID from the selected layer (first step of that layer)
  const selectedNodeId = useMemo(() => {
    if (!selectedLayer) return null;
    const layer = graph.layers.find((l) => l.name === selectedLayer);
    if (!layer || layer.steps.length === 0) return null;
    return layer.steps[0].id;
  }, [selectedLayer, graph.layers]);

  const handleNodeClick = useCallback(
    (nodeId: string) => {
      const step = STEP_BY_ID.get(nodeId);
      if (step) onSelectLayer(step.layerName);
    },
    [onSelectLayer],
  );

  const handleNodeHover = useCallback(
    (nodeId: string | null, event?: MouseEvent) => {
      if (!nodeId || !event) {
        setTooltip(null);
        return;
      }
      setTooltip({
        nodeId,
        x: event.clientX,
        y: event.clientY,
      });
    },
    [],
  );

  const options = useMemo<SwimlaneOptions>(
    () => ({
      onNodeClick: handleNodeClick,
      onNodeHover: handleNodeHover,
      selectedNodeId,
    }),
    [handleNodeClick, handleNodeHover, selectedNodeId],
  );

  const svgRef = useD3(
    (svg, data) => {
      const rect = svg.node()!.getBoundingClientRect();
      renderSwimlane(svg, data, { width: rect.width, height: rect.height }, options);
    },
    graph,
    [options],
  );

  // Find tooltip node data
  const tooltipNode: GraphNode | undefined = tooltip ? graph.nodes.find((n) => n.id === tooltip.nodeId) : undefined;

  return (
    <div className="relative w-full" style={{ height: '700px' }}>
      <svg
        ref={svgRef}
        className="w-full h-full"
        style={{ background: 'transparent' }}
      />

      {/* Tooltip */}
      {tooltip && tooltipNode && (
        <div
          className="viz-tooltip"
          style={{
            position: 'fixed',
            left: tooltip.x + 12,
            top: tooltip.y - 10,
            zIndex: 50,
          }}
        >
          <div className="font-medium text-sm" style={{ color: '#e3e8ef' }}>
            {tooltipNode.label}
          </div>
          <div className="text-xs mt-1" style={{ color: '#94a3b8' }}>
            {tooltipNode.description}
          </div>
          <div className="flex items-center gap-1.5 mt-1.5">
            <span
              className="inline-block w-2 h-2 rounded-full"
              style={{ backgroundColor: D3_STATUS_COLORS[tooltipNode.status] }}
            />
            <span className="text-xs capitalize" style={{ color: '#94a3b8' }}>
              {tooltipNode.status}
            </span>
          </div>
        </div>
      )}
    </div>
  );
});
