import { fetchLaterCandles as fetchBybit } from '@/api/market-api';
import { fetchLaterCandles as fetchCfd, verifyCfdGap } from '@/api/cfd-api';
import { timeframeMs } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { normalizeSimQuoteSource } from './sim-math';
import { matchSimEventsForCandles, type MatchSimEventsParams, type MatchSimEventsResult } from './sim-matcher';
import type { SimQuoteSource, SimSettleEvent } from './sim-types';

type LoadDetail = (
  parent: Candlestick, interval: '1' | '60', source: SimQuoteSource, signal: AbortSignal
) => Promise<Candlestick[]>;

const loadDetail: LoadDetail = async (parent, interval, source, signal) => {
  const { symbol, timestampMs: start } = parent;
  const end = start + timeframeMs(parent.interval);
  const step = timeframeMs(interval);
  const count = (end - start) / step;
  // Bybit's inclusive cutoff is an open time. CFD's cutoff is a close time.
  const batch = source === 'bybit'
    ? await fetchBybit(symbol, interval, start - 1, Math.max(count, 100), end - step, signal)
    : await fetchCfd(symbol, interval, start - 1, count, end, signal, source);
  if (batch.truncated || batch.warning) return [];
  return batch.candles;
};

async function matchesParent(
  parent: Candlestick, bars: Candlestick[], interval: '1' | '60', source: SimQuoteSource, signal: AbortSignal
) {
  const step = timeframeMs(interval);
  const end = parent.timestampMs + timeframeMs(parent.interval);
  if (bars[0]?.timestampMs !== parent.timestampMs || bars.at(-1)?.timestampMs !== end - step) return false;
  let next = parent.timestampMs;
  let high = -Infinity;
  let low = Infinity;
  for (const bar of bars) {
    if (bar.symbol !== parent.symbol || bar.interval !== interval || bar.timestampMs < next ||
        (bar.timestampMs - next) % step !== 0 ||
        !(bar.low > 0 && bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close))) return false;
    if (bar.timestampMs > next) {
      if (source === 'bybit') return false;
      // Only accept internal CFD session breaks explicitly confirmed by the provider.
      const missing = await verifyCfdGap(parent.symbol, interval, next - step, bar.timestampMs, signal, source);
      if (missing.length) return false;
    }
    high = Math.max(high, bar.high);
    low = Math.min(low, bar.low);
    next = bar.timestampMs + step;
  }
  return bars[0].open === parent.open && high === parent.high && low === parent.low &&
    bars[bars.length - 1].close === parent.close;
}

function key(event: SimSettleEvent) {
  return event.type === 'FILL_ORDER' || event.orderId ? 'order:' + event.orderId : 'position:' + event.positionId;
}

function paired({ events, notifications }: MatchSimEventsResult) {
  return events.map((event, i) => ({ event, notice: notifications[i] }));
}

// Replace only the ambiguous instrument's affected orders/positions. Replay
// the fill too: a wick before a stop entry cannot close the future position.
export async function resolveSimConflicts(
  params: MatchSimEventsParams, coarse: MatchSimEventsResult, signal: AbortSignal,
  load: LoadDetail = loadDetail
): Promise<MatchSimEventsResult> {
  const targets = new Set(coarse.events.filter(e =>
    e.type === 'CLOSE_POSITION' && e.closeReason === 'TP_SL_CONFLICT_SL').map(key));
  if (!targets.size) return coarse;
  const source = normalizeSimQuoteSource(params.market, params.quoteSource);
  const original = paired(coarse);
  const order = new Map(original.map(({ event }, i) => [key(event) + event.type, i]));
  const result = original.filter(({ event }) => !targets.has(key(event)));
  const cache = new Map<Candlestick, Candlestick[]>();
  const candles = params.candles.filter(bar => bar.symbol === params.symbol &&
    (!params.timeframe || bar.interval === params.timeframe));
  for (const target of targets) {
    let matches = original.filter(({ event }) => key(event) === target);
    let bars = candles;
    let detail = '';
    while (true) {
      const conflict = matches.find(({ notice }) => notice.closeReason === 'TP_SL_CONFLICT_SL');
      if (!conflict) break;
      const parent = bars.find(b => b.timestampMs + timeframeMs(b.interval) === conflict.event.timeMs);
      if (!parent || parent.interval === '1') {
        detail = '1 分钟内仍双触';
        break;
      }
      const interval = parent.interval === 'W' || parent.interval === 'D' ? '60' : '1';
      let children = cache.get(parent);
      if (!children) {
        try {
          children = signal.aborted ? [] : await load(parent, interval, source, signal);
          if (!await matchesParent(parent, children, interval, source, signal)) children = [];
        } catch {
          children = [];
        }
        if (signal.aborted) {
          detail = '小周期行情查询超时';
          break;
        }
        cache.set(parent, children);
      }
      if (!children.length) {
        detail = '小周期行情缺失或与原 K 线不符';
        break;
      }
      detail = '按 ' + interval + ' 分钟行情还原';
      bars = bars.flatMap(b => b === parent ? children : [b]);
      matches = paired(matchSimEventsForCandles({
        ...params, timeframe: undefined, intervalMs: undefined, candles: bars,
        openPositions: params.openPositions.filter(p => 'position:' + p.id === target),
        pendingOrders: params.pendingOrders.filter(o => 'order:' + o.id === target),
      }));
    }
    const last = matches.at(-1);
    if (last) last.notice = { ...last.notice, message: last.notice.message + '（' + detail + '）' };
    result.push(...matches);
  }
  // Keep the original fill/close order for equal timestamps, including fallback.
  const rank = (event: SimSettleEvent) => order.get(key(event) + event.type) ?? original.length;
  result.sort((a, b) => a.event.timeMs - b.event.timeMs || rank(a.event) - rank(b.event));
  return { events: result.map(p => p.event), notifications: result.map(p => p.notice) };
}
