import type { FrameScale, OverlayRenderContext } from '@tradecanvas/chart';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from './chart-time';

export interface BarCountConfig {
  interval: ReviewTimeframe;
  sessionStartMs: number;
  sessionEndMs: number;
  every: number;
  themeMode: 'dark' | 'light';
}

/**
 * Draws US-session bar numbers synchronously on TradeCanvas's main scene canvas
 * so labels track candles with zero frame lag and zero DOM churn during drag.
 */
export function drawBarCounts(
  ctx: CanvasRenderingContext2D,
  { data, viewport }: OverlayRenderContext,
  scale: FrameScale,
  config: BarCountConfig
): void {
  const stepMs = timeframeMs(config.interval);
  const countEvery = Math.floor(config.every);
  if (
    data.length === 0 ||
    !Number.isFinite(stepMs) ||
    stepMs <= 0 ||
    !Number.isFinite(countEvery) ||
    countEvery <= 0 ||
    !Number.isFinite(config.sessionStartMs) ||
    !Number.isFinite(config.sessionEndMs) ||
    config.sessionEndMs <= config.sessionStartMs
  ) {
    return;
  }

  const { x: rectLeft, y: rectTop, width: rectWidth, height: rectHeight } = viewport.chartRect;
  if (rectWidth <= 0 || rectHeight <= 0) return;
  const rectRight = rectLeft + rectWidth;
  const rectBottom = rectTop + rectHeight;

  const textColor =
    config.themeMode === 'light'
      ? 'rgba(71, 85, 105, 0.78)'
      : 'rgba(203, 213, 225, 0.78)';
  const textOutline =
    config.themeMode === 'light'
      ? 'rgba(255, 255, 255, 0.72)'
      : 'rgba(15, 23, 42, 0.78)';

  const startIdx = Math.max(0, scale.visible.from);
  const endIdx = Math.min(data.length - 1, scale.visible.to);
  let previousRightEdge = Number.NEGATIVE_INFINITY;

  ctx.save();
  ctx.font = '500 9px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = textOutline;
  ctx.fillStyle = textColor;

  for (let index = startIdx; index <= endIdx; index += 1) {
    const bar = data[index];
    if (bar.time < config.sessionStartMs || bar.time >= config.sessionEndMs) {
      continue;
    }

    const barNumber = Math.floor((bar.time - config.sessionStartMs) / stepMs) + 1;
    if (barNumber <= 0 || barNumber % countEvery !== 0) continue;

    const x = scale.indexToX(index);
    const lowY = scale.priceToY(bar.low);
    if (!Number.isFinite(x) || !Number.isFinite(lowY) || x < rectLeft || x > rectRight) {
      continue;
    }

    const label = String(barNumber);
    const estimatedWidth = label.length * 5.4;
    const leftEdge = x - estimatedWidth / 2;
    const rightEdge = x + estimatedWidth / 2;
    if (leftEdge < previousRightEdge + 1) continue;

    const y = lowY + 12;
    if (y < rectTop || y > rectBottom - 2) continue;

    ctx.strokeText(label, x, y);
    ctx.fillText(label, x, y);
    previousRightEdge = rightEdge;
  }

  ctx.restore();
}
