import type { FrameScale, OverlayRenderContext } from '@tradecanvas/chart';
import type { SystemMarker } from './system-marker';
import { formatPrice } from './chart-price';

export interface TradePricePoint {
  time: number;
  price: number;
  color: string;
  selected: boolean;
}

export type ReviewOverlay = (ctx: CanvasRenderingContext2D, scale: FrameScale, viewport: OverlayRenderContext['viewport']) => void;

export interface ChartPriceLevel {
  timestampMs: number;
  price: number;
  title: string;
  color: string;
  dashed?: boolean;
  precision?: number;
}

export interface ChartAnnotations {
  reviewOverlay?: ReviewOverlay;
  levels: ChartPriceLevel[];
  points: TradePricePoint[];
  markers: Map<number, SystemMarker[]>;
  trajectory: { time: number; value: number }[] | null;
}

/** Read-only annotations share the price pane, never the editable drawing store. */
export function drawTradePrices(
  ctx: CanvasRenderingContext2D, { data, viewport, theme }: OverlayRenderContext,
  scale: FrameScale, { levels, points, markers, trajectory, reviewOverlay }: ChartAnnotations,
) {
  const { x: left, y: top, width, height } = viewport.chartRect;
  const right = left + width;
  const isLightTheme = theme?.background?.toLowerCase() === '#ffffff';
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, width, height);
  ctx.clip();
  if (reviewOverlay) {
    ctx.save();
    reviewOverlay(ctx, scale, viewport);
    ctx.restore();
  }
  ctx.font = '600 11px "IBM Plex Sans", "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (const level of levels) {
    const rawX = scale.timeToX(level.timestampMs);
    const y = scale.priceToY(level.price);
    if ((Number.isFinite(rawX) && rawX > right) || !Number.isFinite(y) || y < top || y > top + height) continue;
    const startX = Number.isFinite(rawX) ? Math.max(left, rawX) : left;
    const alignedY = Math.round(y) + 0.5;
    ctx.setLineDash(level.dashed === false ? [] : [6, 4]);
    ctx.strokeStyle = level.color;
    ctx.beginPath();
    ctx.moveTo(startX, alignedY);
    ctx.lineTo(right, alignedY);
    ctx.stroke();

    const labelText = `${level.title} ${formatPrice(level.price, level.precision)}`;
    const textWidth = ctx.measureText(labelText).width;
    const padX = 6;
    const pillH = 18;
    const pillW = textWidth + padX * 2;
    const pillX = right - 24 - pillW;
    const pillY = Math.max(top + 3, Math.min(top + height - pillH - 3, alignedY - pillH - 3));

    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(pillX, pillY, pillW, pillH, 4);
    } else {
      ctx.rect(pillX, pillY, pillW, pillH);
    }
    ctx.fillStyle = isLightTheme ? 'rgba(255, 255, 255, 0.88)' : 'rgba(19, 23, 34, 0.82)';
    ctx.fill();
    ctx.globalAlpha = isLightTheme ? 0.1 : 0.14;
    ctx.fillStyle = level.color;
    ctx.fill();
    ctx.globalAlpha = isLightTheme ? 0.38 : 0.44;
    ctx.strokeStyle = level.color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = level.color;
    ctx.fillText(labelText, pillX + pillW - padX, pillY + pillH / 2 + 0.5);
  }
  ctx.setLineDash([6, 4]);
  if (trajectory && trajectory.length > 1) {
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const point of trajectory) ctx.lineTo(scale.timeToX(point.time), scale.priceToY(point.value));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  // Both trade overlays supply points in candle order. Skip off-screen
  // history before converting times to pixels on each pan or hover.
  const firstTime = data[scale.visible.from]?.time ?? -Infinity;
  const lastTime = data[scale.visible.to]?.time ?? Infinity;
  let start = 0;
  let end = points.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (points[middle].time < firstTime) start = middle + 1;
    else end = middle;
  }
  for (const selected of [false, true]) {
    for (let index = start; index < points.length && points[index].time <= lastTime; index++) {
      const point = points[index];
      if (point.selected !== selected) continue;
      const x = scale.timeToX(point.time);
      if (x < left || x > right) continue;
      ctx.beginPath();
      ctx.arc(x, scale.priceToY(point.price), selected ? 6 : 3, 0, Math.PI * 2);
      ctx.fillStyle = point.color;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = selected ? 2 : 1;
      ctx.stroke();
    }
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 12px Arial, sans-serif';
  if (markers.size) for (let i = scale.visible.from; i <= scale.visible.to; i++) {
    const bar = data[i];
    const group = markers.get(bar.time);
    if (!group) continue;
    const x = scale.indexToX(i);
    let above = scale.priceToY(bar.high) - 5;
    let below = scale.priceToY(bar.low) + 5;
    for (const marker of group) {
      const up = marker.position === 'belowBar';
      const dir = up ? 1 : -1;
      const y = up ? below : above;
      const size = 5 * (marker.size ?? 1);
      ctx.fillStyle = marker.color;
      ctx.beginPath();
      if (marker.shape === 'circle') ctx.arc(x, y, size, 0, 2 * Math.PI);
      else {
        ctx.moveTo(x, y);
        ctx.lineTo(x - size, y + dir * size * 1.6);
        ctx.lineTo(x + size, y + dir * size * 1.6);
      }
      ctx.fill();
      if (marker.text) ctx.fillText(marker.text, x, y + dir * (size * 1.6 + 10));
      const step = size * 1.6 + (marker.text ? 21 : 3);
      if (up) below += step;
      else above -= step;
    }
  }
  ctx.restore();
}
