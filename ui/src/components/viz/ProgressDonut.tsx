import { useMemo, memo } from 'react';
import { arc as d3arc, type Arc, type DefaultArcObject } from 'd3-shape';
import type { LayerStatus } from '../../types';
import { D3_STATUS_COLORS } from '../../d3/theme';

interface Props {
  layerStatuses: Record<string, LayerStatus>;
  size?: number;
}

// Order matters for consistent segment rendering
const STATUS_ORDER: LayerStatus[] = ['completed', 'running', 'failed', 'denied', 'pending', 'skipped'];

export const ProgressDonut = memo(function ProgressDonut({ layerStatuses, size = 48 }: Props) {
  const statuses = Object.values(layerStatuses);
  const total = statuses.length;

  const segments = useMemo(() => {
    // Count each status
    const counts = new Map<LayerStatus, number>();
    for (const s of statuses) {
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }

    let startAngle = 0;
    const result: Array<{ status: LayerStatus; startAngle: number; endAngle: number }> = [];

    for (const status of STATUS_ORDER) {
      const count = counts.get(status) ?? 0;
      if (count === 0) continue;
      const endAngle = startAngle + (count / total) * Math.PI * 2;
      result.push({ status, startAngle, endAngle });
      startAngle = endAngle;
    }

    return result;
  }, [statuses, total]);

  const completed = statuses.filter((s) => s === 'completed').length;

  const r = size / 2;
  const outerRadius = r - 2;
  const innerRadius = r * 0.62;

  const arcGen: Arc<unknown, DefaultArcObject> = d3arc()
    .innerRadius(innerRadius)
    .outerRadius(outerRadius)
    .cornerRadius(1.5)
    .padAngle(0.04);

  return (
    <svg width={size} height={size} viewBox={`${-r} ${-r} ${size} ${size}`}>
      {/* Background ring */}
      <circle r={(outerRadius + innerRadius) / 2} fill="none" stroke="#1e293b" strokeWidth={outerRadius - innerRadius} />

      {/* Segments */}
      {segments.map((seg) => (
        <path
          key={seg.status}
          d={arcGen({ startAngle: seg.startAngle, endAngle: seg.endAngle, innerRadius, outerRadius }) ?? ''}
          fill={D3_STATUS_COLORS[seg.status]}
          opacity={seg.status === 'pending' || seg.status === 'skipped' ? 0.4 : 1}
        />
      ))}

      {/* Center text */}
      <text
        textAnchor="middle"
        dominantBaseline="central"
        fill="#e3e8ef"
        fontSize={size <= 48 ? 11 : 16}
        fontWeight="600"
      >
        {completed}/{total}
      </text>
    </svg>
  );
});
