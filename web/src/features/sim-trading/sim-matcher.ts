import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import { formatPrice } from '@/chart/chart-price';
import { computeIsolatedLiqPrice, normalizeSimQuoteSource } from './sim-math';
import type {
  SimEquityPoint,
  SimMarket,
  SimMatchNotification,
  SimOrder,
  SimPosition,
  SimQuoteSource,
  SimSettleCloseReason,
  SimSettleEvent,
  SimSide,
} from './sim-types';

// Each API response supplies a new immutable curve. Share the index between
// replay steps and queued settlements without keeping old snapshots alive.
const partialCloseIndexes = new WeakMap<readonly SimEquityPoint[], ReadonlyMap<string, number>>();

export function getLastPartialCloseTimes(
  equityCurve: readonly SimEquityPoint[] | undefined
): ReadonlyMap<string, number> {
  const cached = equityCurve && partialCloseIndexes.get(equityCurve);
  if (cached) return cached;
  const times = new Map<string, number>();
  for (const point of equityCurve ?? []) {
    if (point.refId && point.eventType === 'PARTIAL_CLOSE') {
      times.set(point.refId, point.timeMs);
    }
  }
  if (equityCurve) partialCloseIndexes.set(equityCurve, times);
  return times;
}

export interface AdvanceScopeSettlementParams {
  settledByScope: Map<string, number>;
  /**
   * Optional in-flight/queued watermarks (not yet committed to persistent storage).
   * Included when determining `prev` so already-queued bars are not re-enqueued,
   * while `settledByScope` itself only advances after settlement succeeds when
   * `deferCommitOnReturn` is true.
   */
  queuedWatermarks?: ReadonlyMap<string, number>;
  /**
   * When true, do not advance `settledByScope` when returning a non-empty bar
   * batch to settle; the caller commits `settledByScope` only after settlement
   * succeeds (or yields zero events).
   */
  deferCommitOnReturn?: boolean;
  market: SimMarket;
  quoteSource?: SimQuoteSource;
  symbol: string;
  timeframe: ReviewTimeframe;
  replayCursorMs: number;
  candles: readonly Candlestick[];
  openPositions: readonly SimPosition[];
  pendingOrders: readonly SimOrder[];
  equityCurve?: readonly SimEquityPoint[];
  mutationInFlight?: boolean;
}

export function lastScopeSettlement(
  watermarks: ReadonlyMap<string, number>,
  scopePrefix: string
): number | undefined {
  let latest: number | undefined;
  for (const [key, time] of watermarks) {
    if (key.startsWith(scopePrefix) && (latest == null || time > latest)) latest = time;
  }
  return latest;
}

/**
 * Advances the per-scope settlement watermark (`${market}:${quoteSource}:${symbol}:${timeframe}`)
 * and returns the revealed closed candles in `(prevSettledMs, effectiveCursorMs]` that must be
 * matched. Preserves separate watermarks across quote sources and symbols so switching away,
 * stepping replay forward, and switching back catches up every missed bar without dropping
 * TP/SL/liquidation triggers.
 *
 * When a scope has no prior watermark (`prev === undefined`, e.g. fresh storage on a restored
 * replay cursor), anchors to the current closed cursor instead of rewinding to `openedAtMs` so
 * later-added or trailed SL/TP levels are never applied retroactively to historical bars.
 */
