import { select, type Selection } from 'd3-selection';
import { zoom, zoomIdentity, type D3ZoomEvent } from 'd3-zoom';
import { line, curveBasis } from 'd3-shape';
import 'd3-transition'; // side-effect import for .transition()
import type { PipelineGraph, GraphNode, GraphLink } from '../../data/pipelineGraph';
import {
  LANE_HEADER_WIDTH,
  LANE_HEIGHT,
  LANE_GAP,
  NODE_RADIUS,
  DIAMOND_SIZE,
  SVG_PADDING,
  ZOOM_EXTENT,
  TRANSITION_DURATION,
} from '../../d3/constants';
import {
  D3_STATUS_COLORS,
  D3_STATUS_STROKE,
  SWIMLANE_COLORS,
  EDGE_COLORS,
  ACCENT_COLOR,
  TEXT_PRIMARY,
  TEXT_SECONDARY,
  TEXT_MUTED,
} from '../../d3/theme';

export interface SwimlaneOptions {
  onNodeClick?: (nodeId: string) => void;
  onNodeHover?: (nodeId: string | null, event?: MouseEvent) => void;
  selectedNodeId?: string | null;
}

// Icon paths (simplified SVG path data)
const ICON_CHECK = 'M-6,0 L-2,4 L6,-4';
const ICON_X = 'M-4,-4 L4,4 M4,-4 L-4,4';
const ICON_DENIED = 'M0,-6 A6,6 0 1,0 0,6 A6,6 0 1,0 0,-6 M-5,0 L5,0';

