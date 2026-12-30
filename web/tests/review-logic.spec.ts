import { test, expect } from '@playwright/test';
import { MAX_ACTIVE_CANDLES, mergeCandleWindow, preserveCandleViewport } from '../src/chart/candle-retention';
import { buildTradeMarkers } from '../src/chart/system-marker';
import { filterVisibleCandles, getPrevCursorTimeMs, getNextCursorTimeMs } from '../src/features/replay/free-replay-logic';
import { reviewCardHtml } from '../src/chart/review-card';
import { compareReviewPeriods } from '../src/features/position-dashboard/period-comparison';
import { recordPerformance, performanceSamples } from '../src/ui/performance-records';
import { rememberCandleWindow, sliceCachedCandleWindow } from '../src/api/candle-window-cache';
import type { Candlestick } from '../src/domain/candle';
import type { ReviewPosition } from '../src/features/position-review/position-review-types';
import { tradeSetupDrawings, parseTradeSetupLink, readTradeSetupSearch, updateTradeLink } from '../src/features/review-workspace/trade-setup-link';
import { serializeDrawing } from '../src/features/drawings/drawing-engine';
import { bybitChartMarket, scaleCandlesForDisplay } from '../src/features/bitlang/bitlang-format';
import { formatPrice, pricePrecision } from '../src/chart/chart-price';
import { estimateReferenceOffset } from '../src/chart/useReferencePriceOffset';

const base = Date.UTC(2024, 0, 1);

test('JSON trade links validate nested fills, targets and selection before rendering', () => {
  const plan = { symbol: 'BTCUSDT', entryTime: base, entry: 100, tp: [101, 102],
    exits: [{ time: base + 1, price: 101 }, { time: base + 2, price: 102 }] };
  const query = (data: unknown) => new URLSearchParams({ tab: 'review', plan: JSON.stringify(data) });
  const parsed = parseTradeSetupLink(query(plan));
  expect(tradeSetupDrawings(parsed.setup!).map((item) => item.text)).toEqual(['入场', '止盈 1', '止盈 2']);
  for (const data of [[], null, [plan, {}], { ...plan, source: 'exness' }, { ...plan, mode: 'other' },
    { ...plan, exits: plan.exits.slice().reverse() }, { ...plan, exits: [{ time: base - 1, price: 1 }] },
    { ...plan, exits: [{ time: base, price: -1 }] }, { ...plan, exits: [null] }]) {
    expect(parseTradeSetupLink(query(data)).setup).toBeNull();
  }
  const search = updateTradeLink(query([plan, plan]).toString(), { interval: '60' });
  const next = updateTradeLink(search, { index: 2 });
  expect(parseTradeSetupLink(new URLSearchParams(next)).setup?.timeframe).toBe('5');
  expect(parseTradeSetupLink(new URLSearchParams(search)).setup?.timeframe).toBe('60');
});

test('CFD approval links decode Shanghai entry time and use millisecond drawing points', () => {
  const query = new URLSearchParams('tab=cfd&symbol=eurjpy&t=2026-11-23T06:25:00%2B08:00&side=空&entry=173.84&sl=174.114&tp=173.735&id=01');
  const now = Date.UTC(2026, 10, 30);
  const { setup, warning } = parseTradeSetupLink(query, now);
  expect(warning).toBeNull();
  expect(setup).toMatchObject({ symbol: 'EURJPY', timeframe: '5', entryTimeMs: 1795386300000, side: 'short', id: '01' });
  expect(tradeSetupDrawings(setup!).map(serializeDrawing)).toEqual([
    expect.objectContaining({ toolType: 'HorizontalLine', points: [{ timestamp: 1795386300000, price: 173.84 }],
      options: expect.objectContaining({ text: '入场', color: '#2563eb', locked: true }) }),
    expect.objectContaining({ options: expect.objectContaining({ text: '止损', color: '#ef4444' }) }),
    expect.objectContaining({ options: expect.objectContaining({ text: '止盈', color: '#16a34a' }) }),
  ]);
  query.set('videoId', 'video');
  expect(new URLSearchParams(readTradeSetupSearch(query)).has('videoId')).toBe(false);
  query.set('t', '1795386300000');
  expect(parseTradeSetupLink(query, now).setup).toEqual(setup);
});