export function advanceScopeSettlementCursor({
  settledByScope,
  queuedWatermarks,
  deferCommitOnReturn = false,
  market,
  quoteSource,
  symbol,
  timeframe,
  replayCursorMs,
  candles,
  openPositions,
  pendingOrders,
  equityCurve,
  mutationInFlight = false,
}: AdvanceScopeSettlementParams): Candlestick[] {
  if (!candles.length || !Number.isFinite(replayCursorMs)) return [];

  const intervalMs = timeframeMs(timeframe);
  const lastBar = candles[candles.length - 1];
  const lastBarCloseMs = lastBar.timestampMs + intervalMs;
  const activeSource = normalizeSimQuoteSource(market, quoteSource);
  const scopePrefix = `${market}:${activeSource}:${symbol}:`;
  const scopeKey = `${scopePrefix}${timeframe}`;

  const matchesScope = (item: {
    market: SimMarket;
    quoteSource?: SimQuoteSource;
    symbol: string;
  }) =>
    item.market === market &&
    item.symbol === symbol &&
    normalizeSimQuoteSource(item.market, item.quoteSource) === activeSource;

  const partialTimes = getLastPartialCloseTimes(equityCurve);
  let earliestActiveMs: number | null = null;
  const considerActive = (ts: number) => {
    if (!Number.isFinite(ts)) return;
    if (earliestActiveMs == null || ts < earliestActiveMs) {
      earliestActiveMs = ts;
    }
  };
  for (const pos of openPositions) {
    if (pos.status === 'OPEN' && matchesScope(pos)) {
      considerActive(partialTimes.get(pos.id) ?? pos.openedAtMs);
    }
  }
  for (const ord of pendingOrders) {
    if (ord.status === 'PENDING' && matchesScope(ord)) {
      considerActive(ord.createdAtMs);
    }
  }

  // Always derive the baseline watermark from the highest settled (or queued)
  // timestamp across all timeframes of the exact same (market, quoteSource, symbol)
  // so round-trip timeframe switches never replay already-settled bars against an
  // updated SL/TP, and rewinds clamp higher-watermark sibling timeframes as well.
  const committed = lastScopeSettlement(settledByScope, scopePrefix);
  const queued = queuedWatermarks && lastScopeSettlement(queuedWatermarks, scopePrefix);
  const prev = queued != null && (committed == null || queued > committed) ? queued : committed;

  // A re-render, timeframe switch or rewind must never promote a pending
  // batch to a successful settlement. Only rewind confirmed progress.
  const pending = prev !== committed;
  if (pending && prev !== undefined && replayCursorMs <= prev &&
      (committed === undefined || replayCursorMs >= committed)) return [];

  // Rewind or reset replay to an earlier cursor: reset this scope & instrument watermark.
  if (prev !== undefined && replayCursorMs < prev) {
    settledByScope.set(scopeKey, replayCursorMs);
    for (const [k, ts] of settledByScope.entries()) {
      if (k.startsWith(scopePrefix) && ts > replayCursorMs) {
        settledByScope.set(k, replayCursorMs);
      }
    }
    return [];
  }

  const effectiveCursorMs = Math.min(replayCursorMs, lastBarCloseMs);

  let end = candles.length;
  while (end > 0 && candles[end - 1].timestampMs + intervalMs > effectiveCursorMs) {
    end -= 1;
  }

  if (prev === undefined) {
    // Anchor fresh scope watermark to the latest revealed closed bar boundary
    // (never retroactively replaying historical bars against later-modified SL/TP
    // and never advancing onto an unclosed synthetic higher-TF bar).
    if (end > 0) {
      settledByScope.set(scopeKey, candles[end - 1].timestampMs + intervalMs);
    } else if (earliestActiveMs != null && replayCursorMs <= earliestActiveMs) {
      settledByScope.set(scopeKey, replayCursorMs);
    }
    return [];
  }

  if (replayCursorMs === prev) {
    settledByScope.set(scopeKey, prev);
    return [];
  }
  if (effectiveCursorMs <= prev) {
    return [];
  }

  const settleAfterMs =
    earliestActiveMs != null && !mutationInFlight
      ? Math.max(prev, earliestActiveMs)
      : prev;

  let start = end;
  while (start > 0 && candles[start - 1].timestampMs + intervalMs > settleAfterMs) {
    start -= 1;
  }
  if (start === end) {
    return [];
  }

  const nextWatermarkMs = candles[end - 1].timestampMs + intervalMs;

  if (earliestActiveMs == null && !mutationInFlight && !pending) {
    settledByScope.set(scopeKey, nextWatermarkMs);
    return [];
  }

  if (!deferCommitOnReturn) {
    settledByScope.set(scopeKey, nextWatermarkMs);
  }
  return candles.slice(start, end);
}

