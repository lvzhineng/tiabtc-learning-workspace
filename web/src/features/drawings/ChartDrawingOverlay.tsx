import { useLayoutEffect, useReducer } from 'react';
import type { ChartView } from '@/chart/chart-view';
import type { DrawingToolState } from './drawing-types';

export type ChartEntryMarker = {
  timestampMs: number;
  inGap: boolean;
  price?: number;
  label: string;
  color: string;
};

/** Read-only plan annotations never enter the widget's editable object tree. */
export function TradePlanOverlay({ chart, levels, entry }: {
  chart: ChartView; levels?: DrawingToolState[]; entry?: ChartEntryMarker;
}) {
  const [, repaint] = useReducer((value: number) => value + 1, 0);
  useLayoutEffect(() => {
    const update = () => repaint();
    chart.subscribeVisibleLogicalRangeChange(update);
    return () => chart.unsubscribeVisibleLogicalRangeChange(update);
  }, [chart]);

  const { width, height } = chart.paneSize();
  const x = entry && chart.timeToCoordinate(entry.timestampMs);
  const y = entry?.price == null ? null : chart.priceToCoordinate(entry.price);
  return <svg className="chart-drawing-overlay" width={width} height={height}
    style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2, overflow: 'hidden' }}>
    {levels?.map((level) => {
      const py = chart.priceToCoordinate(level.points[0].price);
      if (py == null) return null;
      return <g key={level.id} pointerEvents="none">
        <line x1={0} x2={width} y1={py} y2={py} stroke={level.color}
          strokeWidth={level.lineWidth} strokeDasharray={level.extra?.lineStyle === 'dashed' ? '6 4' : undefined} />
        <text x={width - 10} y={py - 6} textAnchor="end" fontSize={13} fill={level.color}
          fontWeight={700} pointerEvents="none">{level.text}</text>
      </g>;
    })}
    {entry && x != null && x >= 0 && x <= width && height > 0 && (
      <g role="img" aria-label={entry.label} pointerEvents="none">
        <line x1={x} x2={x} y1={0} y2={height} stroke={entry.color} strokeWidth={2} strokeDasharray="5 5" />
        {y != null && <circle cx={x} cy={y} r={7} fill={entry.inGap ? '#fff' : entry.color}
          stroke={entry.inGap ? entry.color : '#fff'} strokeWidth={2} />}
        <text x={x <= width / 2 ? x + 12 : x - 12} y={y == null ? 30 : Math.max(18, y - 10)}
          textAnchor={x <= width / 2 ? 'start' : 'end'} fill="#fff" stroke={entry.color} strokeWidth={5}
          strokeLinejoin="round" paintOrder="stroke" fontSize={13} fontWeight={700}>{entry.label}</text>
      </g>
    )}
  </svg>;
}