test('CFD approval links reject invalid required fields and skip invalid optional levels', () => {
  const now = Date.UTC(2026, 10, 30);
  const input = (data: Record<string, string>) => new URLSearchParams({ tab: 'cfd', symbol: 'A', t: '1795386300000', ...data });
  for (const t of ['', '2026-11-23T06:25:00', '2026-02-30T06:25:00Z', '1795386300', '2099-01-01T00:00Z']) {
    expect(parseTradeSetupLink(input({ t }), now)).toMatchObject({ setup: null, warning: expect.stringContaining('入场时间无效') });
  }
  expect(parseTradeSetupLink(input({ symbol: 'A/B' }), now).warning).toContain('品种');
  expect(parseTradeSetupLink(input({ interval: '5m' }), now).warning).toContain('周期');
  const { setup, warning } = parseTradeSetupLink(input({ entry: 'Infinity', sl: '-1', tp: '', swing: '1.8e2', side: '多' }), now);
  expect(setup).toMatchObject({ symbol: 'A', prices: { swing: 180 }, side: 'long' });
  expect(warning).toContain('入场、止损');
  expect(tradeSetupDrawings(setup!).map((drawing) => drawing.text)).toEqual(['波段目标']);
  for (const params of [new URLSearchParams('tab=cfd'), input({ tab: 'learning' })]) {
    expect(parseTradeSetupLink(params, now)).toEqual({ setup: null, warning: null });
  }
});

test('Bybit approval links accept USDT perpetual codes and ignore plain review navigation', () => {
  const params = new URLSearchParams({ tab: 'review', symbol: 'ethusdt', t: String(base), entry: '100.5', side: 'long' });
  expect(parseTradeSetupLink(params)).toEqual({
    setup: { symbol: 'ETHUSDT', timeframe: '5', entryTimeMs: base, side: 'long', prices: { entry: 100.5 }, id: '' },
    warning: null,
  });
  expect(new URLSearchParams(readTradeSetupSearch(params)).get('tab')).toBe('review');
  params.set('symbol', 'BTCUSD');
  expect(parseTradeSetupLink(params).warning).toContain('Bybit USDT 永续合约');
  params.delete('t');
  expect(parseTradeSetupLink(params).setup).toBeNull();
  expect(readTradeSetupSearch(new URLSearchParams('tab=review&symbol=BTCUSDT'))).toBe('');
});

const bars = (from: number, count: number): Candlestick[] => Array.from({ length: count }, (_, index) => ({
  symbol: 'BTCUSDT', interval: '1', timestampMs: base + (from + index) * 60_000,
  open: 100, high: 102, low: 99, close: 101, volume: 10,
}));
const dailyBar = (symbol: string, timestampMs: number, close: number): Candlestick => ({
  symbol, interval: 'D', timestampMs, open: close, high: close + 1,
  low: close - 1, close, volume: 0,
});

function withFakeNow(run: (setNow: (timestampMs: number) => void) => void): void {
  const originalNow = Date.now;
  let nowMs = base;
  Date.now = () => nowMs;
  try {
    run((timestampMs) => { nowMs = timestampMs; });
  } finally {
    Date.now = originalNow;
  }
}

function cachedPositionWindow(symbol: string, venue: string, candleTimeMs: number) {
  return sliceCachedCandleWindow(
    'position', symbol, 'D', candleTimeMs, candleTimeMs + 86_400_000, 0, venue
  );
}

test('trade markers prioritize the selected trade and never snap missing events to a chart edge', () => {
  const candles = [...bars(0, 1), ...bars(2, 1)];
  const events = [-1, 1, 2, 60, 120, 180].map(seconds => ({
    key: seconds === 2 ? 'focus' : 'other', timeMs: base + seconds * 1000,
    side: 'buy' as const, price: 100, label: '开', shortLabel: '开',
  }));
  const build = (zoom: boolean) => buildTradeMarkers(events, new Set(['focus']), false, '1', candles, 2, zoom);
  const { markers, pricePoints } = build(false);
  expect(markers.map(m => m.time)).toEqual([base, base, base + 120_000]);
  expect(markers.map(m => m.text)).toEqual(['开 100.00', '', '']);
  expect(build(true).markers.map(m => m.text)).toEqual(['开 100.00', '开', '开']);
  expect(pricePoints.map(point => point.selected)).toEqual([false, true, false]);
});

test('150,000 bars of extension remain bounded and preserve fractional viewport timestamps', () => {
  let current = bars(0, MAX_ACTIVE_CANDLES);
  for (let end = MAX_ACTIVE_CANDLES; end < 150_000; end += 1000) {
    const previous = current;
    const range = { from: previous.length - 180.5, to: previous.length - 60.5 };
    current = mergeCandleWindow(previous, bars(end, 1000), 'after');
    expect(current.length).toBe(MAX_ACTIVE_CANDLES);
    const kept = preserveCandleViewport(previous, current, range);
    expect(current[Math.floor(kept.from)].timestampMs).toBe(previous[Math.floor(range.from)].timestampMs);
    expect(kept.to - kept.from).toBe(range.to - range.from);
    expect(kept.from % 1).toBe(range.from % 1);
  }
});

