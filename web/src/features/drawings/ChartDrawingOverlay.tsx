import { useLayoutEffect, useRef } from 'react';
import type { ChartView } from '@/chart/chart-view';
import type { DrawingToolState } from './drawing-types';

export type ChartEntryMarker = {
  timestampMs: number;
  inGap: boolean;
  price?: number;
  label: string;
  color: string;
};

/**
 * Read-only plan annotations never enter the widget's editable object tree.
 * Coordinates are synced directly to SVG DOM attributes inside ChartView's
 * render callback so pan/zoom/price-axis drags have zero React re-render lag.
 */
export function TradePlanOverlay({ chart, levels, entry }: {
  chart: ChartView; levels?: DrawingToolState[]; entry?: ChartEntryMarker;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const levelGroupRefs = useRef<Map<string, SVGGElement>>(new Map());
  const entryGroupRef = useRef<SVGGElement>(null);
  const levelsRef = useRef(levels);
  const entryRef = useRef(entry);
  levelsRef.current = levels;
  entryRef.current = entry;

  useLayoutEffect(() => {
    const syncGeometry = () => {
      const svg = svgRef.current;
      if (!svg) return;
      const { width, height } = chart.paneSize();
      svg.setAttribute('width', String(Math.max(0, width)));
      svg.setAttribute('height', String(Math.max(0, height)));

      for (const level of levelsRef.current ?? []) {
        const group = levelGroupRefs.current.get(level.id);
        if (!group) continue;
        const py = chart.priceToCoordinate(level.points[0].price);
        if (py == null || !Number.isFinite(py)) {
          group.style.display = 'none';
          continue;
        }
        group.style.display = '';
        const line = group.querySelector('line');
        const text = group.querySelector('text');
        if (line) {
          line.setAttribute('x1', '0');
          line.setAttribute('x2', String(width));
          line.setAttribute('y1', String(py));
          line.setAttribute('y2', String(py));
        }
        if (text) {
          text.setAttribute('x', String(width - 10));
          text.setAttribute('y', String(py - 6));
        }
      }

      const currentEntry = entryRef.current;
      const entryGroup = entryGroupRef.current;
      if (currentEntry && entryGroup) {
        const x = chart.timeToCoordinate(currentEntry.timestampMs);
        const y = currentEntry.price == null ? null : chart.priceToCoordinate(currentEntry.price);
        if (x == null || !Number.isFinite(x) || x < 0 || x > width || height <= 0) {
          entryGroup.style.display = 'none';
        } else {
          entryGroup.style.display = '';
          const line = entryGroup.querySelector('line');
          const circle = entryGroup.querySelector('circle');
          const text = entryGroup.querySelector('text');
          if (line) {
            line.setAttribute('x1', String(x));
            line.setAttribute('x2', String(x));
            line.setAttribute('y1', '0');
            line.setAttribute('y2', String(height));
          }
          if (circle) {
            if (y != null && Number.isFinite(y)) {
              circle.style.display = '';
              circle.setAttribute('cx', String(x));
              circle.setAttribute('cy', String(y));
            } else {
              circle.style.display = 'none';
            }
          }
          if (text) {
            const onLeft = x <= width / 2;
            text.setAttribute('x', String(onLeft ? x + 12 : x - 12));
            text.setAttribute('y', String(y == null || !Number.isFinite(y) ? 30 : Math.max(18, y - 10)));
            text.setAttribute('text-anchor', onLeft ? 'start' : 'end');
          }
        }
      }
    };

    syncGeometry();
    chart.subscribeVisibleLogicalRangeChange(syncGeometry);
    return () => chart.unsubscribeVisibleLogicalRangeChange(syncGeometry);
  }, [chart, levels, entry]);

  return (
    <svg
      ref={svgRef}
      className="chart-drawing-overlay"
      width={0}
      height={0}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2, overflow: 'hidden' }}
    >
      {levels?.map((level) => (
        <g
          key={level.id}
          ref={(node) => {
            if (node) levelGroupRefs.current.set(level.id, node);
            else levelGroupRefs.current.delete(level.id);
          }}
          pointerEvents="none"
          style={{ display: 'none' }}
        >
          <line
            x1={0}
            x2={0}
            y1={0}
            y2={0}
            stroke={level.color}
            strokeWidth={level.lineWidth}
            strokeDasharray={level.extra?.lineStyle === 'dashed' ? '6 4' : undefined}
          />
          <text
            x={0}
            y={0}
            textAnchor="end"
            fontSize={13}
            fill={level.color}
            fontWeight={700}
            pointerEvents="none"
          >
            {level.text}
          </text>
        </g>
      ))}
      {entry && (
        <g
          ref={entryGroupRef}
          role="img"
          aria-label={entry.label}
          pointerEvents="none"
          style={{ display: 'none' }}
        >
          <line x1={0} x2={0} y1={0} y2={0} stroke={entry.color} strokeWidth={2} strokeDasharray="5 5" />
          {entry.price != null && (
            <circle
              cx={0}
              cy={0}
              r={7}
              fill={entry.inGap ? '#fff' : entry.color}
              stroke={entry.inGap ? entry.color : '#fff'}
              strokeWidth={2}
            />
          )}
          <text
            x={0}
            y={30}
            textAnchor="start"
            fill="#fff"
            stroke={entry.color}
            strokeWidth={5}
            strokeLinejoin="round"
            paintOrder="stroke"
            fontSize={13}
            fontWeight={700}
          >
            {entry.label}
          </text>
        </g>
      )}
    </svg>
  );
}
