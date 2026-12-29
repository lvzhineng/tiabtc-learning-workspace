import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import { formatPrice } from '@/chart/chart-price';
import { computeIsolatedLiqPrice } from './sim-math';
import type {
  SimMarket,
  SimMatchNotification,
  SimOrder,
  SimPosition,
  SimSettleCloseReason,
  SimSettleEvent,
  SimSide,
} from './sim-types';

export interface MatchSimEventsParams {
  market: SimMarket;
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
  isSameBarFill: boolean
): { closeReason: SimSettleCloseReason; exitPrice: number } | null {
  const long = pos.side === 'LONG';
  const { tpPrice, slPrice, liqPrice } = pos;
  // An aggregate candle may include extremes from before the entry. Only
  // its close is guaranteed to be post-entry when switching to a larger interval.
  const midBar = !isSameBarFill && pos.openedAtMs > candle.timestampMs;
  const start = isSameBarFill || midBar ? pos.entryPrice : candle.open;
  const adverse = midBar ? candle.close : long ? candle.low : candle.high;
  const favorable = midBar ? candle.close : long ? candle.high : candle.low;
  const crossesLoss = (price: number, level: number) => long ? price <= level : price >= level;
  const crossesProfit = (price: number, level: number) => long ? price >= level : price <= level;
  const hitSL = slPrice != null && crossesLoss(adverse, slPrice);
  const hitTP = tpPrice != null && crossesProfit(favorable, tpPrice);
  const hitLiq = liqPrice > 0 && crossesLoss(adverse, liqPrice);

  // The opening print is known. A gap can skip the stop entirely, but
  // on a continuous move a protective stop is reached before liquidation.
  if (hitLiq && crossesLoss(start, liqPrice)) {
    return { closeReason: 'LIQUIDATION', exitPrice: start };
  }
  if (hitTP && crossesProfit(start, tpPrice)) {
    return { closeReason: 'TP', exitPrice: start };
  }
  if (hitLiq && (!hitSL || crossesLoss(slPrice, liqPrice))) {
    return { closeReason: 'LIQUIDATION', exitPrice: liqPrice };
  }
  if (hitSL) {
    return {
      closeReason: hitTP ? 'TP_SL_CONFLICT_SL' : 'SL',
      exitPrice: crossesLoss(start, slPrice) ? start : slPrice,
    };
  }
  // For an intrabar limit fill the favorable wick could have come first.
  if (hitTP && (!isSameBarFill || start === candle.open || crossesProfit(candle.close, tpPrice))) {
    return { closeReason: 'TP', exitPrice: tpPrice };
  }
  return null;
}

export function matchSimEventsForCandles({
  market,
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

  const sortedCandles =
    candles.length <= 1
      ? candles
      : [...candles].sort((a, b) => a.timestampMs - b.timestampMs);

  const activePending: SimOrder[] = pendingOrders.filter(
    (order) =>
      order.status === 'PENDING' &&
      order.market === market &&
      order.symbol === symbol
  );

  const activePositions: ActivePositionTrack[] = openPositions
    .filter(
      (pos) =>
        pos.status === 'OPEN' && pos.market === market && pos.symbol === symbol
    )
    .map((pos) => ({
      id: pos.id,
      side: pos.side,
      entryPrice: pos.entryPrice,
      liqPrice: pos.liqPrice,
      tpPrice: pos.tpPrice,
      slPrice: pos.slPrice,
      openedAtMs: pos.openedAtMs,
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

    // Step 1: Check PENDING limit orders created strictly before this bar closed
    // (createdAtMs < barCloseMs). An order created at the previous bar's close
    // (barOpenMs) or mid-bar during a partial higher-TF candle is evaluated;
    // an order created AFTER this bar closed (createdAtMs >= barCloseMs) is skipped.
    for (let i = activePending.length - 1; i >= 0; i -= 1) {
      const order = activePending[i];
      if (order.createdAtMs >= barCloseMs) continue;

      let fillPrice: number | null = null;
      if (order.createdAtMs > candle.timestampMs) {
        if (order.side === 'LONG' ? candle.close <= order.limitPrice : candle.close >= order.limitPrice) {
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
        message: `${symbol} 限价${sideLabel(order.side)}已成交 @ ${formatPrice(fillPrice)}`,
        timeMs: barCloseMs,
        eventType: 'FILL_ORDER',
        refId: order.id,
      });

      const syntheticPos: ActivePositionTrack = {
        id: `order:${order.id}`,
        orderId: order.id,
        side: order.side,
        entryPrice: fillPrice,
        liqPrice: computeIsolatedLiqPrice(order.side, fillPrice, order.leverage),
        tpPrice: order.tpPrice,
        slPrice: order.slPrice,
        openedAtMs: barCloseMs,
      };

      activePending.splice(i, 1);

      // Immediately check liquidation / SL / TP on the same candle
      const immediateExit = evaluatePositionExitOnCandle(
        syntheticPos,
        order.createdAtMs > candle.timestampMs
          ? { ...candle, open: fillPrice, high: candle.close, low: candle.close }
          : candle,
        true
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