export interface MatchSimEventsParams {
  /** Last confirmed close on this instrument, possibly inside a larger bar. */
  settledThroughMs?: number;
  market: SimMarket;
  quoteSource?: SimQuoteSource;
  symbol: string;
  candles: readonly Candlestick[];
  openPositions: readonly SimPosition[];
  pendingOrders: readonly SimOrder[];
  timeframe?: ReviewTimeframe;
  intervalMs?: number;
}

export interface MatchSimEventsResult {
  events: SimSettleEvent[];
  notifications: SimMatchNotification[];
}

interface ActivePositionTrack {
  id: string;
  orderId?: string;
  side: SimSide;
  entryPrice: number;
  liqPrice: number;
  tpPrice: number | null;
  slPrice: number | null;
  openedAtMs: number;
}

function sideLabel(side: SimSide): string {
  return side === 'LONG' ? '多单' : '空单';
}

function closeReasonMeta(reason: SimSettleCloseReason): {
  label: string;
  toastType: SimMatchNotification['type'];
} {
  switch (reason) {
    case 'TP':
      return { label: '止盈成交', toastType: 'success' };
    case 'SL':
      return { label: '止损触发', toastType: 'warning' };
    case 'TP_SL_CONFLICT_SL':
      return { label: '同K双触按止损结算', toastType: 'warning' };
    case 'LIQUIDATION':
      return { label: '触发强平', toastType: 'error' };
  }
}

function evaluatePositionExitOnCandle(
  pos: ActivePositionTrack,
  candle: Candlestick,
  isSameBarFill: boolean,
  isSameBarStopFill = false
): { closeReason: SimSettleCloseReason; exitPrice: number } | null {
  const long = pos.side === 'LONG';
  const { tpPrice, slPrice, liqPrice } = pos;
  // An aggregate candle may include extremes from before the entry. Only
  // its close is guaranteed to be post-entry when switching to a larger interval.
  const midBar = !isSameBarFill && pos.openedAtMs > candle.timestampMs;
  // The entry is not an opening print for a later trailing stop. On an
  // overlapping bar there is no known gap price, only a confirmed close.
  const start = isSameBarFill ? pos.entryPrice : candle.open;
  const adverse = midBar ? candle.close : long ? candle.low : candle.high;
  const favorable = midBar ? candle.close : long ? candle.high : candle.low;
  const crossesLoss = (price: number, level: number) =>
    long ? price <= level : price >= level;
  const crossesProfit = (price: number, level: number) =>
    long ? price >= level : price <= level;
  const hitSL = slPrice != null && crossesLoss(adverse, slPrice);
  const hitTP = tpPrice != null && crossesProfit(favorable, tpPrice);
  const hitLiq = liqPrice > 0 && crossesLoss(adverse, liqPrice);

  // The opening print is known. A gap can skip the stop entirely, but
  // on a continuous move a protective stop is reached before liquidation.
  if (!midBar && hitLiq && crossesLoss(start, liqPrice)) {
    return { closeReason: 'LIQUIDATION', exitPrice: start };
  }
  if (!midBar && hitTP && crossesProfit(start, tpPrice)) {
    return { closeReason: 'TP', exitPrice: start };
  }
  if (hitLiq && (!hitSL || crossesLoss(slPrice, liqPrice))) {
    return { closeReason: 'LIQUIDATION', exitPrice: liqPrice };
  }
  if (hitSL) {
    return {
      closeReason: hitTP ? 'TP_SL_CONFLICT_SL' : 'SL',
      exitPrice: !midBar && crossesLoss(start, slPrice) ? start : slPrice,
    };
  }
  // For an intrabar limit fill the favorable wick could have come first.
  // For a stop breakout fill, price started before the trigger so any wick past TP
  // must have crossed the trigger first.
  if (
    hitTP &&
    (!isSameBarFill ||
      isSameBarStopFill ||
      start === candle.open ||
      crossesProfit(candle.close, tpPrice))
  ) {
    return { closeReason: 'TP', exitPrice: tpPrice };
  }
  return null;
}