export function renderSwimlane(
  svg: Selection<SVGSVGElement, unknown, null, undefined>,
  graph: PipelineGraph,
  _dimensions: { width: number; height: number },
  options: SwimlaneOptions = {},
) {
  const { onNodeClick, onNodeHover, selectedNodeId } = options;

  // ---- Defs (reusable) ----
  let defs = svg.select<SVGDefsElement>('defs');
  if (defs.empty()) {
    defs = svg.append('defs');

    // Arrow marker for edges
    defs
      .append('marker')
      .attr('id', 'arrow')
      .attr('viewBox', '0 0 10 6')
      .attr('refX', 10)
      .attr('refY', 3)
      .attr('markerWidth', 8)
      .attr('markerHeight', 6)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,0 L10,3 L0,6 Z')
      .attr('fill', EDGE_COLORS.inactive);

    // Glow filter for running nodes
    const glow = defs.append('filter').attr('id', 'glow').attr('x', '-50%').attr('y', '-50%').attr('width', '200%').attr('height', '200%');
    glow.append('feGaussianBlur').attr('stdDeviation', '3').attr('result', 'coloredBlur');
    const merge = glow.append('feMerge');
    merge.append('feMergeNode').attr('in', 'coloredBlur');
    merge.append('feMergeNode').attr('in', 'SourceGraphic');
  }

  // ---- Zoom container ----
  let container = svg.select<SVGGElement>('g.zoom-container');
  if (container.empty()) {
    container = svg.append('g').attr('class', 'zoom-container');

    const zoomBehavior = zoom<SVGSVGElement, unknown>()
      .scaleExtent(ZOOM_EXTENT)
      .on('zoom', (event: D3ZoomEvent<SVGSVGElement, unknown>) => {
        container.attr('transform', event.transform.toString());
      });

    svg.call(zoomBehavior);

    // Set initial zoom to fit content
    const svgRect = svg.node()!.getBoundingClientRect();
    if (svgRect.width > 0 && graph.width > 0) {
      const scaleX = svgRect.width / graph.width;
      const scaleY = svgRect.height / graph.height;
      const scale = Math.min(scaleX, scaleY, 1) * 0.95;
      const tx = (svgRect.width - graph.width * scale) / 2;
      const ty = 10;
      svg.call(zoomBehavior.transform, zoomIdentity.translate(tx, ty).scale(scale));
    }
  }

  // ---- Lane backgrounds ----
  const lanesGroup = container.selectAll<SVGGElement, unknown>('g.lanes').data([null]);
  const lanesEnter = lanesGroup.enter().append('g').attr('class', 'lanes');
  const lanes = lanesEnter.merge(lanesGroup);

  const laneData = graph.layers.map((layer, i) => ({
    name: layer.name,
    label: layer.label,
    y: SVG_PADDING.top + i * (LANE_HEIGHT + LANE_GAP),
    colors: SWIMLANE_COLORS[layer.name] ?? { bg: 'rgba(30,58,95,0.2)', border: '#1e3a5f' },
  }));

  const laneRects = lanes.selectAll<SVGRectElement, typeof laneData[number]>('rect.lane-bg').data(laneData, (d) => d.name);
  laneRects
    .enter()
    .append('rect')
    .attr('class', 'lane-bg')
    .attr('rx', 6)
    .attr('ry', 6)
    .attr('x', SVG_PADDING.left)
    .attr('height', LANE_HEIGHT)
    .attr('width', graph.width - SVG_PADDING.left - SVG_PADDING.right)
    .attr('y', (d) => d.y)
    .attr('fill', (d) => d.colors.bg)
    .attr('stroke', (d) => d.colors.border)
    .attr('stroke-width', 1)
    .attr('opacity', 0)
    .transition()
    .duration(TRANSITION_DURATION)
    .attr('opacity', 1);

  laneRects.transition().duration(TRANSITION_DURATION).attr('y', (d) => d.y);

  laneRects.exit().remove();

  // Lane labels
  const laneLabels = lanes.selectAll<SVGTextElement, typeof laneData[number]>('text.lane-label').data(laneData, (d) => d.name);
  laneLabels
    .enter()
    .append('text')
    .attr('class', 'lane-label')
    .attr('x', SVG_PADDING.left + 12)
    .attr('text-anchor', 'start')
    .attr('dominant-baseline', 'middle')
    .attr('fill', TEXT_PRIMARY)
    .attr('font-size', '11px')
    .attr('font-weight', '600')
    .attr('letter-spacing', '0.02em')
    .merge(laneLabels)
    .attr('y', (d) => d.y + LANE_HEIGHT / 2)
    .text((d) => d.label);

  laneLabels.exit().remove();

  // ---- Edges ----
  const edgesGroup = container.selectAll<SVGGElement, unknown>('g.edges').data([null]);
  const edgesEnter = edgesGroup.enter().append('g').attr('class', 'edges');
  const edgesG = edgesEnter.merge(edgesGroup);

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

  const lineGen = line<[number, number]>()
    .x((d) => d[0])
    .y((d) => d[1])
    .curve(curveBasis);

  const edgePaths = edgesG.selectAll<SVGPathElement, GraphLink>('path.edge').data(graph.links, (d) => `${d.source}-${d.target}-${d.type}`);

  edgePaths
    .enter()
    .append('path')
    .attr('class', (d) => {
      const classes = ['edge'];
      if (d.active) classes.push('edge-active');
      if (d.type === 'fail') classes.push('edge-fail');
      return classes.join(' ');
    })
    .attr('fill', 'none')
    .attr('stroke-width', 1.5)
    .attr('marker-end', 'url(#arrow)')
    .merge(edgePaths)
    .attr('stroke', (d) => {
      if (d.type === 'fail') return EDGE_COLORS.fail;
      if (d.type === 'cross-layer') return d.active ? EDGE_COLORS.active : EDGE_COLORS.crossLayer;
      return d.active ? EDGE_COLORS.active : EDGE_COLORS.inactive;
    })
    .attr('stroke-dasharray', (d) => (d.type === 'fail' ? '5,3' : d.type === 'cross-layer' ? '8,4' : 'none'))
    .attr('opacity', (d) => (d.type === 'fail' ? 0.6 : d.active ? 0.8 : 0.4))
    .attr('d', (d) => {
      const src = nodeMap.get(d.source);
      const tgt = nodeMap.get(d.target);
      if (!src || !tgt) return '';

      // Same lane: straight line with slight curve
      if (src.layerName === tgt.layerName && d.type !== 'fail') {
        return lineGen([
          [src.x + NODE_RADIUS + 2, src.y],
          [(src.x + tgt.x) / 2, src.y],
          [tgt.x - NODE_RADIUS - 2, tgt.y],
        ]);
      }

      // Cross-layer: route down
      if (d.type === 'cross-layer') {
        const midX = src.x + 30;
        return lineGen([
          [src.x + NODE_RADIUS + 2, src.y],
          [midX, src.y],
          [midX, (src.y + tgt.y) / 2],
          [tgt.x - NODE_RADIUS - 10, (src.y + tgt.y) / 2],
          [tgt.x - NODE_RADIUS - 2, tgt.y],
        ]);
      }

      // Fail: loop back (arc above/below)
      if (d.type === 'fail') {
        const midY = src.y - LANE_HEIGHT * 0.3;
        return lineGen([
          [src.x, src.y - NODE_RADIUS - 2],
          [src.x, midY],
          [(src.x + tgt.x) / 2, midY],
          [tgt.x, midY],
          [tgt.x, tgt.y - NODE_RADIUS - 2],
        ]);
      }

      return lineGen([
        [src.x + NODE_RADIUS + 2, src.y],
        [tgt.x - NODE_RADIUS - 2, tgt.y],
      ]);
    });

  edgePaths.exit().remove();

  // ---- Nodes ----
  const nodesGroup = container.selectAll<SVGGElement, unknown>('g.nodes').data([null]);
  const nodesEnter = nodesGroup.enter().append('g').attr('class', 'nodes');
  const nodesG = nodesEnter.merge(nodesGroup);

  const nodeGroups = nodesG.selectAll<SVGGElement, GraphNode>('g.node').data(graph.nodes, (d) => d.id);

  // Enter
  const nodeEnter = nodeGroups
    .enter()
    .append('g')
    .attr('class', 'node')
    .attr('cursor', 'pointer')
    .attr('transform', (d) => `translate(${d.x},${d.y})`)
    .on('click', (_event, d) => onNodeClick?.(d.id))
    .on('mouseenter', function (event, d) {
      onNodeHover?.(d.id, event as MouseEvent);
      select(this).select('.node-shape').attr('stroke-width', 3);
    })
    .on('mouseleave', function (_event) {
      onNodeHover?.(null);
      const d = select<SVGGElement, GraphNode>(this).datum();
      const isSelected = d.id === selectedNodeId;
      select(this)
        .select('.node-shape')
        .attr('stroke-width', isSelected ? 3 : 2);
    });

  // Diamond shape for decisions/gates
  nodeEnter
    .filter((d) => d.isDecision)
    .append('rect')
    .attr('class', 'node-shape')
    .attr('width', DIAMOND_SIZE * 2)
    .attr('height', DIAMOND_SIZE * 2)
    .attr('x', -DIAMOND_SIZE)
    .attr('y', -DIAMOND_SIZE)
    .attr('rx', 3)
    .attr('transform', 'rotate(45)');

  // Circle shape for regular steps
  nodeEnter
    .filter((d) => !d.isDecision)
    .append('circle')
    .attr('class', 'node-shape')
    .attr('r', NODE_RADIUS);

  // Status icon group
  nodeEnter.append('g').attr('class', 'node-icon');

  // Label below node
  nodeEnter
    .append('text')
    .attr('class', 'node-label')
    .attr('y', (d) => (d.isDecision ? DIAMOND_SIZE + 14 : NODE_RADIUS + 14))
    .attr('text-anchor', 'middle')
    .attr('fill', TEXT_SECONDARY)
    .attr('font-size', '9px')
    .text((d) => {
      const maxLen = 12;
      return d.label.length > maxLen ? d.label.slice(0, maxLen - 1) + '\u2026' : d.label;
    });

  // Merge (enter + update)
  const allNodes = nodeEnter.merge(nodeGroups);

  allNodes.transition().duration(TRANSITION_DURATION).attr('transform', (d) => `translate(${d.x},${d.y})`);

  // Update shape colors
  allNodes
    .select('.node-shape')
    .transition()
    .duration(TRANSITION_DURATION)
    .attr('fill', (d) => D3_STATUS_COLORS[d.status])
    .attr('stroke', (d) => (d.id === selectedNodeId ? ACCENT_COLOR : D3_STATUS_STROKE[d.status]))
    .attr('stroke-width', (d) => (d.id === selectedNodeId ? 3 : 2));

  // Running glow
  allNodes.select('.node-shape').attr('filter', (d) => (d.status === 'running' ? 'url(#glow)' : null));

  // Running CSS animation class
  allNodes.classed('node-running', (d) => d.status === 'running');

  // Update icons
  allNodes.each(function (d) {
    const iconG = select(this).select<SVGGElement>('.node-icon');
    iconG.selectAll('*').remove();

    if (d.status === 'completed') {
      iconG
        .append('path')
        .attr('d', ICON_CHECK)
        .attr('fill', 'none')
        .attr('stroke', '#fff')
        .attr('stroke-width', 2.5)
        .attr('stroke-linecap', 'round')
        .attr('stroke-linejoin', 'round');
    } else if (d.status === 'failed') {
      iconG
        .append('path')
        .attr('d', ICON_X)
        .attr('fill', 'none')
        .attr('stroke', '#fff')
        .attr('stroke-width', 2.5)
        .attr('stroke-linecap', 'round');
    } else if (d.status === 'denied') {
      iconG
        .append('path')
        .attr('d', ICON_DENIED)
        .attr('fill', 'none')
        .attr('stroke', '#fff')
        .attr('stroke-width', 2);
    } else if (d.status === 'running') {
      // Spinning arc indicator
      iconG
        .append('circle')
        .attr('r', 7)
        .attr('fill', 'none')
        .attr('stroke', '#fff')
        .attr('stroke-width', 2)
        .attr('stroke-dasharray', '12,8')
        .attr('class', 'animate-spin-slow');
    } else if (d.status === 'skipped') {
      iconG
        .append('text')
        .attr('text-anchor', 'middle')
        .attr('dominant-baseline', 'central')
        .attr('fill', '#fff')
        .attr('font-size', '14px')
        .text('\u2014'); // em dash
    }
    // pending: no icon
  });

  nodeGroups.exit().remove();
}
