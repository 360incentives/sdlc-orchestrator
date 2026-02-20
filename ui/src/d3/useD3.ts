import { useRef, useEffect, useCallback } from 'react';
import { select, type Selection } from 'd3-selection';

export type D3RenderFn<T> = (
  svg: Selection<SVGSVGElement, unknown, null, undefined>,
  data: T,
  dimensions: { width: number; height: number },
) => void;

export function useD3<T>(
  renderFn: D3RenderFn<T>,
  data: T,
  deps: React.DependencyList = [],
) {
  const svgRef = useRef<SVGSVGElement>(null);
  const renderRef = useRef(renderFn);
  renderRef.current = renderFn;

  const render = useCallback(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const { width, height } = svg.getBoundingClientRect();
    if (width === 0 || height === 0) return;
    renderRef.current(select(svg), data, { width, height });
  }, [data, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    render();

    const svg = svgRef.current;
    if (!svg) return;

    const ro = new ResizeObserver(() => render());
    ro.observe(svg);
    return () => ro.disconnect();
  }, [render]);

  return svgRef;
}