export function matchSimEventsForCandles({
  settledThroughMs = 0,
  market,
  quoteSource,
  symbol,
  candles,
  openPositions,
  pendingOrders,
  timeframe,
  intervalMs,
}: MatchSimEventsParams): MatchSimEventsResult {
  if (!candles.length) {
    return { events: [], notifications: [] };
  }

  const activeSource = normalizeSimQuoteSource(market, quoteSource);

  const sortedCandles =
    candles.length <= 1
      ? candles
      : [...candles].sort((a, b) => a.timestampMs - b.timestampMs);

  const activePending: SimOrder[] = pendingOrders.filter(
    (order) =>
      order.status === 'PENDING' &&
      order.market === market &&
      order.symbol === symbol &&
      normalizeSimQuoteSource(order.market, order.quoteSource) === activeSource
  );

  const activePositions: ActivePositionTrack[] = openPositions
    .filter(
      (pos) =>
        pos.status === 'OPEN' &&
        pos.market === market &&
        pos.symbol === symbol &&
        normalizeSimQuoteSource(pos.market, pos.quoteSource) === activeSource
    )
    .map((pos) => ({
      id: pos.id,
      side: pos.side,
      entryPrice: pos.entryPrice,
      liqPrice: pos.liqPrice,
      tpPrice: pos.tpPrice,
      slPrice: pos.slPrice,
      openedAtMs: Math.max(pos.openedAtMs, settledThroughMs),
    }));

  if (activePending.length === 0 && activePositions.length === 0) {
    return { events: [], notifications: [] };
  }

  const events: SimSettleEvent[] = [];
  const notifications: SimMatchNotification[] = [];

  for (const candle of sortedCandles) {
    if (candle.symbol !== symbol || (timeframe && candle.interval !== timeframe)) continue;
    const barDurationMs =
      intervalMs != null && Number.isFinite(intervalMs) && intervalMs > 0
        ? intervalMs
        : timeframeMs(timeframe ?? candle.interval);
    const barCloseMs = candle.timestampMs + barDurationMs;
    if (barCloseMs <= settledThroughMs) continue;

    // Step 1: Check PENDING limit / stop orders created strictly before this bar closed
    for (let i = activePending.length - 1; i >= 0; i -= 1) {
      const order = activePending[i];
      if (order.createdAtMs >= barCloseMs) continue;

      const isStopOrder = order.orderType === 'STOP';
      const isMidBarOrder = Math.max(order.createdAtMs, settledThroughMs) > candle.timestampMs;
      let fillPrice: number | null = null;

      if (isStopOrder) {
        if (isMidBarOrder) {
          if (
            order.side === 'LONG'
              ? candle.close >= order.limitPrice
              : candle.close <= order.limitPrice
          ) {
            fillPrice = order.limitPrice;
          }
        } else if (order.side === 'LONG' && candle.high >= order.limitPrice) {
          fillPrice =
            candle.open >= order.limitPrice ? candle.open : order.limitPrice;
        } else if (order.side === 'SHORT' && candle.low <= order.limitPrice) {
          fillPrice =
            candle.open <= order.limitPrice ? candle.open : order.limitPrice;
        }
      } else if (isMidBarOrder) {
        if (
          order.side === 'LONG'
            ? candle.close <= order.limitPrice
            : candle.close >= order.limitPrice
        ) {
          fillPrice = order.limitPrice;
        }
      } else if (order.side === 'LONG' && candle.low <= order.limitPrice) {
        fillPrice =
          candle.open <= order.limitPrice ? candle.open : order.limitPrice;
      } else if (order.side === 'SHORT' && candle.high >= order.limitPrice) {
        fillPrice =
          candle.open >= order.limitPrice ? candle.open : order.limitPrice;
      }

      if (fillPrice == null) continue;

      events.push({
        type: 'FILL_ORDER',
        orderId: order.id,
        fillPrice,
        timeMs: barCloseMs,
      });
      notifications.push({
        type: 'info',
        message: isStopOrder
          ? `${symbol} 突破${sideLabel(order.side)}已触发成交 @ ${formatPrice(fillPrice)}`
          : `${symbol} 限价${sideLabel(order.side)}已成交 @ ${formatPrice(fillPrice)}`,
        timeMs: barCloseMs,
        eventType: 'FILL_ORDER',
        refId: order.id,
      });

      const nextLiqPrice = computeIsolatedLiqPrice(
        order.side,
        fillPrice,
        order.leverage
      );
      const effectiveSlPrice =
        order.slPrice != null &&
        nextLiqPrice > 0 &&
        (order.side === 'LONG'
          ? order.slPrice <= nextLiqPrice
          : order.slPrice >= nextLiqPrice)
          ? null
          : order.slPrice;

      const syntheticPos: ActivePositionTrack = {
        id: `order:${order.id}`,
        orderId: order.id,
        side: order.side,
        entryPrice: fillPrice,
        liqPrice: nextLiqPrice,
        tpPrice: order.tpPrice,
        slPrice: effectiveSlPrice,
        openedAtMs: barCloseMs,
      };

      activePending.splice(i, 1);

      // Immediately check liquidation / SL / TP on the same candle
      const immediateExit = evaluatePositionExitOnCandle(
        syntheticPos,
        isMidBarOrder
          ? { ...candle, open: fillPrice, high: candle.close, low: candle.close }
          : candle,
        true,
        isStopOrder && !isMidBarOrder
      );
      if (immediateExit) {
        events.push({
          type: 'CLOSE_POSITION',
          positionId: syntheticPos.id,
          orderId: order.id,
          exitPrice: immediateExit.exitPrice,
          timeMs: barCloseMs,
          closeReason: immediateExit.closeReason,
        });
        const meta = closeReasonMeta(immediateExit.closeReason);
        notifications.push({
          type: meta.toastType,
          message: `${symbol} ${sideLabel(order.side)}${meta.label} @ ${formatPrice(immediateExit.exitPrice)}`,
          timeMs: barCloseMs,
          eventType: 'CLOSE_POSITION',
          refId: syntheticPos.id,
          closeReason: immediateExit.closeReason,
        });
      } else {
        activePositions.push(syntheticPos);
      }
    }

    // Step 2: Check OPEN positions opened strictly before this bar closed
    for (let i = activePositions.length - 1; i >= 0; i -= 1) {
      const pos = activePositions[i];
      if (pos.openedAtMs >= barCloseMs) continue;

      const exit = evaluatePositionExitOnCandle(pos, candle, false);
      if (!exit) continue;

      events.push({
        type: 'CLOSE_POSITION',
        positionId: pos.id,
        ...(pos.orderId ? { orderId: pos.orderId } : {}),
        exitPrice: exit.exitPrice,
        timeMs: barCloseMs,
        closeReason: exit.closeReason,
      });
      const meta = closeReasonMeta(exit.closeReason);
      notifications.push({
        type: meta.toastType,
        message: `${symbol} ${sideLabel(pos.side)}${meta.label} @ ${formatPrice(exit.exitPrice)}`,
        timeMs: barCloseMs,
        eventType: 'CLOSE_POSITION',
        refId: pos.id,
        closeReason: exit.closeReason,
      });

      activePositions.splice(i, 1);
    }
  }

  return { events, notifications };
}