test('prepend at capacity preserves visible bars and replaces overlapping revised candles', () => {
  const previous = bars(1000, MAX_ACTIVE_CANDLES);
  const revised = { ...previous[0], close: 100.5 };
  const next = mergeCandleWindow(previous, [...bars(0, 1000), revised], 'before');
  const kept = preserveCandleViewport(previous, next, { from: 100.25, to: 220.25 });
  expect(next.length).toBe(MAX_ACTIVE_CANDLES);
  expect(next[1000].close).toBe(100.5);
  expect(next[Math.floor(kept.from)].timestampMs).toBe(previous[100].timestampMs);
});

test('replay trim retains cursor, hides future OHLC and rewind recovers previous candle', () => {
  const cursor = base + 11_950 * 60_000;
  const retained = mergeCandleWindow(bars(0, 12_000), bars(12_000, 1000), 'after', cursor);
  expect(retained.length).toBe(MAX_ACTIVE_CANDLES);
  const visible = filterVisibleCandles(retained, cursor, '1');
  expect(visible.at(-1)!.timestampMs + 60_000).toBe(cursor);
  expect(visible.every((bar) => bar.timestampMs + 60_000 <= cursor)).toBe(true);
  const edge = retained[0].timestampMs + 60_000;
  const reloaded = mergeCandleWindow(retained, bars((edge - base) / 60_000 - 1001, 1000), 'before', edge);
  expect(getPrevCursorTimeMs(reloaded, edge, base, '1')).toBe(edge - 60_000);
});

test('CFD next cursor follows actual candles across a weekend', () => {
  const friday = bars(0, 1)[0];
  const monday = { ...friday, timestampMs: friday.timestampMs + 3 * 86_400_000 };
  expect(getNextCursorTimeMs([friday, monday], friday.timestampMs + 60_000, '1')).toBe(monday.timestampMs + 60_000);
});

test('Gate CFD position daily shards expire after 30 seconds for both CFD venue scopes', () => {
  withFakeNow((setNow) => {
    const start = base + 12 * 60 * 60_000;
    const candleTimeMs = base;
    for (const [symbol, venue] of [
      ['TTL-GATE-CFD', 'gate-cfd'],
      ['TTL-EXNESS-REFERENCE', 'gate-cfd:exness-reference'],
    ]) {
      setNow(start);
      rememberCandleWindow('position', symbol, 'D', [dailyBar(symbol, candleTimeMs, 10)], venue);
      expect(cachedPositionWindow(symbol, venue, candleTimeMs)).not.toBeNull();
      setNow(start + 29_999);
      expect(cachedPositionWindow(symbol, venue, candleTimeMs)).not.toBeNull();
      setNow(start + 30_000);
      expect(cachedPositionWindow(symbol, venue, candleTimeMs)).toBeNull();
    }
  });
});

test('merging a fresh CFD candle does not extend an older shard lifetime', () => {
  withFakeNow((setNow) => {
    const start = base + 2 * 86_400_000;
    const symbol = 'TTL-MERGE-CFD';
    const candleTimeMs = base;
    setNow(start);
    rememberCandleWindow('position', symbol, 'D', [dailyBar(symbol, candleTimeMs, 10)], 'gate-cfd');

    setNow(start + 25_000);
    rememberCandleWindow('position', symbol, 'D', [dailyBar(symbol, candleTimeMs, 11)], 'gate-cfd');
    expect(cachedPositionWindow(symbol, 'gate-cfd', candleTimeMs)?.candles[0].close).toBe(11);

    setNow(start + 30_000);
    expect(cachedPositionWindow(symbol, 'gate-cfd', candleTimeMs)).toBeNull();
  });
});

test('short-lived CFD position expiry remains isolated from other candle venues', () => {
  withFakeNow((setNow) => {
    const start = base + 3 * 86_400_000;
    const symbol = 'TTL-VENUE-ISOLATION';
    const candleTimeMs = base;
    setNow(start);
    rememberCandleWindow('position', symbol, 'D', [dailyBar(symbol, candleTimeMs, 10)], 'gate-cfd');
    rememberCandleWindow('position', symbol, 'D', [dailyBar(symbol, candleTimeMs, 20)], 'gate');
    expect(cachedPositionWindow(symbol, 'gate-cfd', candleTimeMs)?.candles[0].close).toBe(10);
    expect(cachedPositionWindow(symbol, 'gate', candleTimeMs)?.candles[0].close).toBe(20);

    setNow(start + 30_000);
    expect(cachedPositionWindow(symbol, 'gate-cfd', candleTimeMs)).toBeNull();
    expect(cachedPositionWindow(symbol, 'gate', candleTimeMs)?.candles[0].close).toBe(20);
  });
});

