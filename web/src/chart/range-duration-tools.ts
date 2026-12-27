import type { DrawingState, ViewportState } from '@tradecanvas/commons';
import { DateAndPriceRangeTool, DateRangeTool } from '@tradecanvas/core';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const WEEK_SPAN_PATTERN = /\b\d+w(?:\s+\d+d)?\b/;

export function formatDayRangeSpan(diffMs: number): string {
  const abs = Math.abs(diffMs);
  const days = Math.floor(abs / DAY_MS);
  const hours = Math.round((abs - days * DAY_MS) / HOUR_MS);
  if (hours === 24) return `${days + 1}d`;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

function renderWithDaySpan(
  ctx: CanvasRenderingContext2D,
  state: DrawingState,
  draw: () => void
): void {
  if (state.anchors.length < 2) {
    draw();
    return;
  }
  const diffMs = Math.abs(state.anchors[1].time - state.anchors[0].time);
  if (!Number.isFinite(diffMs) || diffMs < WEEK_MS) {
    draw();
    return;
  }
  const daySpan = formatDayRangeSpan(diffMs);
  const rewrite = (text: string) =>
    WEEK_SPAN_PATTERN.test(text) ? text.replace(WEEK_SPAN_PATTERN, daySpan) : text;

  const origMeasure = ctx.measureText;
  const origFill = ctx.fillText;
  const hadOwnMeasure = Object.prototype.hasOwnProperty.call(ctx, 'measureText');
  const hadOwnFill = Object.prototype.hasOwnProperty.call(ctx, 'fillText');

  ctx.measureText = function measureTextWithDaySpan(text: string) {
    return origMeasure.call(this, rewrite(text));
  };
  ctx.fillText = function fillTextWithDaySpan(text: string, x: number, y: number, maxWidth?: number) {
    const rewritten = rewrite(text);
    return maxWidth === undefined
      ? origFill.call(this, rewritten, x, y)
      : origFill.call(this, rewritten, x, y, maxWidth);
  };

  try {
    draw();
  } finally {
    if (hadOwnMeasure) ctx.measureText = origMeasure;
    else delete (ctx as Partial<CanvasRenderingContext2D>).measureText;
    if (hadOwnFill) ctx.fillText = origFill;
    else delete (ctx as Partial<CanvasRenderingContext2D>).fillText;
  }
}

export class DaySpanDateAndPriceRangeTool extends DateAndPriceRangeTool {
  override render(
    ctx: CanvasRenderingContext2D,
    state: DrawingState,
    viewport: ViewportState,
    selected: boolean
  ): void {
    renderWithDaySpan(ctx, state, () => super.render(ctx, state, viewport, selected));
  }
}

export class DaySpanDateRangeTool extends DateRangeTool {
  override render(
    ctx: CanvasRenderingContext2D,
    state: DrawingState,
    viewport: ViewportState,
    selected: boolean
  ): void {
    renderWithDaySpan(ctx, state, () => super.render(ctx, state, viewport, selected));
  }
}
