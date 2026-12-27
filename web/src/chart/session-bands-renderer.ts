import type { FrameScale, OverlayRenderContext } from '@tradecanvas/chart';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { listWeekendSessions, type UsSessionBand } from './us-session';
import { listTradingSessions, type TradingSession } from './trading-sessions';

/** Session bands are only meaningful inside a single day of bars. */
const SESSION_BAND_TIMEFRAMES = new Set<ReviewTimeframe>([
  '1',
  '5',
  '15',
  '60',
  '240',
]);

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SessionBandsConfig {
  interval: ReviewTimeframe;
  themeMode: 'dark' | 'light';
  sessionBands: TradingSession[];
  showWeekendBands: boolean;
}

type BandCache = {
  fromMs: number;
  toMs: number;
  bands: UsSessionBand[];
};

function sessionFillColor(session: TradingSession, themeMode: 'dark' | 'light'): string {
  const rgb =
    session === 'asia'
      ? '45, 212, 191'
      : session === 'europe'
        ? '167, 139, 250'
        : '96, 165, 250';
  return `rgba(${rgb}, ${themeMode === 'light' ? 0.1 : 0.11})`;
}

function weekendFillColor(themeMode: 'dark' | 'light'): string {
  return themeMode === 'light'
    ? 'rgba(245, 158, 11, 0.10)'
    : 'rgba(251, 191, 36, 0.13)';
}

function buildBandCache(
  fromMs: number,
  toMs: number,
  listBands: (from: number, to: number) => UsSessionBand[]
): BandCache {
  const spanMs = Math.max(DAY_MS, toMs - fromMs);
  const paddingMs = Math.max(14 * DAY_MS, spanMs * 2);
  const cacheFrom = fromMs - paddingMs;
  const cacheTo = toMs + paddingMs;
  return {
    fromMs: cacheFrom,
    toMs: cacheTo,
    bands: listBands(cacheFrom, cacheTo),
  };
}

/**
 * Draws Asia/Europe/US session bands and NY weekend bands directly on
 * TradeCanvas's main scene canvas in the exact same frame as the candles,
 * eliminating 1-frame drag/zoom lag and clipping cleanly to chartRect.
 */
export class SessionBandsRenderer {
  private readonly sessionCaches = new Map<TradingSession, BandCache>();
  private weekendCache: BandCache | null = null;

  draw(
    ctx: CanvasRenderingContext2D,
    { data, viewport }: OverlayRenderContext,
    scale: FrameScale,
    config: SessionBandsConfig
  ): void {
    if (
      data.length === 0 ||
      !SESSION_BAND_TIMEFRAMES.has(config.interval) ||
      (config.sessionBands.length === 0 && !config.showWeekendBands)
    ) {
      return;
    }

    const { x: rectLeft, y: rectTop, width: rectWidth, height: rectHeight } = viewport.chartRect;
    if (rectWidth <= 0 || rectHeight <= 0) return;
    const rectRight = rectLeft + rectWidth;

    const firstIdx = Math.max(0, Math.min(data.length - 1, scale.visible.from));
    const lastIdx = Math.max(0, Math.min(data.length - 1, scale.visible.to));
    const visibleFromMs = Math.min(data[firstIdx].time, data[lastIdx].time) - DAY_MS;
    const visibleToMs = Math.max(data[firstIdx].time, data[lastIdx].time) + DAY_MS;

    const paintBands = (bands: UsSessionBand[], color: string) => {
      ctx.fillStyle = color;
      for (const band of bands) {
        if (band.toMs < visibleFromMs || band.fromMs > visibleToMs) continue;
        const rawLeft = scale.timeToX(band.fromMs);
        const rawRight = scale.timeToX(band.toMs);
        if (!Number.isFinite(rawLeft) || !Number.isFinite(rawRight)) continue;

        const left = Math.min(rawLeft, rawRight);
        const right = Math.max(rawLeft, rawRight);
        if (right <= rectLeft || left >= rectRight) continue;
        const clampedLeft = Math.max(rectLeft, left);
        const clampedRight = Math.min(rectRight, right);
        const width = clampedRight - clampedLeft;
        if (width <= 0.5) continue;
        ctx.fillRect(clampedLeft, rectTop, width, rectHeight);
      }
    };

    ctx.save();
    for (const session of config.sessionBands) {
      let cache = this.sessionCaches.get(session);
      if (!cache || visibleFromMs < cache.fromMs || visibleToMs > cache.toMs) {
        cache = buildBandCache(visibleFromMs, visibleToMs, (from, to) =>
          listTradingSessions(session, from, to)
        );
        this.sessionCaches.set(session, cache);
      }
      paintBands(cache.bands, sessionFillColor(session, config.themeMode));
    }

    if (config.showWeekendBands) {
      if (
        !this.weekendCache ||
        visibleFromMs < this.weekendCache.fromMs ||
        visibleToMs > this.weekendCache.toMs
      ) {
        this.weekendCache = buildBandCache(visibleFromMs, visibleToMs, listWeekendSessions);
      }
      paintBands(this.weekendCache.bands, weekendFillColor(config.themeMode));
    }
    ctx.restore();
  }
}