test('exported review card escapes notes, tags and source text and rejects remote images', () => {
  const card = { title: '<script>x</script>', details: ['<b>'], note: '</pre><script>bad()</script>', tags: ['<img onerror=x>'] };
  const html = reviewCardHtml(card, 'data:image/png;base64,AAAA');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;');
  expect(() => reviewCardHtml(card, 'https://example.com/image.png')).toThrow();
});

test('period comparison separates adjacent windows and excludes open/future positions', () => {
  const day = 86_400_000;
  const make = (days: number, pnl: number, status = 'closed') => ({ status, entryTimeMs: base + days * day,
    exitTimeMs: base + days * day, netPnl: pnl, side: 'long' }) as ReviewPosition;
  const result = compareReviewPeriods([make(29, 10), make(20, -5), make(31, 100), make(29, 50, 'open')], base + 30 * day, 7);
  expect(result.current.totalPnl).toBe(10);
  expect(result.previous.totalPnl).toBe(-5);
  expect(result.current.closedCount).toBe(1);
});

test('performance ring bounds samples and callers cannot mutate the retained records', () => {
  for (let index = 0; index < 300; index++) recordPerformance({ operation: 'test', durationMs: index });
  const snapshot = performanceSamples();
  expect(snapshot.length).toBe(200);
  snapshot[0].durationMs = -1;
  expect(performanceSamples()[0].durationMs).toBe(100);
});

test('bitlang chart market aliases map multiplier and renamed Bybit perpetuals accurately', () => {
  expect(bybitChartMarket('PEPE-USDT-SWAP')).toEqual({ symbol: '1000PEPEUSDT', priceDivisor: 1000, aliased: true });
  expect(bybitChartMarket('FLOKI-USDT-SWAP')).toEqual({ symbol: '1000FLOKIUSDT', priceDivisor: 1000, aliased: true });
  expect(bybitChartMarket('LUNC-USDT-SWAP')).toEqual({ symbol: '1000LUNCUSDT', priceDivisor: 1000, aliased: true });
  expect(bybitChartMarket('SHIB-USDT-SWAP')).toEqual({ symbol: 'SHIB1000USDT', priceDivisor: 1000, aliased: true });
  expect(bybitChartMarket('TURBO-USDT-SWAP')).toEqual({ symbol: '1000TURBOUSDT', priceDivisor: 1000, aliased: true });
  expect(bybitChartMarket('SATS-USDT-SWAP')).toEqual({ symbol: '10000SATSUSDT', priceDivisor: 10000, aliased: true });
  expect(bybitChartMarket('LUNA-USDT-SWAP')).toEqual({ symbol: 'LUNA2USDT', priceDivisor: 1, aliased: true });
  expect(bybitChartMarket('OP-USDT-SWAP')).toEqual({ symbol: 'OPUSDT', priceDivisor: 1, aliased: false });
  expect(bybitChartMarket('BTC-USDT-SWAP')).toEqual({ symbol: 'BTCUSDT', priceDivisor: 1, aliased: false });

  const raw: Candlestick[] = [{
    symbol: '10000SATSUSDT', interval: '1', timestampMs: base,
    open: 0.0083, high: 0.0085, low: 0.0081, close: 0.0083, volume: 100,
  }];
  const unchanged = scaleCandlesForDisplay(raw, 1);
  expect(unchanged).toBe(raw);
  const scaled = scaleCandlesForDisplay(raw, 10000);
  expect(scaled[0].open).toBeCloseTo(0.00000083, 12);
  expect(scaled[0].volume).toBe(1_000_000);
  const est = estimateReferenceOffset([{ timeMs: base, price: 0.00000082 }], scaled);
  expect(est.minutes).toBe(1);
  expect(est.offset).toBeCloseTo(-0.00000001, 12);
  expect(est.precision).toBe(10);
});

test('ultra-low price precision and short Bybit perpetual codes are supported', () => {
  expect(pricePrecision([0.0000008328, 0.0000009282])).toBe(10);
  expect(formatPrice(0.0000008328, 10)).toBe('0.0000008328');
  expect(formatPrice(0.0000009282, 10)).toBe('0.0000009282');
  expect(pricePrecision([0.01421, 0.01436])).toBeLessThanOrEqual(6);

  for (const symbol of ['OPUSDT', 'WUSDT', 'IDUSDT', 'ARUSDT']) {
    const params = new URLSearchParams({ tab: 'review', symbol, t: String(base), entry: '1.5' });
    expect(parseTradeSetupLink(params).setup?.symbol).toBe(symbol);
  }
});
