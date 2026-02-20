import type { RunDetail, LayerName, LayerStatus } from '../types';
import { SDLC_LAYERS, SDLC_EDGES, type SDLCStep, type SDLCEdge, type SDLCLayerDef } from './sdlcSteps';
import {
  LANE_HEADER_WIDTH,
  LANE_HEIGHT,
  LANE_GAP,
  LANE_PADDING_X,
  STEP_SPACING,
  SVG_PADDING,
} from '../d3/constants';

export interface GraphNode {
  id: string;
  layerName: LayerName;
  stepName: string;
  label: string;
  description: string;
  status: LayerStatus;
  isGate: boolean;
  isDecision: boolean;
  x: number;
  y: number;
}

export interface GraphLink {
  source: string;
  target: string;
  type: SDLCEdge['type'];
  label?: string;
  active: boolean;
}

export interface PipelineGraph {
  nodes: GraphNode[];
  links: GraphLink[];
  layers: SDLCLayerDef[];
  width: number;
  height: number;
}

function deriveStepStatus(
  stepIndex: number,
  totalSteps: number,
  layerStatus: LayerStatus,
): LayerStatus {
  switch (layerStatus) {
    case 'completed':
      return 'completed';
    case 'running':
      return 'running';
    case 'pending':
      return 'pending';
    case 'skipped':
      return 'skipped';
    case 'failed':
      // Last step failed, prior steps completed
      return stepIndex === totalSteps - 1 ? 'failed' : 'completed';
    case 'denied':
      // Gate step (last) is denied, prior steps completed
      return stepIndex === totalSteps - 1 ? 'denied' : 'completed';
    default:
      return 'pending';
  }
}

export function buildPipelineGraph(run: RunDetail | null): PipelineGraph {
  const nodes: GraphNode[] = [];

  // Compute max steps across all layers for width calculation
  const maxSteps = Math.max(...SDLC_LAYERS.map((l) => l.steps.length));

  for (let laneIdx = 0; laneIdx < SDLC_LAYERS.length; laneIdx++) {
    const layerDef = SDLC_LAYERS[laneIdx];
    const layerStatus: LayerStatus = run?.layers[layerDef.name]?.status ?? 'pending';

    for (let stepIdx = 0; stepIdx < layerDef.steps.length; stepIdx++) {
      const stepDef: SDLCStep = layerDef.steps[stepIdx];
      const status = deriveStepStatus(stepIdx, layerDef.steps.length, layerStatus);

      const x = SVG_PADDING.left + LANE_HEADER_WIDTH + LANE_PADDING_X + stepIdx * STEP_SPACING + STEP_SPACING / 2;
      const y = SVG_PADDING.top + laneIdx * (LANE_HEIGHT + LANE_GAP) + LANE_HEIGHT / 2;

      nodes.push({
        id: stepDef.id,
        layerName: stepDef.layerName,
        stepName: stepDef.stepName,
        label: stepDef.label,
        description: stepDef.description,
        status,
        isGate: stepDef.isGate,
        isDecision: stepDef.isDecision,
        x,
        y,
      });
    }
  }

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const links: GraphLink[] = SDLC_EDGES.map((edge) => {
    const sourceNode = nodeMap.get(edge.source);
    const active = sourceNode?.status === 'completed';

    return {
      source: edge.source,
      target: edge.target,
      type: edge.type,
      label: edge.label,
      active,
    };
  });

  const width = SVG_PADDING.left + LANE_HEADER_WIDTH + LANE_PADDING_X + maxSteps * STEP_SPACING + LANE_PADDING_X + SVG_PADDING.right;
  const height = SVG_PADDING.top + SDLC_LAYERS.length * (LANE_HEIGHT + LANE_GAP) - LANE_GAP + SVG_PADDING.bottom;

  return {
    nodes,
    links,
    layers: SDLC_LAYERS,
    width,
    height,
  };
}
