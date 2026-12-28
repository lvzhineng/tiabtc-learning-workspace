import { memo, useLayoutEffect, useRef } from 'react';
import type { ChartView } from '@/chart/chart-view';
import type { DrawingToolState } from './drawing-types';

export type ChartEntryMarker = {
  timestampMs: number;
  inGap: boolean;
  price?: number;
  label: string;
  color: string;
  stop?: number;
  target?: number;
};
export type ChartExitMarker = { timestampMs: number; price: number; label: string };

function set(node: SVGElement, name: string, value: number | string) {
  const next = String(value);
  if (node.getAttribute(name) !== next) node.setAttribute(name, next);
}

function markerNodes(group: SVGGElement) {
  return {
    group, line: group.querySelector('line')!, dot: group.querySelector('circle'),
    text: group.querySelector('text')!,
  };
}

/** React owns content and accessibility. Only the chart frame owns geometry,
 * so the browser paints the SVG and candles together, even during a drag. */
export const TradePlanOverlay = memo(function TradePlanOverlay({ chart, levels = [], entry, exits = [] }: {
  chart: ChartView; levels?: DrawingToolState[]; entry?: ChartEntryMarker; exits?: ChartExitMarker[];
}) {
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = ref.current!;
    const levelNodes = svg.querySelectorAll<SVGGElement>('[data-level]');
    const areas = svg.querySelectorAll<SVGRectElement>('rect');
    const start = entry && markerNodes(svg.querySelector<SVGGElement>('[data-entry]')!);
    const ends = Array.from(svg.querySelectorAll<SVGGElement>('[data-exit]'), markerNodes);

    const paint = () => {
      const { width, height } = chart.paneSize();
      set(svg, 'width', width);
      set(svg, 'height', height);
      const x = entry && chart.timeToCoordinate(entry.timestampMs);
      const y = entry?.price == null ? null : chart.priceToCoordinate(entry.price);
      const occupied: { x: number; y: number }[] = [];

      levelNodes.forEach((node, i) => {
        const py = chart.priceToCoordinate(levels[i].points[0].price);
        set(node, 'transform', `translate(0 ${py ?? -50})`);
      });
      if (start) {
        const visible = x != null && x >= 0 && x <= width && height > 0;
        set(start.group, 'display', visible ? 'inline' : 'none');
        if (visible) {
          const right = ends.length ? x < 155 : x <= width / 2;
          set(start.line, 'x1', x);
          set(start.line, 'x2', x);
          set(start.line, 'y2', height);
          if (start.dot && y != null) {
            set(start.dot, 'cx', x);
            set(start.dot, 'cy', y);
            occupied.push({ x: x + (right ? 70 : -70), y: y - 10 });
          }
          set(start.text, 'x', x + (right ? 12 : -12));
          set(start.text, 'y', y == null ? 30 : Math.max(18, y - 10));
          set(start.text, 'text-anchor', right ? 'start' : 'end');
        }
      }
      const last = exits.at(-1);
      const endX = last && chart.timeToCoordinate(last.timestampMs);
      areas.forEach((area) => {
        const py = chart.priceToCoordinate(Number(area.dataset.price));
        if (x == null || y == null || py == null) {
          set(area, 'width', 0);
          return;
        }
        set(area, 'x', x);
        set(area, 'y', Math.min(y, py));
        set(area, 'width', endX == null ? 120 : Math.max(10, endX - x));
        set(area, 'height', Math.abs(py - y));
      });

      ends.forEach(({ group, line, dot, text }, i) => {
        const px = chart.timeToCoordinate(exits[i].timestampMs);
        const py = chart.priceToCoordinate(exits[i].price);
        set(group, 'display', px == null || py == null ? 'none' : 'inline');
        if (px == null || py == null) return;
        set(line, 'x1', x ?? px);
        set(line, 'y1', y ?? py);
        set(line, 'x2', px);
        set(line, 'y2', py);
        set(line, 'display', x == null || y == null ? 'none' : 'inline');
        set(dot!, 'cx', px);
        set(dot!, 'cy', py);
        const right = px < width - 125;
        const center = px + (right ? 60 : -60);
        // Avoid collisions when several exits fall inside the same candle.
        const offset = [-12, 20, -32, 40].find((dy) => py + dy >= 16 && py + dy <= height - 4 &&
          occupied.every((box) => Math.abs(box.x - center) > 118 || Math.abs(box.y - py - dy) > 17));
        set(text, 'display', offset == null ? 'none' : 'inline');
        if (offset == null) return;
        occupied.push({ x: center, y: py + offset });
        set(text, 'x', px + (right ? 9 : -9));
        set(text, 'y', py + offset);
        set(text, 'text-anchor', right ? 'start' : 'end');
      });
    };
    paint();
    chart.subscribeVisibleLogicalRangeChange(paint);
    return () => chart.unsubscribeVisibleLogicalRangeChange(paint);
  }, [chart, levels, entry, exits]);

  return <svg ref={ref} className="chart-drawing-overlay"
    style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2, overflow: 'hidden' }}>
    {entry && !entry.inGap && entry.price != null && [entry.stop, entry.target].map((price, i) =>
      price != null && <rect key={i} data-price={price} fill={i ? '#16a34a' : '#ef4444'} opacity={0.12} />)}
    {levels.map((level) => (
      <g key={level.id} data-level="" pointerEvents="none">
        <line x2="100%" stroke={level.color} strokeWidth={level.lineWidth}
          strokeDasharray={level.extra?.lineStyle === 'dashed' ? '6 4' : undefined} />
        <text x="100%" dx={-10} y={-6} textAnchor="end" fontSize={13} fill={level.color}
          fontWeight={700} pointerEvents="none">{level.text}</text>
      </g>
    ))}
    {entry && (
      <g data-entry="" role="img" aria-label={entry.label} pointerEvents="none">
        <line stroke={entry.color} strokeWidth={2} strokeDasharray="5 5" />
        {entry.price != null && <circle r={7} fill={entry.inGap ? '#fff' : entry.color}
          stroke={entry.inGap ? entry.color : '#fff'} strokeWidth={2} />}
        <text fill="#fff" stroke={entry.color} strokeWidth={5} strokeLinejoin="round"
          paintOrder="stroke" fontSize={13} fontWeight={700}>{entry.label}</text>
      </g>
    )}
    {exits.map((point, i) => (
      <g key={i} data-exit="" role="img" aria-label={point.label}>
        <line stroke="#9361d7" strokeWidth={1.5} strokeDasharray="4 3" />
        <circle r={5} fill="#8542ca" stroke="#fff" strokeWidth={2} />
        <text fill="white" stroke="#7536b4" strokeWidth={4} strokeLinejoin="round"
          paintOrder="stroke" fontSize={12} fontWeight={700}>{point.label}</text>
      </g>
    ))}
  </svg>;
});
