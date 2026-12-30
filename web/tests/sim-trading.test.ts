import { test, expect } from '@playwright/test';
import type { Candlestick } from '../src/domain/candle';
import type {
  SimAccount,
  SimEquityPoint,
  SimOrder,
  SimPosition,
  SimStateResponse,
} from '../src/features/sim-trading/sim-types';
import {
  buildSimChartOverlay,
  computeAccountMetrics,
  computeBreakevenPrice,
  computeClosedStats,
  computeIsolatedLiqPrice,
  computeOrderPreview,
  computePositionRMultiple,
  computePositionRoePct,
  computeSizingFromRisk,
  computeUnrealizedPnl,
  countSignificantDecimals,
  evaluatePositionBreakeven,
  formatSimPrice,
  formatSimUsdt,
  normalizeSimQuoteSource,
  simMarkKey,
  toFixedPriceStr,
} from '../src/features/sim-trading/sim-math';
import {
  advanceScopeSettlementCursor,
  getLastPartialCloseTimes,
  lastScopeSettlement,
  matchSimEventsForCandles,
} from '../src/features/sim-trading/sim-matcher';
import {
  modifySimOrder,
  modifySimPosition,
  placeSimOrder,
} from '../src/api/sim-trading-api';
import { clearStoredSimSessionState } from '../src/features/sim-trading/useSimTrading';
import { resolveSimConflicts } from '../src/features/sim-trading/sim-intrabar';
import { curvePeakAt, curveSampleIndices, statsWithLiveEquity, updateSimHistory } from '../src/features/sim-trading/sim-history';
import { roundPrice } from '../src/chart/sim-overlay-helpers';

const BASE_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const BAR_MS = 5 * 60_000;

function makeCandle(
  index: number,
  ohlc: { open: number; high: number; low: number; close: number },
  symbol = 'BTCUSDT'
): Candlestick {
  return {
    symbol,
    interval: '5',
    timestampMs: BASE_MS + index * BAR_MS,
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume: 100,
  };
}

function makeAccount(overrides: Partial<SimAccount> = {}): SimAccount {
  return {
    id: 'default',
    initialBalance: 10000,
    balance: 10000,
    feeMaker: 0.0002,
    feeTaker: 0.00055,
    defaultLeverage: 10,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makePosition(overrides: Partial<SimPosition> = {}): SimPosition {
  return {
    id: 'pos-1',
    accountId: 'default',
    market: 'perpetual',
    symbol: 'BTCUSDT',
    side: 'LONG',
    status: 'OPEN',
    leverage: 10,
    margin: 1000,
    initialMargin: 1000,
    quantity: 0.1,
    initialQuantity: 0.1,
    entryPrice: 100000,
    exitPrice: null,
    tpPrice: null,
    slPrice: null,
    liqPrice: computeIsolatedLiqPrice('LONG', 100000, 10),
    openFee: 5.5,
    closeFee: 0,
    realizedPnl: -5.5,
    riskAmount: null,
    closeReason: null,
    note: '',
    openedAtMs: BASE_MS,
    closedAtMs: null,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeOrder(overrides: Partial<SimOrder> = {}): SimOrder {
  return {
    id: 'ord-1',
    accountId: 'default',
    market: 'perpetual',
    symbol: 'BTCUSDT',
    side: 'LONG',
    orderType: 'LIMIT',
    status: 'PENDING',
    limitPrice: 98000,
    leverage: 10,
    margin: 500,
    quantity: 5000 / 98000,
    tpPrice: null,
    slPrice: null,
    riskAmount: null,
    createdAtMs: BASE_MS,
    filledAtMs: null,
    cancelledAtMs: null,
    positionId: null,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeEquityPoint(id: number, timeMs: number, equity: number): SimEquityPoint {
  return {
    id,
    accountId: 'default',
    timeMs,
    balance: equity,
    equity,
    eventType: id === 1 ? 'INIT' : 'CLOSE',
    refId: null,
    createdAt: '2025-01-01T00:00:00Z',
  };
}

test('computeIsolatedLiqPrice matches isolated margin formula for LONG and SHORT', () => {
  expect(computeIsolatedLiqPrice('LONG', 100000, 10)).toBeCloseTo(90500, 6);
  expect(computeIsolatedLiqPrice('SHORT', 100000, 10)).toBeCloseTo(109500, 6);
  expect(computeIsolatedLiqPrice('LONG', 2000, 20, 0.005)).toBeCloseTo(1910, 6);
  expect(computeIsolatedLiqPrice('SHORT', 2000, 20, 0.005)).toBeCloseTo(2090, 6);
  expect(computeIsolatedLiqPrice('LONG', 100, 1, 0.005)).toBeCloseTo(0.5, 6);
  expect(computeIsolatedLiqPrice('LONG', 0, 10)).toBe(0);
  expect(computeIsolatedLiqPrice('SHORT', 100, -5)).toBe(0);
});

test('computeUnrealizedPnl, ROE%, and R-multiple cover open and closed positions', () => {
  const longPos = makePosition({
    side: 'LONG',
    entryPrice: 100,
    quantity: 2,
    initialQuantity: 2,
    margin: 20,
    slPrice: 95,
  });
  expect(computeUnrealizedPnl(longPos, 110)).toBeCloseTo(20, 6);
  expect(computePositionRoePct(longPos, 110)).toBeCloseTo(100, 6);
  expect(computePositionRMultiple(longPos, 110)).toBeCloseTo(2, 6);

  const shortPos = makePosition({
    side: 'SHORT',
    entryPrice: 100,
    quantity: 2,
    initialQuantity: 2,
    margin: 40,
    slPrice: 105,
  });
  expect(computeUnrealizedPnl(shortPos, 90)).toBeCloseTo(20, 6);
  expect(computePositionRoePct(shortPos, 90)).toBeCloseTo(50, 6);
  expect(computePositionRMultiple(shortPos, 95)).toBeCloseTo(1, 6);

  const closedWithRisk = makePosition({
    status: 'CLOSED',
    riskAmount: 50,
    realizedPnl: 125,
    exitPrice: 112.5,
  });
  expect(computePositionRMultiple(closedWithRisk)).toBeCloseTo(2.5, 6);

  const noRiskPos = makePosition({ slPrice: null, riskAmount: null });
  expect(computePositionRMultiple(noRiskPos, 105)).toBeNull();

  // Partial-close OPEN position with riskAmount === null must divide total PnL
  // (unrealized + realizedPnl) by initial risk (initialQuantity * |entry - sl|), not remaining quantity!
  const partialOpenPos = makePosition({
    status: 'OPEN',
    side: 'LONG',
    entryPrice: 100,
    slPrice: 95,
    initialQuantity: 2,
    quantity: 1, // 50% already closed
    realizedPnl: 10, // locked +10 U on closed half
    riskAmount: null,
  });
  // Remaining 1 unit at 105 => +5 U unrealized; total PnL = 15 U; initial risk = |100-95| * 2 = 10 U => 1.5R (not 3R!)
  expect(computePositionRMultiple(partialOpenPos, 105)).toBeCloseTo(1.5, 6);
});

test('computeSizingFromRisk and computeOrderPreview handle margin mode, risk mode, and validation', () => {
  const sized = computeSizingFromRisk({
    riskAmount: 100,
    entryPrice: 50000,
    slPrice: 49000,
    leverage: 10,
  });
  expect(sized.quantity).toBeCloseTo(0.1, 8);
  expect(sized.notional).toBeCloseTo(5000, 6);
  expect(sized.margin).toBeCloseTo(500, 6);

  const marginPreview = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    margin: 200,
    slPrice: 95,
    tpPrice: 115,
    feeRate: 0.00055,
    availableBalance: 1000,
  });
  expect(marginPreview.valid).toBe(true);
  expect(marginPreview.notional).toBeCloseTo(2000, 6);
  expect(marginPreview.quantity).toBeCloseTo(20, 6);
  expect(marginPreview.openFee).toBeCloseTo(1.1, 6);
  expect(marginPreview.liqPrice).toBeCloseTo(90.5, 6);
  expect(marginPreview.estimatedLoss).toBeCloseTo(100, 6);
  expect(marginPreview.estimatedProfit).toBeCloseTo(300, 6);
  expect(marginPreview.rrRatio).toBeCloseTo(3, 6);

  const riskPreview = computeOrderPreview({
    side: 'SHORT',
    entryPrice: 100,
    leverage: 5,
    riskAmount: 50,
    slPrice: 102,
    tpPrice: 94,
    feeRate: 0.0002,
    availableBalance: 1000,
  });
  expect(riskPreview.valid).toBe(true);
  expect(riskPreview.quantity).toBeCloseTo(25, 6);
  expect(riskPreview.notional).toBeCloseTo(2500, 6);
  expect(riskPreview.margin).toBeCloseTo(500, 6);
  expect(riskPreview.rrRatio).toBeCloseTo(3, 6);

  for (const side of ['LONG', 'SHORT'] as const) {
    const slPrice = side === 'LONG' ? 98 : 102;
    const net = computeOrderPreview({
      side, entryPrice: 100, leverage: 10, riskAmount: 50, slPrice,
      tpPrice: side === 'LONG' ? 106 : 94, feeRate: 0.0002, closeFeeRate: 0.00055,
    });
    expect(net.valid).toBe(true);
    expect(net.quantity * 2 + net.openFee + net.quantity * slPrice * 0.00055).toBeCloseTo(50, 8);
    expect(net.estimatedLoss).toBeCloseTo(50, 8);
    expect(net.rrRatio).toBeLessThan(3);
    expect(computeOrderPreview({
      side, entryPrice: 100, leverage: 50, riskAmount: 50, slPrice, feeRate: 0,
    }).error).toContain('强平');
  }

  const missingSlRisk = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    riskAmount: 50,
    feeRate: 0.00055,
  });
  expect(missingSlRisk.valid).toBe(false);
  expect(missingSlRisk.error).toContain('止损');

  const wrongSideSl = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    margin: 100,
    slPrice: 105,
    feeRate: 0.00055,
  });
  expect(wrongSideSl.valid).toBe(false);

  const insufficientMargin = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    margin: 500,
    feeRate: 0.00055,
    availableBalance: 400,
  });
  expect(insufficientMargin.valid).toBe(false);
  expect(insufficientMargin.notional).toBeCloseTo(5000, 6);
});

test('incremental totals handle partial fills, out-of-order closes, transient drawdowns and reset', () => {
  const closed: SimPosition[] = [];
  const points = [makeEquityPoint(1, BASE_MS, 10000)];
  let history = updateSimHistory(closed, 10000, points.slice());
  for (let i = 1; i <= 80; i++) {
    const pnl = (i % 3 - 1) * 50;
    const pos = makePosition({ id: String(i), status: 'CLOSED', realizedPnl: pnl, closeFee: 1 });
    const partial = i % 5 === 0;
    if (!partial) closed.splice(i % 7 ? 0 : closed.length, 0, pos);
    const point = makeEquityPoint(i + 1, BASE_MS - i * BAR_MS, 10000 + (i % 8) * 100);
    points.push({ ...point, eventType: partial ? 'PARTIAL_CLOSE' : 'MANUAL', refId: pos.id });
    history = updateSimHistory(closed.slice(), 10000, points.slice(), history);
    for (const live of [7000, 15000, 10600]) {
      expect(statsWithLiveEquity(history, live)).toEqual(computeClosedStats(closed, 10000, points, live));
    }
  }
  expect(history.totals.tradeCount).toBe(64);
  expect(statsWithLiveEquity(history, 10600).maxDrawdownAmount).toBe(700);
  const fresh = updateSimHistory([], 10000, [makeEquityPoint(999, BASE_MS, 10000)], history);
  expect(statsWithLiveEquity(fresh)).toMatchObject({ tradeCount: 0, maxDrawdownAmount: 0, totalFees: 0 });
});

test('large curves retain extrema, exact tooltip peaks and bounded SVG samples across appends', () => {
  const points = Array.from({ length: 150_000 }, (_, i) =>
    makeEquityPoint(i + 1, BASE_MS + i, i === 131072 ? 20000 : i === 131073 ? 4000 : 10000));
  const first = updateSimHistory([], 10000, points.slice(0, 131072));
  const next = updateSimHistory([], 10000, points, first);
  const index = next.curve;
  expect(first.curve.maxDrawdownAmount).toBe(0);
  expect(index.maxDrawdownPct).toBe(80);
  expect(index.maxDrawdownAmount).toBe(16000);
  expect(curvePeakAt(index, 131071)).toBe(10000);
  expect(curvePeakAt(index, 131073)).toBe(20000);
  expect(curvePeakAt(index, 149999)).toBe(20000);
  const samples = curveSampleIndices(index, 600);
  expect(samples.length).toBeLessThanOrEqual(1202);
  expect(samples).toEqual([...samples].sort((a, b) => a - b));
  expect(samples).toEqual(expect.arrayContaining([0, 131072, 131073, 149999]));
  expect(updateSimHistory([], 10000, points.slice(), next).curve).toBe(index);
});

test('computeClosedStats and computeAccountMetrics aggregate across Perpetual and CFD markets', () => {
  const closedPositions = [
    makePosition({
      id: 'c1',
      status: 'CLOSED',
      realizedPnl: 300,
      openFee: 5,
      closeFee: 5,
      closedAtMs: BASE_MS + BAR_MS,
    }),
    makePosition({
      id: 'c2',
      market: 'cfd',
      symbol: 'XAUUSD',
      status: 'CLOSED',
      realizedPnl: -100,
      openFee: 2,
      closeFee: 2,
      closedAtMs: BASE_MS + 2 * BAR_MS,
    }),
    makePosition({
      id: 'c3',
      status: 'CLOSED',
      realizedPnl: 200,
      openFee: 3,
      closeFee: 3,
      closedAtMs: BASE_MS + 3 * BAR_MS,
    }),
  ];
  const equityCurve = [
    makeEquityPoint(1, BASE_MS, 10000),
    makeEquityPoint(2, BASE_MS + BAR_MS, 10300),
    makeEquityPoint(3, BASE_MS + 2 * BAR_MS, 10200),
    makeEquityPoint(4, BASE_MS + 3 * BAR_MS, 10400),
  ];

  const stats = computeClosedStats(closedPositions, 10000, equityCurve);
  expect(stats.tradeCount).toBe(3);
  expect(stats.winCount).toBe(2);
  expect(stats.lossCount).toBe(1);
  expect(stats.winRatePct).toBeCloseTo((2 / 3) * 100, 6);
  expect(stats.profitFactor).toBeCloseTo(5, 6);
  expect(stats.avgWin).toBeCloseTo(250, 6);
  expect(stats.avgLoss).toBeCloseTo(100, 6);
  expect(stats.maxDrawdownAmount).toBeCloseTo(100, 6);
  expect(stats.maxDrawdownPct).toBeCloseTo((100 / 10300) * 100, 6);
  expect(stats.totalFees).toBeCloseTo(20, 6);

  const state: SimStateResponse = {
    account: makeAccount({ balance: 10400 }),
    openPositions: [
      makePosition({
        id: 'o1',
        market: 'perpetual',
        symbol: 'BTCUSDT',
        side: 'LONG',
        margin: 1000,
        entryPrice: 100000,
        quantity: 0.1,
        openFee: 5.5,
      }),
      makePosition({
        id: 'o2',
        market: 'cfd',
        symbol: 'XAUUSD',
        side: 'SHORT',
        margin: 500,
        entryPrice: 2600,
        quantity: 2,
        openFee: 1.5,
      }),
    ],
    closedPositions,
    pendingOrders: [makeOrder({ margin: 300 })],
    equityCurve,
    savedRecords: [],
  };

  // Missing marks are flagged and excluded from the unrealized PnL.
  // Pending order margin = 300, lev = 10, feeMaker = 0.0002 => maker fee reserve = 0.6 U
  const metrics = computeAccountMetrics(state, {
    [simMarkKey('perpetual', 'BTCUSDT')]: 102000,
  });
  expect(metrics.usedMargin).toBe(1500);
  expect(metrics.unpricedSymbols).toEqual(['XAUUSD']);
  expect(computeAccountMetrics(state, {
    'perpetual:BTCUSDT': 95000, 'cfd:XAUUSD': 2600,
  }).maxDrawdownAmount).toBeCloseTo(500);
  expect(metrics.pendingMargin).toBe(300);
  expect(metrics.availableBalance).toBeCloseTo(10400 - 1500 - 300 - 0.6, 6);
  expect(metrics.unrealizedPnl).toBeCloseTo(200, 6);
  expect(metrics.equity).toBeCloseTo(10600, 6);
  expect(metrics.totalPnl).toBeCloseTo(600, 6);
  expect(metrics.returnPct).toBeCloseTo(6, 6);
  expect(metrics.totalFees).toBeCloseTo(27, 6);

  // Zero-loss profitFactor should be null (JSON-safe)
  const noLossStats = computeClosedStats([closedPositions[0]], 10000, equityCurve.slice(0, 2));
  expect(noLossStats.profitFactor).toBeNull();
});

const dualBar = makeCandle(0, { open: 100, high: 105, low: 95, close: 100 });
const dualLong = makePosition({ entryPrice: 100, slPrice: 96, tpPrice: 104, liqPrice: 90 });
const dualParams = {
  market: 'perpetual' as const, symbol: 'BTCUSDT', candles: [dualBar],
  openPositions: [dualLong], pendingOrders: [] as SimOrder[],
};
function minutesFor(parent: Candlestick, count: number, firstHigh: number, firstLow: number): Candlestick[] {
  return Array.from({ length: count }, (_, i) => ({
    ...parent, interval: '1', timestampMs: parent.timestampMs + i * 60_000,
    high: i === firstHigh ? parent.high : 100, low: i === firstLow ? parent.low : 100,
  }));
}
function resolveBars(params: Parameters<typeof matchSimEventsForCandles>[0], load: NonNullable<Parameters<typeof resolveSimConflicts>[3]>) {
  return resolveSimConflicts(params, matchSimEventsForCandles(params), new AbortController().signal, load);
}

test('one minute request resolves opposite sides, preserves unrelated exits and never queries single hits', async () => {
  let calls = 0;
  const short = makePosition({ id: 'short', side: 'SHORT', entryPrice: 100, slPrice: 104, tpPrice: 96, liqPrice: 110 });
  const other = { ...dualLong, id: 'other', tpPrice: null };
  for (const profitFirst of [true, false]) {
    const result = await resolveBars({ ...dualParams, openPositions: [dualLong, short, other] }, async bar => {
      calls++;
      return minutesFor(bar, 5, profitFirst ? 1 : 3, profitFirst ? 3 : 1);
    });
    expect(result.events).toMatchObject([
      { positionId: 'short', closeReason: profitFirst ? 'SL' : 'TP', timeMs: BASE_MS + 120_000 },
      { positionId: dualLong.id, closeReason: profitFirst ? 'TP' : 'SL', timeMs: BASE_MS + 120_000 },
      { positionId: 'other', closeReason: 'SL', timeMs: BASE_MS + BAR_MS },
    ]);
  }
  await resolveBars({ ...dualParams, openPositions: [other] }, async () => { calls++; return []; });
  expect(calls).toBe(2);
});

test('higher timeframe conflicts drill down only inside the ambiguous hour and keep CFD source', async () => {
  for (const quoteSource of ['gate', 'exness'] as const) {
    const day: Candlestick = { ...dualBar, interval: 'D', symbol: 'XAUUSD' };
    const calls: unknown[] = [];
    const result = await resolveBars({
      market: 'cfd', quoteSource, symbol: day.symbol, timeframe: 'D', candles: [day],
      openPositions: [{ ...dualLong, market: 'cfd', quoteSource, symbol: day.symbol }], pendingOrders: [],
    }, async (parent, interval, source) => {
      calls.push([parent.timestampMs, interval, source]);
      if (interval === '1') return minutesFor(parent, 60, 2, 50);
      return Array.from({ length: 24 }, (_, i) => ({
        ...parent, interval, timestampMs: BASE_MS + i * 3600_000,
        high: i === 8 ? 105 : 100, low: i === 8 ? 95 : 100,
      }));
    });
    expect(calls).toEqual([[BASE_MS, '60', quoteSource], [BASE_MS + 8 * 3600_000, '1', quoteSource]]);
    expect(result.events).toMatchObject([{ closeReason: 'TP', timeMs: BASE_MS + 8 * 3600_000 + 180_000 }]);
  }
});

test('breakout order ignores pre-entry low and keeps the fill before its exit', async () => {
  const order = makeOrder({ orderType: 'STOP', limitPrice: 102, slPrice: 96, tpPrice: 104 });
  const result = await resolveBars({ ...dualParams, openPositions: [], pendingOrders: [order] },
    async bar => minutesFor(bar, 5, 3, 0));
  expect(result.events).toMatchObject([
    { type: 'FILL_ORDER', timeMs: BASE_MS + 240_000, fillPrice: 102 },
    { type: 'CLOSE_POSITION', timeMs: BASE_MS + 240_000, closeReason: 'TP', exitPrice: 104 },
  ]);
});

test('missing, stale, future or still ambiguous minute bars retain a conservative stop', async () => {
  const bars = minutesFor(dualBar, 5, 0, 4);
  for (const load of [
    async () => { throw new Error('offline'); },
    async () => bars.filter((_, i) => i !== 1),
    async () => bars.map(b => ({ ...b, symbol: 'ETHUSDT' })),
    async () => bars.map(b => ({ ...b, high: 106 })),
    async () => bars.concat({ ...bars[0], timestampMs: BASE_MS + BAR_MS }),
    async () => minutesFor(dualBar, 5, 1, 1),
  ]) {
    const result = await resolveBars(dualParams, load);
    expect(result.events).toMatchObject([{ closeReason: 'TP_SL_CONFLICT_SL', exitPrice: 96 }]);
    expect(result.notifications[0].message).toMatch(/仍双触|行情缺失/);
  }
});

test('matchSimEventsForCandles fills limit orders with gap handling and skips creation bar', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;
  const longLimit = makeOrder({
    id: 'ord-long',
    side: 'LONG',
    limitPrice: 100,
    leverage: 10,
    createdAtMs: bar0CloseMs,
  });
  const shortLimit = makeOrder({
    id: 'ord-short',
    side: 'SHORT',
    limitPrice: 110,
    leverage: 10,
    createdAtMs: bar0CloseMs,
  });

  // Bar 0 closes at bar0CloseMs === createdAtMs -> MUST NOT fill
  const bar0 = makeCandle(0, { open: 105, high: 120, low: 90, close: 105 });
  const res0 = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar0],
    openPositions: [],
    pendingOrders: [longLimit, shortLimit],
  });
  expect(res0.events).toHaveLength(0);

  // Bar 1 gaps down below LONG limit -> fills at candle.open (98)
  const bar1 = makeCandle(1, { open: 98, high: 103, low: 97, close: 102 });
  // Bar 2 touches SHORT limit intrabar -> fills at limitPrice (110)
  const bar2 = makeCandle(2, { open: 105, high: 112, low: 104, close: 109 });
  const res12 = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar1, bar2],
    openPositions: [],
    pendingOrders: [longLimit, shortLimit],
  });
  expect(res12.events).toEqual([
    { type: 'FILL_ORDER', orderId: 'ord-long', fillPrice: 98, timeMs: bar1.timestampMs + BAR_MS },
    { type: 'FILL_ORDER', orderId: 'ord-short', fillPrice: 110, timeMs: bar2.timestampMs + BAR_MS },
  ]);
  expect(res12.notifications).toHaveLength(2);
});

test('matchSimEventsForCandles checks immediate SL/TP/Liq on the same bar as limit fill', () => {
  const longWithTpSl = makeOrder({
    id: 'ord-same-bar',
    side: 'LONG',
    limitPrice: 100,
    leverage: 5,
    slPrice: 95,
    tpPrice: 106,
    createdAtMs: BASE_MS + BAR_MS,
  });

  // Candle touches limit (100), SL (95), and TP (106) on same bar -> conservative SL-first!
  const volatileBar = makeCandle(1, { open: 102, high: 108, low: 94, close: 101 });
  const bar1CloseMs = volatileBar.timestampMs + BAR_MS;
  const conflictRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [volatileBar],
    openPositions: [],
    pendingOrders: [longWithTpSl],
  });
  expect(conflictRes.events).toEqual([
    { type: 'FILL_ORDER', orderId: 'ord-same-bar', fillPrice: 100, timeMs: bar1CloseMs },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:ord-same-bar',
      orderId: 'ord-same-bar',
      exitPrice: 95,
      timeMs: bar1CloseMs,
      closeReason: 'TP_SL_CONFLICT_SL',
    },
  ]);

  // Same-bar TP must exit at tpPrice (106), NOT pre-fill candle.open (108)!
  const dipThenTpBar = makeCandle(1, { open: 108, high: 108, low: 99, close: 107 });
  const tpRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [dipThenTpBar],
    openPositions: [],
    pendingOrders: [longWithTpSl],
  });
  expect(tpRes.events).toEqual([
    { type: 'FILL_ORDER', orderId: 'ord-same-bar', fillPrice: 100, timeMs: bar1CloseMs },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:ord-same-bar',
      orderId: 'ord-same-bar',
      exitPrice: 106,
      timeMs: bar1CloseMs,
      closeReason: 'TP',
    },
  ]);
});

test('matchSimEventsForCandles distinguishes gaps from continuous moves and resolves ambiguous exits conservatively', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;
  const longPos = makePosition({
    id: 'pos-liq',
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    liqPrice: 90.5,
    slPrice: 92,
    tpPrice: 110,
    openedAtMs: bar0CloseMs,
  });

  // Bar 0 close === openedAtMs -> skipped
  const bar0 = makeCandle(0, { open: 100, high: 120, low: 80, close: 100 });
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      candles: [bar0],
      openPositions: [longPos],
      pendingOrders: [],
    }).events
  ).toHaveLength(0);

  // Gap down below liqPrice -> LIQUIDATION at candle.open (88)
  const liqBar = makeCandle(1, { open: 88, high: 115, low: 85, close: 95 });
  const bar1CloseMs = liqBar.timestampMs + BAR_MS;
  const liqRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [liqBar],
    openPositions: [longPos],
    pendingOrders: [],
  });
  expect(liqRes.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'pos-liq',
      exitPrice: 88,
      timeMs: bar1CloseMs,
      closeReason: 'LIQUIDATION',
    },
  ]);

  // SHORT gap-up past SL + also hits TP -> TP_SL_CONFLICT_SL at candle.open (107)
  const shortPos = makePosition({
    id: 'pos-short',
    side: 'SHORT',
    entryPrice: 100,
    leverage: 5,
    liqPrice: 119.5,
    slPrice: 105,
    tpPrice: 92,
    openedAtMs: bar0CloseMs,
  });
  const shortConflictBar = makeCandle(1, { open: 107, high: 108, low: 90, close: 95 });
  const shortRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [shortConflictBar],
    openPositions: [shortPos],
    pendingOrders: [],
  });
  expect(shortRes.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'pos-short',
      exitPrice: 107,
      timeMs: bar1CloseMs,
      closeReason: 'TP_SL_CONFLICT_SL',
    },
  ]);

  // SHORT gap-down past TP -> TP at candle.open (90)
  const shortTpGapBar = makeCandle(1, { open: 90, high: 91, low: 88, close: 89 });
  const shortTpRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [shortTpGapBar],
    openPositions: [shortPos],
    pendingOrders: [],
  });
  expect(shortTpRes.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'pos-short',
      exitPrice: 90,
      timeMs: bar1CloseMs,
      closeReason: 'TP',
    },
  ]);
});

test('protective stops precede liquidation on continuous moves and pre-fill wicks do not earn TP', () => {
  const pos = makePosition({ entryPrice: 100, liqPrice: 90.5, tpPrice: 110, slPrice: 95 });
  const match = (open: number) => matchSimEventsForCandles({
    market: 'perpetual', symbol: 'BTCUSDT', openPositions: [pos], pendingOrders: [],
    candles: [makeCandle(1, { open, high: Math.max(101, open), low: 85, close: 91 })],
  }).events[0];
  expect(match(100)).toMatchObject({ closeReason: 'SL', exitPrice: 95 });
  expect(match(112)).toMatchObject({ closeReason: 'TP', exitPrice: 112 });
  const { events } = matchSimEventsForCandles({
    market: 'perpetual', symbol: 'BTCUSDT', openPositions: [],
    pendingOrders: [makeOrder({ limitPrice: 100, tpPrice: 110 })],
    candles: [makeCandle(1, { open: 115, high: 115, low: 99, close: 101 })],
  });
  expect(events.map((event) => event.type)).toEqual(['FILL_ORDER']);
});

test('matchSimEventsForCandles settles partial-bar entries when higher-TF bar closes (15m -> 1h)', () => {
  const hourMs = 60 * 60_000;
  const bar17hStart = BASE_MS + 17 * hourMs;
  const entryAt1715 = bar17hStart + 15 * 60_000;

  // User switched 15m -> 1h at 17:15 and opened a position on the partial 17:00 bar
  const partialEntryPos = makePosition({
    id: 'pos-partial-1h',
    side: 'LONG',
    entryPrice: 100,
    leverage: 10,
    liqPrice: 90.5,
    tpPrice: 105,
    slPrice: 97,
    openedAtMs: entryAt1715,
  });

  // 16:00-17:00 already closed before entry -> MUST NOT match
  const bar16h: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: BASE_MS + 16 * hourMs,
    open: 100,
    high: 120,
    low: 80,
    close: 100,
    volume: 100,
  };
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      candles: [bar16h],
      openPositions: [partialEntryPos],
      pendingOrders: [],
      timeframe: '60',
    }).events
  ).toHaveLength(0);

  // When 17:00-18:00 1h bar closes at 18:00, entryAt1715 < 18:00 => MUST settle TP!
  const bar17h: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: bar17hStart,
    open: 100,
    high: 106,
    low: 99,
    close: 105,
    volume: 100,
  };
  expect(matchSimEventsForCandles({
    market: 'perpetual', symbol: 'BTCUSDT', timeframe: '60',
    candles: [{ ...bar17h, low: 80, close: 101 }],
    openPositions: [partialEntryPos],
    pendingOrders: [makeOrder({ createdAtMs: entryAt1715, limitPrice: 95 })],
  }).events).toEqual([]);
  const res = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar17h],
    openPositions: [partialEntryPos],
    pendingOrders: [],
    timeframe: '60',
  });
  expect(res.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'pos-partial-1h',
      exitPrice: 105,
      timeMs: bar17hStart + hourMs,
      closeReason: 'TP',
    },
  ]);
});

test('switching to 1h cannot apply edited stops or orders to an already settled 15m wick', () => {
  const t = BASE_MS + 3600_000;
  const marks = new Map([
    ['perpetual:bybit:BTCUSDT:15', t + 30 * 60_000],
    ['perpetual:bybit:BTCUSDT:60', t],
    ['perpetual:bybit:ETHUSDT:15', t + 3600_000],
  ]);
  const pos = makePosition({ openedAtMs: BASE_MS, entryPrice: 100, slPrice: 103, liqPrice: 90.5 });
  const order = makeOrder({ createdAtMs: BASE_MS, limitPrice: 99 });
  const bar = { ...makeCandle(0, { open: 100, high: 108, low: 98, close: 106 }),
    interval: '60' as const, timestampMs: t };
  const params = {
    market: 'perpetual' as const, symbol: 'BTCUSDT', timeframe: '60' as const,
    settledThroughMs: lastScopeSettlement(marks, 'perpetual:bybit:BTCUSDT:'),
    openPositions: [pos], pendingOrders: [order],
  };
  expect(matchSimEventsForCandles({ ...params, candles: [bar] }).events).toEqual([]);
  expect(matchSimEventsForCandles({ ...params, candles: [{ ...bar, close: 102 }] }).events)
    .toEqual([expect.objectContaining({ closeReason: 'SL', exitPrice: 103 })]);
  const next = { ...bar, timestampMs: t + 3600_000, open: 106 };
  expect(matchSimEventsForCandles({ ...params, candles: [bar, next] }).events)
    .toContainEqual(expect.objectContaining({ orderId: order.id, type: 'FILL_ORDER' }));
});

test('matchSimEventsForCandles isolates markets and symbols', () => {
  const cfdPos = makePosition({
    id: 'cfd-1',
    market: 'cfd',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2600,
    tpPrice: 2650,
    liqPrice: 2350,
    openedAtMs: BASE_MS + BAR_MS,
  });
  const bar = makeCandle(1, { open: 2610, high: 2700, low: 2600, close: 2680 }, 'XAUUSD');

  const wrongMarket = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'XAUUSD',
    candles: [bar],
    openPositions: [cfdPos],
    pendingOrders: [],
  });
  expect(wrongMarket.events).toHaveLength(0);

  const rightMarket = matchSimEventsForCandles({
    market: 'cfd',
    symbol: 'XAUUSD',
    candles: [bar],
    openPositions: [cfdPos],
    pendingOrders: [],
  });
  expect(rightMarket.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'cfd-1',
      exitPrice: 2650,
      timeMs: bar.timestampMs + BAR_MS,
      closeReason: 'TP',
    },
  ]);
});

test('buildSimChartOverlay respects completion-time boundaries, cursor cutoff, symbol isolation, and inspectTrades mode', () => {
  const candles = [
    makeCandle(0, { open: 100, high: 102, low: 99, close: 101 }),
    makeCandle(1, { open: 101, high: 105, low: 100, close: 104 }),
    makeCandle(2, { open: 104, high: 106, low: 102, close: 103 }),
  ];

  // Recorded at bar 0 completion time (replayCursorMs === candles[0].timestampMs + BAR_MS)
  const openPos = makePosition({
    id: 'open-1',
    entryPrice: 101,
    tpPrice: 110,
    slPrice: 97,
    liqPrice: 91.4,
    openedAtMs: candles[0].timestampMs + BAR_MS,
  });
  // Recorded at bar 1 completion time (visible at cursor = end of bar 1)
  const visibleOrder = makeOrder({
    id: 'ord-visible',
    limitPrice: 99,
    createdAtMs: candles[1].timestampMs + BAR_MS,
  });
  // Recorded at bar 2 completion time (future relative to cursor = end of bar 1)
  const futureOrder = makeOrder({
    id: 'ord-future',
    limitPrice: 98,
    createdAtMs: candles[2].timestampMs + BAR_MS,
  });
  const otherMarketPos = makePosition({
    id: 'cfd-pos',
    market: 'cfd',
    symbol: 'BTCUSDT',
    openedAtMs: candles[0].timestampMs + BAR_MS,
  });

  // At cursor = end of bar 1, active horizontal levels are owned by the interactive
  // chart overlay (levels === []) while entry markers & pricePoints remain populated.
  const liveOverlay = buildSimChartOverlay({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: candles.slice(0, 2),
    timeframe: '5',
    openPositions: [openPos, otherMarketPos],
    closedPositions: [],
    pendingOrders: [visibleOrder, futureOrder],
    currentCursorMs: candles[1].timestampMs + BAR_MS,
    pricePrecision: 2,
  });
  expect(liveOverlay.levels).toHaveLength(0);
  expect(liveOverlay.markers).toHaveLength(1);
  // Bar 0 completion-time trade anchors on bar 0 (not bar 1!)
  expect(liveOverlay.markers[0].time).toBe(candles[0].timestampMs);
  expect(liveOverlay.pricePoints).toHaveLength(1);

  // Even after bar 2 arrives, bar 0's completion-time marker stays anchored on bar 0
  const afterBar2Overlay = buildSimChartOverlay({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles,
    timeframe: '5',
    openPositions: [openPos],
    closedPositions: [],
    pendingOrders: [],
    currentCursorMs: candles[2].timestampMs + BAR_MS,
    pricePrecision: 2,
  });
  expect(afterBar2Overlay.markers[0].time).toBe(candles[0].timestampMs);

  // Inspecting a saved record shows full trades even past currentCursorMs and omits live levels
  const savedTrade = makePosition({
    id: 'saved-1',
    status: 'CLOSED',
    entryPrice: 101,
    exitPrice: 105,
    realizedPnl: 40,
    closeReason: 'TP',
    openedAtMs: candles[0].timestampMs + BAR_MS,
    closedAtMs: candles[2].timestampMs + BAR_MS,
  });
  const inspectOverlay = buildSimChartOverlay({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles,
    timeframe: '5',
    openPositions: [openPos],
    closedPositions: [],
    pendingOrders: [futureOrder],
    currentCursorMs: candles[0].timestampMs + BAR_MS,
    inspectTrades: [savedTrade],
    pricePrecision: 2,
  });
  expect(inspectOverlay.levels).toHaveLength(0);
  expect(inspectOverlay.markers).toHaveLength(2);
  expect(inspectOverlay.markers.map((m) => m.time)).toEqual([
    candles[0].timestampMs,
    candles[2].timestampMs,
  ]);
  expect(inspectOverlay.pricePoints).toHaveLength(2);
});

test('quoteSource normalization, simMarkKey, account metrics, and chart overlay isolate Gate vs Exness', () => {
  expect(normalizeSimQuoteSource('perpetual')).toBe('bybit');
  expect(normalizeSimQuoteSource('perpetual', 'exness')).toBe('bybit');
  expect(normalizeSimQuoteSource('cfd')).toBe('gate');
  expect(normalizeSimQuoteSource('cfd', 'exness')).toBe('exness');

  expect(simMarkKey('perpetual', 'BTCUSDT')).toBe('perpetual:bybit:BTCUSDT');
  expect(simMarkKey('cfd', 'XAUUSD')).toBe('cfd:gate:XAUUSD');
  expect(simMarkKey('cfd', 'XAUUSD', 'gate')).toBe('cfd:gate:XAUUSD');
  expect(simMarkKey('cfd', 'XAUUSD', 'exness')).toBe('cfd:exness:XAUUSD');

  const gatePos = makePosition({
    id: 'gate-xau',
    market: 'cfd',
    quoteSource: 'gate',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2600,
    quantity: 1,
    margin: 260,
    openedAtMs: BASE_MS + BAR_MS,
  });
  const exnessPos = makePosition({
    id: 'exness-xau',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2602,
    quantity: 1,
    margin: 260,
    openedAtMs: BASE_MS + BAR_MS,
  });

  const state: SimStateResponse = {
    account: makeAccount({ balance: 10000 }),
    openPositions: [gatePos, exnessPos],
    closedPositions: [],
    pendingOrders: [],
    equityCurve: [makeEquityPoint(1, BASE_MS, 10000)],
    savedRecords: [],
  };

  // Gate price alone must NOT price the Exness position (even with legacy key fallback).
  const gateOnly = computeAccountMetrics(state, {
    [simMarkKey('cfd', 'XAUUSD', 'gate')]: 2610,
    'cfd:XAUUSD': 2610,
  });
  expect(gateOnly.unrealizedPnl).toBeCloseTo(10, 6);
  expect(gateOnly.unpricedSymbols).toEqual(['Exness XAUUSD']);

  // Exness price alone disambiguates Gate XAUUSD as unpriced when mixed sources exist.
  const exnessOnly = computeAccountMetrics(state, {
    [simMarkKey('cfd', 'XAUUSD', 'exness')]: 2607,
  });
  expect(exnessOnly.unpricedSymbols).toEqual(['Gate XAUUSD']);

  // Distinct Gate & Exness prices are evaluated independently without cross-bleed.
  const bothPriced = computeAccountMetrics(state, {
    [simMarkKey('cfd', 'XAUUSD', 'gate')]: 2610,
    [simMarkKey('cfd', 'XAUUSD', 'exness')]: 2607,
  });
  expect(bothPriced.unpricedSymbols).toEqual([]);
  expect(bothPriced.unrealizedPnl).toBeCloseTo(10 + 5, 6);

  // Chart overlay isolates markers by quoteSource on the same CFD symbol.
  const xauCandles = [
    makeCandle(0, { open: 2600, high: 2605, low: 2598, close: 2602 }, 'XAUUSD'),
    makeCandle(1, { open: 2602, high: 2612, low: 2600, close: 2610 }, 'XAUUSD'),
  ];
  const exnessOverlay = buildSimChartOverlay({
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    candles: xauCandles,
    timeframe: '5',
    openPositions: [gatePos, exnessPos],
    closedPositions: [],
    pendingOrders: [],
    currentCursorMs: xauCandles[1].timestampMs + BAR_MS,
    pricePrecision: 2,
  });
  expect(exnessOverlay.levels).toHaveLength(0);
  expect(exnessOverlay.pricePoints).toHaveLength(1);
  expect(exnessOverlay.pricePoints[0].price).toBe(2602);
});

test('matchSimEventsForCandles isolates Exness Bid and Gate CFD matching on identical symbols', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;
  const gatePos = makePosition({
    id: 'gate-pos',
    market: 'cfd',
    quoteSource: 'gate',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2600,
    tpPrice: 2620,
    slPrice: 2580,
    liqPrice: 2350,
    openedAtMs: bar0CloseMs,
  });
  const exnessPos = makePosition({
    id: 'exness-pos',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2600,
    tpPrice: 2620,
    slPrice: 2580,
    liqPrice: 2350,
    openedAtMs: bar0CloseMs,
  });
  const exnessOrder = makeOrder({
    id: 'exness-ord',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    side: 'SHORT',
    limitPrice: 2625,
    leverage: 10,
    createdAtMs: bar0CloseMs,
  });
  const gateOrder = makeOrder({
    id: 'gate-ord',
    market: 'cfd',
    quoteSource: 'gate',
    symbol: 'XAUUSD',
    side: 'SHORT',
    limitPrice: 2625,
    leverage: 10,
    createdAtMs: bar0CloseMs,
  });

  const bar = makeCandle(
    1,
    { open: 2605, high: 2630, low: 2600, close: 2622 },
    'XAUUSD'
  );

  const exnessMatch = matchSimEventsForCandles({
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    candles: [bar],
    openPositions: [gatePos, exnessPos],
    pendingOrders: [gateOrder, exnessOrder],
  });
  expect(exnessMatch.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'exness-ord',
      fillPrice: 2625,
      timeMs: bar.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'exness-pos',
      exitPrice: 2620,
      timeMs: bar.timestampMs + BAR_MS,
      closeReason: 'TP',
    },
  ]);

  const gateMatch = matchSimEventsForCandles({
    market: 'cfd',
    quoteSource: 'gate',
    symbol: 'XAUUSD',
    candles: [bar],
    openPositions: [gatePos, exnessPos],
    pendingOrders: [gateOrder, exnessOrder],
  });
  expect(gateMatch.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'gate-ord',
      fillPrice: 2625,
      timeMs: bar.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'gate-pos',
      exitPrice: 2620,
      timeMs: bar.timestampMs + BAR_MS,
      closeReason: 'TP',
    },
  ]);
});

test('computeBreakevenPrice covers round-trip taker fees for LONG and SHORT', () => {
  const feeTaker = 0.00055;
  const entry = 50000;
  const qty = 0.2;

  const longBe = computeBreakevenPrice('LONG', entry, feeTaker);
  expect(longBe).toBeCloseTo((entry * (1 + feeTaker)) / (1 - feeTaker), 8);
  const longNetPnl = (longBe - entry) * qty - entry * qty * feeTaker - longBe * qty * feeTaker;
  expect(longNetPnl).toBeCloseTo(0, 8);

  const shortBe = computeBreakevenPrice('SHORT', entry, feeTaker);
  expect(shortBe).toBeCloseTo((entry * (1 - feeTaker)) / (1 + feeTaker), 8);
  const shortNetPnl = (entry - shortBe) * qty - entry * qty * feeTaker - shortBe * qty * feeTaker;
  expect(shortNetPnl).toBeCloseTo(0, 8);

  expect(computeBreakevenPrice('LONG', 100, 0)).toBe(100);
  expect(computeBreakevenPrice('LONG', 0, feeTaker)).toBe(0);
});

test('10-decimal precision formatting and 100x leverage boundaries work accurately', () => {
  expect(countSignificantDecimals(0.0000008328)).toBe(10);
  expect(toFixedPriceStr(0.0000008328, 10)).toBe('0.0000008328');
  expect(toFixedPriceStr(0.0000008328, 12)).toBe('0.0000008328');
  expect(formatSimPrice(0.0000008328, '10000SATSUSDT', '10000SATSUSDT', 10)).toBe('0.0000008328');
  expect(formatSimPrice(0.0000008328, '10000SATSUSDT', 'BTCUSDT', 2)).toBe('0.0000008328');

  expect(computeIsolatedLiqPrice('LONG', 100000, 100)).toBeCloseTo(99500, 6);
  expect(computeIsolatedLiqPrice('SHORT', 100000, 100)).toBeCloseTo(100500, 6);

  const lev100 = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100000,
    leverage: 100,
    margin: 100,
    slPrice: 99700,
    tpPrice: 100600,
    feeRate: 0.00055,
    availableBalance: 1000,
  });
  expect(lev100.valid).toBe(true);
  expect(lev100.notional).toBeCloseTo(10000, 6);
  expect(lev100.liqPrice).toBeCloseTo(99500, 6);

  const lev101 = computeOrderPreview({
    side: 'LONG',
    entryPrice: 100000,
    leverage: 101,
    margin: 100,
    feeRate: 0.00055,
  });
  expect(lev101.valid).toBe(false);
  expect(lev101.error).toContain('100x');
});

test('modifySimOrder and modifySimPosition API helpers send expected endpoints and payloads', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(
      JSON.stringify({
        state: {
          account: makeAccount(),
          openPositions: [],
          closedPositions: [],
          pendingOrders: [],
          equityCurve: [],
          savedRecords: [],
        },
        order: makeOrder({ id: 'ord-42', limitPrice: 97500, tpPrice: 102000, slPrice: 96000 }),
        position: makePosition({ id: 'pos-99', slPrice: 100110 }),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const modOrderRes = await modifySimOrder('ord-42', {
      limitPrice: 97500,
      tpPrice: 102000,
      slPrice: 96000,
    });
    expect(modOrderRes.order.limitPrice).toBe(97500);

    await modifySimPosition('pos-99', {
      slPrice: 100110,
      markPrice: 101500,
    });

    expect(calls).toEqual([
      {
        url: '/api/sim-trading/orders/ord-42/modify',
        method: 'POST',
        body: JSON.stringify({ limitPrice: 97500, tpPrice: 102000, slPrice: 96000 }),
      },
      {
        url: '/api/sim-trading/positions/pos-99/modify',
        method: 'POST',
        body: JSON.stringify({ slPrice: 100110, markPrice: 101500 }),
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('advanceScopeSettlementCursor catches up missed Exness bars after switching to Gate and back', () => {
  const settledByScope = new Map<string, number>();
  const bar0 = makeCandle(0, { open: 2650, high: 2652, low: 2648, close: 2650 }, 'XAUUSD');
  const bar1 = makeCandle(1, { open: 2650, high: 2651, low: 2640, close: 2644 }, 'XAUUSD');
  const bar2 = makeCandle(2, { open: 2644, high: 2660, low: 2643, close: 2658 }, 'XAUUSD');
  const t0 = bar0.timestampMs + BAR_MS;
  const t1 = bar1.timestampMs + BAR_MS;
  const t2 = bar2.timestampMs + BAR_MS;

  const exnessPos = makePosition({
    id: 'exness-xau-1',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    side: 'LONG',
    entryPrice: 2650,
    tpPrice: 2657.5,
    slPrice: 2642,
    liqPrice: 2398,
    openedAtMs: t0,
  });

  // 1. Initial settle at t0 on Exness records the Exness watermark.
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'cfd',
      quoteSource: 'exness',
      symbol: 'XAUUSD',
      timeframe: '5',
      replayCursorMs: t0,
      candles: [bar0],
      openPositions: [exnessPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(settledByScope.get('cfd:exness:XAUUSD:5')).toBe(t0);

  // 2. Switch to Gate CFD and advance two bars to t2 — Gate never settles Exness,
  //    and Exness watermark must remain untouched at t0.
  const gateBar1 = makeCandle(1, { open: 2650, high: 2655, low: 2649, close: 2654 }, 'XAUUSD');
  const gateBar2 = makeCandle(2, { open: 2654, high: 2662, low: 2652, close: 2660 }, 'XAUUSD');
  advanceScopeSettlementCursor({
    settledByScope,
    market: 'cfd',
    quoteSource: 'gate',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t0,
    candles: [bar0],
    openPositions: [exnessPos],
    pendingOrders: [],
  });
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'cfd',
      quoteSource: 'gate',
      symbol: 'XAUUSD',
      timeframe: '5',
      replayCursorMs: t1,
      candles: [bar0, gateBar1],
      openPositions: [exnessPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'cfd',
      quoteSource: 'gate',
      symbol: 'XAUUSD',
      timeframe: '5',
      replayCursorMs: t2,
      candles: [bar0, gateBar1, gateBar2],
      openPositions: [exnessPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(settledByScope.get('cfd:gate:XAUUSD:5')).toBe(t2);
  expect(settledByScope.get('cfd:exness:XAUUSD:5')).toBe(t0);

  // 3. Switch back to Exness Bid at t2: must return both missed bars [bar1, bar2],
  //    so intermediate SL hit on bar1 is caught even though bar2 bounced above TP!
  const catchupBars = advanceScopeSettlementCursor({
    settledByScope,
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t2,
    candles: [bar0, bar1, bar2],
    openPositions: [exnessPos],
    pendingOrders: [],
  });
  expect(catchupBars.map((b) => b.timestampMs)).toEqual([
    bar1.timestampMs,
    bar2.timestampMs,
  ]);
  expect(settledByScope.get('cfd:exness:XAUUSD:5')).toBe(t2);

  const matched = matchSimEventsForCandles({
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    candles: catchupBars,
    openPositions: [exnessPos],
    pendingOrders: [],
    timeframe: '5',
  });
  expect(matched.events).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'exness-xau-1',
      exitPrice: 2642,
      timeMs: t1,
      closeReason: 'SL',
    },
  ]);

  // 4. TP catch-up when intermediate bars do not hit SL but bar2 pierces TP.
  const tpMap = new Map<string, number>([['cfd:exness:XAUUSD:5', t0]]);
  const calmBar1 = makeCandle(1, { open: 2650, high: 2655, low: 2648, close: 2654 }, 'XAUUSD');
  const tpBar2 = makeCandle(2, { open: 2654, high: 2659.4, low: 2653, close: 2658.2 }, 'XAUUSD');
  const tpCatchup = advanceScopeSettlementCursor({
    settledByScope: tpMap,
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t2,
    candles: [bar0, calmBar1, tpBar2],
    openPositions: [exnessPos],
    pendingOrders: [],
  });
  expect(
    matchSimEventsForCandles({
      market: 'cfd',
      quoteSource: 'exness',
      symbol: 'XAUUSD',
      candles: tpCatchup,
      openPositions: [exnessPos],
      pendingOrders: [],
      timeframe: '5',
    }).events
  ).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'exness-xau-1',
      exitPrice: 2657.5,
      timeMs: t2,
      closeReason: 'TP',
    },
  ]);
});

test('advanceScopeSettlementCursor handles empty watermark fallback, rewind reset, and timeframe switch safety', () => {
  const bar0 = makeCandle(0, { open: 100, high: 102, low: 98, close: 101 }, 'XAUUSD');
  const bar1 = makeCandle(1, { open: 101, high: 104, low: 99, close: 103 }, 'XAUUSD');
  const bar2 = makeCandle(2, { open: 103, high: 106, low: 102, close: 105 }, 'XAUUSD');
  const bar3 = makeCandle(3, { open: 105, high: 108, low: 104, close: 107 }, 'XAUUSD');
  const t0 = bar0.timestampMs + BAR_MS;
  const t1 = bar1.timestampMs + BAR_MS;
  const t2 = bar2.timestampMs + BAR_MS;
  const t3 = bar3.timestampMs + BAR_MS;

  const pos = makePosition({
    id: 'pos-partial',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    openedAtMs: t0,
  });
  const ord = makeOrder({
    id: 'ord-later',
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    createdAtMs: t2,
  });
  const equityCurve: SimEquityPoint[] = [
    {
      id: 1,
      accountId: 'default',
      timeMs: t1,
      balance: 10050,
      equity: 10050,
      eventType: 'PARTIAL_CLOSE',
      refId: 'pos-partial',
      createdAt: '2025-01-01T00:00:00Z',
    },
  ];

  // Empty map (e.g. fresh storage on a restored replay cursor at t3 > openedAtMs)
  // anchors to t3 instead of retroactively replaying [t0, t3] against later-modified SL/TP.
  const freshMap = new Map<string, number>();
  const partialTimes = getLastPartialCloseTimes(equityCurve);
  expect(getLastPartialCloseTimes(equityCurve)).toBe(partialTimes);
  expect(getLastPartialCloseTimes([...equityCurve, { ...equityCurve[0], timeMs: t2 }])
    .get(pos.id)).toBe(t2);
  expect(partialTimes.get(pos.id)).toBe(t1);
  const initialAnchor = advanceScopeSettlementCursor({
    settledByScope: freshMap,
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t3,
    candles: [bar0, bar1, bar2, bar3],
    openPositions: [pos],
    pendingOrders: [ord],
    equityCurve,
  });
  expect(initialAnchor).toEqual([]);
  expect(freshMap.get('cfd:exness:XAUUSD:5')).toBe(t3);

  // Subsequent forward bar after initial anchor DOES settle cleanly
  const bar4 = makeCandle(4, { open: 107, high: 110, low: 106, close: 109 }, 'XAUUSD');
  const t4 = bar4.timestampMs + BAR_MS;
  const nextStep = advanceScopeSettlementCursor({
    settledByScope: freshMap,
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t4,
    candles: [bar0, bar1, bar2, bar3, bar4],
    openPositions: [pos],
    pendingOrders: [ord],
    equityCurve,
  });
  expect(nextStep.map((b) => b.timestampMs)).toEqual([bar4.timestampMs]);
  expect(freshMap.get('cfd:exness:XAUUSD:5')).toBe(t4);

  // Rewind back to t3 to verify sibling timeframe switch & rewind clamping
  expect(
    advanceScopeSettlementCursor({
      settledByScope: freshMap,
      market: 'cfd',
      quoteSource: 'exness',
      symbol: 'XAUUSD',
      timeframe: '5',
      replayCursorMs: t3,
      candles: [bar0, bar1, bar2, bar3],
      openPositions: [pos],
      pendingOrders: [ord],
      equityCurve,
    })
  ).toEqual([]);

  // Switching timeframe on the same instrument/source reuses t3 and does NOT replay settled bars
  const bar60: Candlestick = {
    symbol: 'XAUUSD',
    interval: '60',
    timestampMs: BASE_MS,
    open: 100,
    high: 108,
    low: 95,
    close: 107,
    volume: 100,
  };
  expect(
    advanceScopeSettlementCursor({
      settledByScope: freshMap,
      market: 'cfd',
      quoteSource: 'exness',
      symbol: 'XAUUSD',
      timeframe: '60',
      replayCursorMs: t3,
      candles: [bar60],
      openPositions: [pos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(freshMap.get('cfd:exness:XAUUSD:60')).toBe(t3);

  // Rewind to earlier cursor resets scope & same-instrument watermarks so re-stepping works
  expect(
    advanceScopeSettlementCursor({
      settledByScope: freshMap,
      market: 'cfd',
      quoteSource: 'exness',
      symbol: 'XAUUSD',
      timeframe: '5',
      replayCursorMs: t1,
      candles: [bar0, bar1],
      openPositions: [pos],
      pendingOrders: [],
      equityCurve,
    })
  ).toEqual([]);
  expect(freshMap.get('cfd:exness:XAUUSD:5')).toBe(t1);
  expect(freshMap.get('cfd:exness:XAUUSD:60')).toBe(t1);

  const reStepped = advanceScopeSettlementCursor({
    settledByScope: freshMap,
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
    timeframe: '5',
    replayCursorMs: t2,
    candles: [bar0, bar1, bar2],
    openPositions: [pos],
    pendingOrders: [],
    equityCurve,
  });
  expect(reStepped.map((b) => b.timestampMs)).toEqual([bar2.timestampMs]);
});

test('computeAccountMetrics reserves taker fee for STOP orders and maker fee for LIMIT orders', () => {
  const limitOrd = makeOrder({
    id: 'ord-limit',
    orderType: 'LIMIT',
    margin: 400,
    leverage: 10, // notional 4000 * 0.0002 = 0.8 U
  });
  const stopOrd = makeOrder({
    id: 'ord-stop',
    orderType: 'STOP',
    limitPrice: 102000,
    margin: 600,
    leverage: 10, // notional 6000 * 0.00055 = 3.3 U
  });

  const state: SimStateResponse = {
    account: makeAccount({
      balance: 10000,
      feeMaker: 0.0002,
      feeTaker: 0.00055,
    }),
    openPositions: [],
    closedPositions: [],
    pendingOrders: [limitOrd, stopOrd],
    equityCurve: [makeEquityPoint(1, BASE_MS, 10000)],
    savedRecords: [],
  };

  const metrics = computeAccountMetrics(state, {});
  expect(metrics.pendingMargin).toBeCloseTo(1000, 6);
  // 10000 - (400 + 600) - (0.8 + 3.3) = 8995.9
  expect(metrics.availableBalance).toBeCloseTo(10000 - 1000 - 0.8 - 3.3, 6);
});

test('computeOrderPreview enforces STOP trigger direction against markPrice', () => {
  // Buy Stop below or equal to markPrice is rejected while still computing sizing preview
  const invalidLongBelow = computeOrderPreview({
    side: 'LONG',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 94000,
    leverage: 10,
    margin: 500,
    feeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(invalidLongBelow.valid).toBe(false);
  expect(invalidLongBelow.error).toContain('高于最新价');
  expect(invalidLongBelow.notional).toBeCloseTo(5000, 6);

  const invalidLongEqual = computeOrderPreview({
    side: 'LONG',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 95000,
    leverage: 10,
    margin: 500,
    feeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(invalidLongEqual.valid).toBe(false);
  expect(invalidLongEqual.error).toContain('高于最新价');

  const validLongStop = computeOrderPreview({
    side: 'LONG',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 96000,
    leverage: 10,
    margin: 500,
    slPrice: 94500,
    tpPrice: 99000,
    feeRate: 0.00055,
    closeFeeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(validLongStop.valid).toBe(true);
  expect(validLongStop.openFee).toBeCloseTo(5000 * 0.00055, 6);

  // Sell Stop above or equal to markPrice is rejected
  const invalidShortAbove = computeOrderPreview({
    side: 'SHORT',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 96000,
    leverage: 10,
    margin: 500,
    feeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(invalidShortAbove.valid).toBe(false);
  expect(invalidShortAbove.error).toContain('低于最新价');

  const invalidShortEqual = computeOrderPreview({
    side: 'SHORT',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 95000,
    leverage: 10,
    margin: 500,
    feeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(invalidShortEqual.valid).toBe(false);
  expect(invalidShortEqual.error).toContain('低于最新价');

  const validShortStop = computeOrderPreview({
    side: 'SHORT',
    orderType: 'STOP',
    markPrice: 95000,
    entryPrice: 94000,
    leverage: 10,
    margin: 500,
    slPrice: 95500,
    tpPrice: 91000,
    feeRate: 0.00055,
    closeFeeRate: 0.00055,
    availableBalance: 10000,
  });
  expect(validShortStop.valid).toBe(true);
  expect(validShortStop.openFee).toBeCloseTo(5000 * 0.00055, 6);
});

test('matchSimEventsForCandles triggers Buy Stop and Sell Stop on breakout and gap open', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;
  const buyStop = makeOrder({
    id: 'ord-buy-stop',
    side: 'LONG',
    orderType: 'STOP',
    limitPrice: 110,
    leverage: 2,
    createdAtMs: bar0CloseMs,
  });
  const sellStop = makeOrder({
    id: 'ord-sell-stop',
    side: 'SHORT',
    orderType: 'STOP',
    limitPrice: 90,
    leverage: 2,
    createdAtMs: bar0CloseMs,
  });

  // Creation bar (bar0) closes at createdAtMs -> must NOT trigger
  const bar0 = makeCandle(0, { open: 100, high: 120, low: 80, close: 100 });
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      candles: [bar0],
      openPositions: [],
      pendingOrders: [buyStop, sellStop],
    }).events
  ).toHaveLength(0);

  // Regular breakout intrabar: Buy Stop triggers at limitPrice (110), Sell Stop triggers at limitPrice (90)
  const bar1 = makeCandle(1, { open: 102, high: 112, low: 101, close: 111 });
  const bar2 = makeCandle(2, { open: 95, high: 96, low: 88, close: 89 });
  const regularRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar1, bar2],
    openPositions: [],
    pendingOrders: [buyStop, sellStop],
  });
  expect(regularRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'ord-buy-stop',
      fillPrice: 110,
      timeMs: bar1.timestampMs + BAR_MS,
    },
    {
      type: 'FILL_ORDER',
      orderId: 'ord-sell-stop',
      fillPrice: 90,
      timeMs: bar2.timestampMs + BAR_MS,
    },
  ]);
  expect(regularRes.notifications[0].message).toContain('突破多单已触发成交');
  expect(regularRes.notifications[1].message).toContain('突破空单已触发成交');

  // Gap open past trigger fills at candle.open (worse breakout price)
  const gapUpBar = makeCandle(1, { open: 114, high: 116, low: 112, close: 115 });
  const gapDownBar = makeCandle(2, { open: 85, high: 88, low: 84, close: 86 });
  const gapRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [gapUpBar, gapDownBar],
    openPositions: [],
    pendingOrders: [buyStop, sellStop],
  });
  expect(gapRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'ord-buy-stop',
      fillPrice: 114,
      timeMs: gapUpBar.timestampMs + BAR_MS,
    },
    {
      type: 'FILL_ORDER',
      orderId: 'ord-sell-stop',
      fillPrice: 85,
      timeMs: gapDownBar.timestampMs + BAR_MS,
    },
  ]);
});

test('matchSimEventsForCandles handles same-bar STOP trigger with SL, liquidation, TP, and mid-bar creation', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;

  // 1. Buy Stop triggers intrabar at 100 and reverses to SL 95 on same bar
  const buyStopWithSl = makeOrder({
    id: 'stop-sl',
    side: 'LONG',
    orderType: 'STOP',
    limitPrice: 100,
    leverage: 5,
    slPrice: 95,
    tpPrice: 108,
    createdAtMs: bar0CloseMs,
  });
  const reversalBar = makeCandle(1, { open: 98, high: 103, low: 94, close: 95.5 });
  const reversalRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [reversalBar],
    openPositions: [],
    pendingOrders: [buyStopWithSl],
  });
  expect(reversalRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-sl',
      fillPrice: 100,
      timeMs: reversalBar.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:stop-sl',
      orderId: 'stop-sl',
      exitPrice: 95,
      timeMs: reversalBar.timestampMs + BAR_MS,
      closeReason: 'SL',
    },
  ]);

  // 2. Gap-up Buy Stop at 20x shifts liqPrice above old SL -> settles LIQUIDATION on same bar
  const buyStopGapLiq = makeOrder({
    id: 'stop-gap-liq',
    side: 'LONG',
    orderType: 'STOP',
    limitPrice: 100,
    leverage: 20,
    slPrice: 97, // Valid at 100 (liq 95.5), but at gap open 110 new liq is 105.05!
    createdAtMs: bar0CloseMs,
  });
  const gapCrashBar = makeCandle(1, { open: 110, high: 111, low: 96, close: 96.5 });
  const expectedLiq = computeIsolatedLiqPrice('LONG', 110, 20);
  const gapLiqRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [gapCrashBar],
    openPositions: [],
    pendingOrders: [buyStopGapLiq],
  });
  expect(gapLiqRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-gap-liq',
      fillPrice: 110,
      timeMs: gapCrashBar.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:stop-gap-liq',
      orderId: 'stop-gap-liq',
      exitPrice: expectedLiq,
      timeMs: gapCrashBar.timestampMs + BAR_MS,
      closeReason: 'LIQUIDATION',
    },
  ]);

  // 3. Clean breakout Buy Stop hits TP on same bar (no pre-fill ambiguity since open < trigger < TP)
  const cleanBreakoutBar = makeCandle(1, { open: 98, high: 110, low: 97, close: 105 });
  const tpRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [cleanBreakoutBar],
    openPositions: [],
    pendingOrders: [buyStopWithSl],
  });
  expect(tpRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-sl',
      fillPrice: 100,
      timeMs: cleanBreakoutBar.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:stop-sl',
      orderId: 'stop-sl',
      exitPrice: 108,
      timeMs: cleanBreakoutBar.timestampMs + BAR_MS,
      closeReason: 'TP',
    },
  ]);

  // 4. Mid-bar creation (higher timeframe 1h bar after 15m -> 1h switch): only candle.close triggers at limitPrice
  const hourMs = 60 * 60_000;
  const barStart = BASE_MS + 10 * hourMs;
  const midBarCreatedMs = barStart + 15 * 60_000;
  const midBarBuyStop = makeOrder({
    id: 'stop-mid-long',
    side: 'LONG',
    orderType: 'STOP',
    limitPrice: 105,
    leverage: 10,
    createdAtMs: midBarCreatedMs,
  });
  const midBarSellStop = makeOrder({
    id: 'stop-mid-short',
    side: 'SHORT',
    orderType: 'STOP',
    limitPrice: 95,
    leverage: 10,
    createdAtMs: midBarCreatedMs,
  });
  // Highwick touched 110 before entry, but close is 102 -> MUST NOT trigger Buy Stop
  const barNoCloseTrigger: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: barStart,
    open: 100,
    high: 112,
    low: 90,
    close: 102,
    volume: 100,
  };
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      candles: [barNoCloseTrigger],
      openPositions: [],
      pendingOrders: [midBarBuyStop, midBarSellStop],
    }).events
  ).toHaveLength(0);

  // Close >= 105 triggers Buy Stop at order.limitPrice (105)
  const barCloseLongTrigger: Candlestick = {
    ...barNoCloseTrigger,
    close: 107,
  };
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      candles: [barCloseLongTrigger],
      openPositions: [],
      pendingOrders: [midBarBuyStop, midBarSellStop],
    }).events
  ).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-mid-long',
      fillPrice: 105,
      timeMs: barStart + hourMs,
    },
  ]);

  // Close <= 95 triggers Sell Stop at order.limitPrice (95)
  const barCloseShortTrigger: Candlestick = {
    ...barNoCloseTrigger,
    close: 93,
  };
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      candles: [barCloseShortTrigger],
      openPositions: [],
      pendingOrders: [midBarBuyStop, midBarSellStop],
    }).events
  ).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-mid-short',
      fillPrice: 95,
      timeMs: barStart + hourMs,
    },
  ]);
});

test('placeSimOrder and modifySimOrder forward STOP orderType and markPrice payloads', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(
      JSON.stringify({
        state: {
          account: makeAccount(),
          openPositions: [],
          closedPositions: [],
          pendingOrders: [],
          equityCurve: [],
          savedRecords: [],
        },
        order: makeOrder({
          id: 'ord-stop-1',
          orderType: 'STOP',
          side: 'LONG',
          limitPrice: 96500,
        }),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    await placeSimOrder({
      market: 'perpetual',
      quoteSource: 'bybit',
      symbol: 'BTCUSDT',
      side: 'LONG',
      orderType: 'STOP',
      leverage: 10,
      margin: 500,
      limitPrice: 96200,
      markPrice: 95000,
      timeMs: BASE_MS + BAR_MS,
    });
    await modifySimOrder('ord-stop-1', {
      limitPrice: 96500,
      markPrice: 95100,
    });

    expect(calls).toEqual([
      {
        url: '/api/sim-trading/orders',
        method: 'POST',
        body: JSON.stringify({
          market: 'perpetual',
          quoteSource: 'bybit',
          symbol: 'BTCUSDT',
          side: 'LONG',
          orderType: 'STOP',
          leverage: 10,
          margin: 500,
          limitPrice: 96200,
          markPrice: 95000,
          timeMs: BASE_MS + BAR_MS,
        }),
      },
      {
        url: '/api/sim-trading/orders/ord-stop-1/modify',
        method: 'POST',
        body: JSON.stringify({
          limitPrice: 96500,
          markPrice: 95100,
        }),
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('advanceScopeSettlementCursor never advances watermark on unclosed higher-TF synthetic bars', () => {
  const hourMs = 60 * 60_000;
  const h09 = BASE_MS + 9 * hourMs;
  const h10 = BASE_MS + 10 * hourMs;
  const h11 = BASE_MS + 11 * hourMs;
  const m5 = 5 * 60_000;

  const pos = makePosition({
    id: 'pos-htf-synthetic',
    side: 'LONG',
    entryPrice: 100,
    slPrice: 96,
    tpPrice: 112,
    liqPrice: 90.5,
    openedAtMs: h10,
  });

  // 1. Opened at 10:00 on 5m, switched to 1h at 10:15 (synthetic unclosed 10:00-11:00 bar).
  //    Watermark must stay at 10:00 (not 10:15) so switching back to 5m catches all 3 bars.
  const settledByScope = new Map<string, number>([['perpetual:bybit:BTCUSDT:5', h10]]);
  const bar1hPrev: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: h09,
    open: 99,
    high: 101,
    low: 98,
    close: 100,
    volume: 100,
  };
  const bar1hSynthetic: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: h10,
    open: 100,
    high: 102,
    low: 95,
    close: 101,
    volume: 50,
  };
  const cursor1015 = h10 + 3 * m5;
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: cursor1015,
      candles: [bar1hPrev, bar1hSynthetic],
      openPositions: [pos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:60')).toBeUndefined();
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:5')).toBe(h10);

  // Switch back to 5m at 10:15 -> all 3 missed 5m bars are returned and SL on bar 2 is caught!
  const bars5m: Candlestick[] = [
    { symbol: 'BTCUSDT', interval: '5', timestampMs: h10 - m5, open: 99, high: 100, low: 99, close: 100, volume: 10 },
    { symbol: 'BTCUSDT', interval: '5', timestampMs: h10, open: 100, high: 101, low: 99, close: 100.5, volume: 10 },
    { symbol: 'BTCUSDT', interval: '5', timestampMs: h10 + m5, open: 100.5, high: 101, low: 95, close: 97, volume: 10 },
    { symbol: 'BTCUSDT', interval: '5', timestampMs: h10 + 2 * m5, open: 97, high: 102, low: 97, close: 101, volume: 10 },
  ];
  const caught5m = advanceScopeSettlementCursor({
    settledByScope,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '5',
    replayCursorMs: cursor1015,
    candles: bars5m,
    openPositions: [pos],
    pendingOrders: [],
  });
  expect(caught5m.map((b) => b.timestampMs)).toEqual([h10, h10 + m5, h10 + 2 * m5]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:5')).toBe(cursor1015);
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '5',
      candles: caught5m,
      openPositions: [pos],
      pendingOrders: [],
    }).events
  ).toEqual([
    {
      type: 'CLOSE_POSITION',
      positionId: 'pos-htf-synthetic',
      exitPrice: 96,
      timeMs: h10 + 2 * m5,
      closeReason: 'SL',
    },
  ]);

  // 2. Empty watermark with no active exposure initializes only to last closed boundary (10:00, not 10:15).
  const idleMap = new Map<string, number>();
  expect(
    advanceScopeSettlementCursor({
      settledByScope: idleMap,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: cursor1015,
      candles: [bar1hPrev, bar1hSynthetic],
      openPositions: [],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(idleMap.get('perpetual:bybit:BTCUSDT:60')).toBe(h10);

  // If no closed bar exists at all (end === 0), watermark stays unset.
  const onlyUnclosedMap = new Map<string, number>();
  expect(
    advanceScopeSettlementCursor({
      settledByScope: onlyUnclosedMap,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: cursor1015,
      candles: [bar1hSynthetic],
      openPositions: [],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(onlyUnclosedMap.has('perpetual:bybit:BTCUSDT:60')).toBe(false);

  // 3. Advancing past one closed 1h bar into the next synthetic 1h bar updates watermark to 11:00 (not 11:15).
  const partialAdvanceMap = new Map<string, number>([['perpetual:bybit:BTCUSDT:60', h10]]);
  const bar1hNextSynthetic: Candlestick = {
    symbol: 'BTCUSDT',
    interval: '60',
    timestampMs: h11,
    open: 101,
    high: 103,
    low: 99,
    close: 102,
    volume: 20,
  };
  const returned1h = advanceScopeSettlementCursor({
    settledByScope: partialAdvanceMap,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '60',
    replayCursorMs: h11 + 3 * m5,
    candles: [bar1hPrev, bar1hSynthetic, bar1hNextSynthetic],
    openPositions: [pos],
    pendingOrders: [],
  });
  expect(returned1h.map((b) => b.timestampMs)).toEqual([h10]);
  expect(partialAdvanceMap.get('perpetual:bybit:BTCUSDT:60')).toBe(h11);
});

test('computePositionRMultiple returns null for breakeven or profit-side stops when riskAmount is absent', () => {
  // LONG without riskAmount: SL at entry, breakeven, or profit-lock has non-positive loss distance -> null
  expect(
    computePositionRMultiple(
      makePosition({ side: 'LONG', entryPrice: 100, slPrice: 100, riskAmount: null }),
      110
    )
  ).toBeNull();
  expect(
    computePositionRMultiple(
      makePosition({ side: 'LONG', entryPrice: 100, slPrice: 100.12, riskAmount: null }),
      110
    )
  ).toBeNull();
  expect(
    computePositionRMultiple(
      makePosition({ side: 'LONG', entryPrice: 100, slPrice: 105, riskAmount: null }),
      110
    )
  ).toBeNull();
  expect(
    computePositionRMultiple(
      makePosition({
        status: 'CLOSED',
        side: 'LONG',
        entryPrice: 100,
        slPrice: 102,
        exitPrice: 108,
        realizedPnl: 80,
        riskAmount: null,
      })
    )
  ).toBeNull();

  // SHORT without riskAmount: SL at entry, breakeven, or profit-lock -> null
  expect(
    computePositionRMultiple(
      makePosition({ side: 'SHORT', entryPrice: 100, slPrice: 100, riskAmount: null }),
      90
    )
  ).toBeNull();
  expect(
    computePositionRMultiple(
      makePosition({ side: 'SHORT', entryPrice: 100, slPrice: 99.89, riskAmount: null }),
      90
    )
  ).toBeNull();
  expect(
    computePositionRMultiple(
      makePosition({ side: 'SHORT', entryPrice: 100, slPrice: 95, riskAmount: null }),
      90
    )
  ).toBeNull();

  // When original riskAmount is recorded, profit-locked SL still preserves valid R-multiple
  expect(
    computePositionRMultiple(
      makePosition({
        side: 'LONG',
        entryPrice: 100,
        slPrice: 105,
        quantity: 2,
        initialQuantity: 2,
        riskAmount: 10,
      }),
      110
    )
  ).toBeCloseTo(2, 6);
});

test('matchSimEventsForCandles clears stale order slPrice on syntheticPos when STOP gap shifts liqPrice past it', () => {
  const bar0CloseMs = BASE_MS + BAR_MS;

  // Buy Stop gap-up: old SL 97 valid at 100 (liq 95.5), but gap fill at 110 raises liq to 105.05 > 97.
  // syntheticPos survives bar 1 with slPrice cleared to null; on bar 2 touching both liq (105.05) and
  // stale SL (97) + TP (120) must settle LIQUIDATION at 105.05 rather than TP_SL_CONFLICT_SL at 97.
  const buyStop = makeOrder({
    id: 'stop-gap-clear-long',
    side: 'LONG',
    orderType: 'STOP',
    limitPrice: 100,
    leverage: 20,
    slPrice: 97,
    tpPrice: 120,
    createdAtMs: bar0CloseMs,
  });
  const bar1Long = makeCandle(1, { open: 110, high: 112, low: 106, close: 109 });
  const bar2Long = makeCandle(2, { open: 109, high: 121, low: 96, close: 118 });
  const longLiq = computeIsolatedLiqPrice('LONG', 110, 20);
  const longRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar1Long, bar2Long],
    openPositions: [],
    pendingOrders: [buyStop],
  });
  expect(longRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-gap-clear-long',
      fillPrice: 110,
      timeMs: bar1Long.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:stop-gap-clear-long',
      orderId: 'stop-gap-clear-long',
      exitPrice: longLiq,
      timeMs: bar2Long.timestampMs + BAR_MS,
      closeReason: 'LIQUIDATION',
    },
  ]);

  // Sell Stop gap-down: old SL 103 valid at 100 (liq 104.5), gap fill at 90 drops liq to 94.05 <= 103.
  const sellStop = makeOrder({
    id: 'stop-gap-clear-short',
    side: 'SHORT',
    orderType: 'STOP',
    limitPrice: 100,
    leverage: 20,
    slPrice: 103,
    tpPrice: 80,
    createdAtMs: bar0CloseMs,
  });
  const bar1Short = makeCandle(1, { open: 90, high: 93, low: 88, close: 91 });
  const bar2Short = makeCandle(2, { open: 91, high: 95, low: 79, close: 85 });
  const shortLiq = computeIsolatedLiqPrice('SHORT', 90, 20);
  const shortRes = matchSimEventsForCandles({
    market: 'perpetual',
    symbol: 'BTCUSDT',
    candles: [bar1Short, bar2Short],
    openPositions: [],
    pendingOrders: [sellStop],
  });
  expect(shortRes.events).toEqual([
    {
      type: 'FILL_ORDER',
      orderId: 'stop-gap-clear-short',
      fillPrice: 90,
      timeMs: bar1Short.timestampMs + BAR_MS,
    },
    {
      type: 'CLOSE_POSITION',
      positionId: 'order:stop-gap-clear-short',
      orderId: 'stop-gap-clear-short',
      exitPrice: shortLiq,
      timeMs: bar2Short.timestampMs + BAR_MS,
      closeReason: 'LIQUIDATION',
    },
  ]);
});

test('evaluatePositionBreakeven protects directional rounding, handles mark fallback, and evaluates disabled states', () => {
  const fee = 0.00055;

  // 1. LONG rounds UP (ceil) so roundedPrice strictly covers round-trip taker fees
  //    rawBe = 100 * 1.00055 / 0.99945 = 100.11006... -> ceil(2dp) = 100.12 (Math.round 100.11 would lose fee)
  const longCheck = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 95, tpPrice: 110, liqPrice: 90.5 },
    105,
    fee,
    2
  );
  expect(longCheck.roundedPrice).toBe(100.12);
  expect(longCheck.breakevenPrice).toBe(100.12);
  expect(longCheck.canApply).toBe(true);
  expect(longCheck.alreadyAtBreakeven).toBe(false);
  expect(longCheck.disabledReason).toBeUndefined();
  expect(100.12 - 100 - 100 * fee - 100.12 * fee).toBeGreaterThanOrEqual(0);

  // 2. SHORT rounds DOWN (floor) so roundedPrice strictly covers round-trip taker fees
  //    fee = 0.000505 -> rawBe = 99.89905... -> floor(2dp) = 99.89 (Math.round 99.90 would lose fee)
  const shortFee = 0.000505;
  const shortCheck = evaluatePositionBreakeven(
    { side: 'SHORT', entryPrice: 100, slPrice: 105, tpPrice: 90, liqPrice: 109.5 },
    95,
    shortFee,
    2
  );
  expect(shortCheck.roundedPrice).toBe(99.89);
  expect(shortCheck.breakevenPrice).toBe(99.89);
  expect(shortCheck.canApply).toBe(true);
  expect(100 - 99.89 - 100 * shortFee - 99.89 * shortFee).toBeGreaterThanOrEqual(0);

  // 3. Zero-fee IEEE-754 stability (1.1 * 100 = 110.00000000000001 must not ceil to 1.11)
  expect(
    evaluatePositionBreakeven(
      { side: 'LONG', entryPrice: 1.1, slPrice: null, tpPrice: null, liqPrice: 0.9 },
      1.2,
      0,
      2
    ).roundedPrice
  ).toBe(1.1);
  expect(
    evaluatePositionBreakeven(
      { side: 'SHORT', entryPrice: 0.29, slPrice: null, tpPrice: null, liqPrice: 0.4 },
      0.25,
      0,
      2
    ).roundedPrice
  ).toBe(0.29);

  // 4. When roundedPrice touches/crosses markPrice while rawBe is still on profit side, fall back to rawBe
  const longRawBe = computeBreakevenPrice('LONG', 100, fee);
  const longTightMark = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 95, tpPrice: 110, liqPrice: 90.5 },
    100.115,
    fee,
    2
  );
  expect(longTightMark.roundedPrice).toBe(100.12);
  expect(longTightMark.breakevenPrice).toBeCloseTo(longRawBe, 10);
  expect(longTightMark.breakevenPrice).toBeLessThan(100.115);
  expect(longTightMark.canApply).toBe(true);

  const shortRawBe = computeBreakevenPrice('SHORT', 100, shortFee);
  const shortTightMark = evaluatePositionBreakeven(
    { side: 'SHORT', entryPrice: 100, slPrice: 105, tpPrice: 90, liqPrice: 109.5 },
    99.895,
    shortFee,
    2
  );
  expect(shortTightMark.roundedPrice).toBe(99.89);
  expect(shortTightMark.breakevenPrice).toBeCloseTo(shortRawBe, 10);
  expect(shortTightMark.breakevenPrice).toBeGreaterThan(99.895);
  expect(shortTightMark.canApply).toBe(true);

  // 5. Disabled states: alreadyAtBreakeven (rounded & rawBe), missing mark, mark not past BE, TP/liq conflict
  const alreadyRounded = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 100.12, tpPrice: 110, liqPrice: 90.5 },
    105,
    fee,
    2
  );
  expect(alreadyRounded.alreadyAtBreakeven).toBe(true);
  expect(alreadyRounded.canApply).toBe(false);
  expect(alreadyRounded.disabledReason).toContain('已在保本价');

  const alreadyRaw = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: longRawBe, tpPrice: 110, liqPrice: 90.5 },
    105,
    fee,
    2
  );
  expect(alreadyRaw.alreadyAtBreakeven).toBe(true);
  expect(alreadyRaw.canApply).toBe(false);

  const noMark = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 95, tpPrice: 110, liqPrice: 90.5 },
    null,
    fee,
    2
  );
  expect(noMark.canApply).toBe(false);
  expect(noMark.disabledReason).toContain('报价');

  const notPastBe = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 95, tpPrice: 110, liqPrice: 90.5 },
    100.05,
    fee,
    2
  );
  expect(notPastBe.canApply).toBe(false);
  expect(notPastBe.disabledReason).toContain('浮盈越过保本价');

  const tpConflict = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: 95, tpPrice: 100.11, liqPrice: 90.5 },
    105,
    fee,
    2
  );
  expect(tpConflict.canApply).toBe(false);
  expect(tpConflict.disabledReason).toContain('止盈价冲突');

  const liqConflict = evaluatePositionBreakeven(
    { side: 'LONG', entryPrice: 100, slPrice: null, tpPrice: 110, liqPrice: 100.2 },
    105,
    fee,
    2
  );
  expect(liqConflict.canApply).toBe(false);
  expect(liqConflict.disabledReason).toContain('强平价冲突');

  // 6. formatSimUsdt shared helper sanity
  expect(formatSimUsdt(10000)).toBe('10,000.00');
  expect(formatSimUsdt(125.5, true)).toBe('+125.50');
  expect(formatSimUsdt(-42.1, true)).toBe('-42.10');
  expect(formatSimUsdt(Number.NaN)).toBe('0.00');
});

test('advanceScopeSettlementCursor prevents replay across round-trip timeframe switches and syncs sibling rewinds', () => {
  const m15 = 15 * 60_000;
  const h1 = 60 * 60_000;
  const h09 = BASE_MS + 9 * h1;
  const h10 = BASE_MS + 10 * h1;
  const h11 = BASE_MS + 11 * h1;

  const bars15m: Candlestick[] = [
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h10 - m15, open: 99, high: 101, low: 98.5, close: 100, volume: 10 },
    // 10:00-10:15 dipped to 97 (would stop out a breakeven SL=100.12 if replayed!)
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h10, open: 100, high: 101, low: 97, close: 100.5, volume: 10 },
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h10 + m15, open: 100.5, high: 103, low: 100, close: 102.5, volume: 10 },
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h10 + 2 * m15, open: 102.5, high: 105, low: 102, close: 104.5, volume: 10 },
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h10 + 3 * m15, open: 104.5, high: 107, low: 104, close: 106, volume: 10 },
    { symbol: 'BTCUSDT', interval: '15', timestampMs: h11, open: 106, high: 108, low: 105, close: 107, volume: 10 },
  ];
  const bars1h: Candlestick[] = [
    { symbol: 'BTCUSDT', interval: '60', timestampMs: h09, open: 98, high: 101, low: 97.5, close: 100, volume: 40 },
    { symbol: 'BTCUSDT', interval: '60', timestampMs: h10, open: 100, high: 107, low: 97, close: 106, volume: 40 },
    { symbol: 'BTCUSDT', interval: '60', timestampMs: h11, open: 106, high: 108, low: 105, close: 107, volume: 20 },
  ];

  const longPos = makePosition({
    id: 'pos-roundtrip',
    side: 'LONG',
    entryPrice: 100,
    slPrice: 95,
    tpPrice: 120,
    liqPrice: 90.5,
    openedAtMs: h10,
  });

  // 1. Open LONG on 15m at 10:00 -> watermark :15 = 10:00
  const settledByScope = new Map<string, number>([
    ['perpetual:bybit:ETHUSDT:60', h11 + h1], // unrelated symbol must remain isolated
  ]);
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '15',
      replayCursorMs: h10,
      candles: bars15m.slice(0, 1),
      openPositions: [longPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:15')).toBe(h10);

  // 2. Switch to 1h at 10:00 -> reuses 10:00 (:60 = 10:00), then step to 11:00 -> settles 10:00-11:00 1h bar
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: h10,
      candles: bars1h.slice(0, 1),
      openPositions: [longPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  const settled1h = advanceScopeSettlementCursor({
    settledByScope,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '60',
    replayCursorMs: h11,
    candles: bars1h.slice(0, 2),
    openPositions: [longPos],
    pendingOrders: [],
  });
  expect(settled1h.map((b) => b.timestampMs)).toEqual([h10]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:60')).toBe(h11);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:15')).toBe(h10);
  // Position survives 10:00-11:00 with SL=95 (low=97)
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      candles: settled1h,
      openPositions: [longPos],
      pendingOrders: [],
    }).events
  ).toEqual([]);

  // 3. Move SL to breakeven (100.12) at 11:00, then switch back to 15m at 11:00.
  //    Must see max watermark (:60 = 11:00) and NOT replay the 4 settled 15m bars [10:00..11:00)!
  const breakevenPos = { ...longPos, slPrice: 100.12 };
  const backOn15m = advanceScopeSettlementCursor({
    settledByScope,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '15',
    replayCursorMs: h11,
    candles: bars15m.slice(0, 5),
    openPositions: [breakevenPos],
    pendingOrders: [],
  });
  expect(backOn15m).toEqual([]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:15')).toBe(h11);
  expect(
    matchSimEventsForCandles({
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '15',
      candles: backOn15m,
      openPositions: [breakevenPos],
      pendingOrders: [],
    }).events
  ).toEqual([]);

  // 4. Advance to 11:15 on 1h (unclosed synthetic 11:00-12:00 bar), then switch to 15m at 11:15:
  //    must catch ONLY the new 11:00-11:15 bar and never replay 10:00-11:00.
  expect(
    advanceScopeSettlementCursor({
      settledByScope,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: h11 + m15,
      candles: bars1h,
      openPositions: [breakevenPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:60')).toBe(h11);
  const new15mBar = advanceScopeSettlementCursor({
    settledByScope,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '15',
    replayCursorMs: h11 + m15,
    candles: bars15m,
    openPositions: [breakevenPos],
    pendingOrders: [],
  });
  expect(new15mBar.map((b) => b.timestampMs)).toEqual([h11]);
  expect(settledByScope.get('perpetual:bybit:BTCUSDT:15')).toBe(h11 + m15);

  // 5. Rewinding on 15m to 10:30 while :60 holds a higher watermark (11:00) MUST roll back :60 too,
  //    even if :15 itself was lagging at 10:00!
  const laggingMap = new Map<string, number>([
    ['perpetual:bybit:BTCUSDT:15', h10],
    ['perpetual:bybit:BTCUSDT:60', h11],
    ['perpetual:bybit:ETHUSDT:60', h11 + h1],
  ]);
  const cursor1030 = h10 + 2 * m15;
  expect(
    advanceScopeSettlementCursor({
      settledByScope: laggingMap,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '15',
      replayCursorMs: cursor1030,
      candles: bars15m.slice(0, 3),
      openPositions: [longPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(laggingMap.get('perpetual:bybit:BTCUSDT:15')).toBe(cursor1030);
  expect(laggingMap.get('perpetual:bybit:BTCUSDT:60')).toBe(cursor1030);
  expect(laggingMap.get('perpetual:bybit:ETHUSDT:60')).toBe(h11 + h1);

  // Stepping forward from 10:30 -> 10:45 on 15m now settles 10:30-10:45 cleanly.
  const steppedAfterRewind = advanceScopeSettlementCursor({
    settledByScope: laggingMap,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '15',
    replayCursorMs: h10 + 3 * m15,
    candles: bars15m.slice(0, 4),
    openPositions: [longPos],
    pendingOrders: [],
  });
  expect(steppedAfterRewind.map((b) => b.timestampMs)).toEqual([h10 + 2 * m15]);
  expect(laggingMap.get('perpetual:bybit:BTCUSDT:15')).toBe(h10 + 3 * m15);

  // 6. Reverse direction: 1h -> 15m advance to 11:00 -> breakeven -> switch back to 1h at 11:00
  const reverseMap = new Map<string, number>([
    ['perpetual:bybit:BTCUSDT:60', h10],
    ['perpetual:bybit:BTCUSDT:15', h11],
  ]);
  expect(
    advanceScopeSettlementCursor({
      settledByScope: reverseMap,
      market: 'perpetual',
      symbol: 'BTCUSDT',
      timeframe: '60',
      replayCursorMs: h11,
      candles: bars1h.slice(0, 2),
      openPositions: [breakevenPos],
      pendingOrders: [],
    })
  ).toEqual([]);
  expect(reverseMap.get('perpetual:bybit:BTCUSDT:60')).toBe(h11);
});

test('clearStoredSimSessionState removes persisted replay quotes and localStorage/sessionStorage watermarks safely', () => {
  const originalWindow = globalThis.window;
  const sessionStore = new Map<string, string>([
    ['tiabtc-sim-replay-quotes-v1', '{"pos-1":{"price":100,"time":1700000000000}}'],
    ['tiabtc-sim-scope-quotes-v1', '{"perpetual:bybit:BTCUSDT":{"price":100,"time":1700000000000}}'],
    ['tiabtc-sim-settled-watermarks-v1', '{"perpetual:bybit:BTCUSDT:15":1700000000000}'],
    ['unrelated-key', 'keep'],
  ]);
  const localStore = new Map<string, string>([
    ['tiabtc-sim-settled-watermarks-v1', '{"perpetual:bybit:BTCUSDT:15":1700000000000}'],
    ['keep-local', 'yes'],
  ]);

  try {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        sessionStorage: {
          removeItem: (k: string) => {
            sessionStore.delete(k);
          },
        },
        localStorage: {
          removeItem: (k: string) => {
            localStore.delete(k);
          },
        },
      },
    });
    clearStoredSimSessionState();
    expect(sessionStore.has('tiabtc-sim-replay-quotes-v1')).toBe(false);
    expect(sessionStore.has('tiabtc-sim-scope-quotes-v1')).toBe(false);
    expect(sessionStore.has('tiabtc-sim-settled-watermarks-v1')).toBe(false);
    expect(sessionStore.get('unrelated-key')).toBe('keep');
    expect(localStore.has('tiabtc-sim-settled-watermarks-v1')).toBe(false);
    expect(localStore.get('keep-local')).toBe('yes');

    // Must not throw when storage getters deny access
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        get sessionStorage() {
          throw new Error('SecurityError');
        },
        get localStorage() {
          throw new Error('SecurityError');
        },
      },
    });
    expect(() => clearStoredSimSessionState()).not.toThrow();
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      });
    }
  }
});

test('advanceScopeSettlementCursor supports deferCommitOnReturn + queuedWatermarks without premature persistence', () => {
  const bar0 = makeCandle(0, { open: 100, high: 102, low: 98, close: 101 });
  const bar1 = makeCandle(1, { open: 101, high: 104, low: 94, close: 103 });
  const bar2 = makeCandle(2, { open: 103, high: 106, low: 102, close: 105 });
  const t0 = bar0.timestampMs + BAR_MS;
  const t1 = bar1.timestampMs + BAR_MS;
  const t2 = bar2.timestampMs + BAR_MS;

  const pos = makePosition({
    id: 'pos-defer',
    side: 'LONG',
    entryPrice: 101,
    slPrice: 95,
    openedAtMs: t0,
  });

  const committed = new Map<string, number>([['perpetual:bybit:BTCUSDT:5', t0]]);
  const queued = new Map<string, number>();

  // Step 1: bar1 is returned for settlement, but committed watermark stays at t0!
  const batch1 = advanceScopeSettlementCursor({
    settledByScope: committed,
    queuedWatermarks: queued,
    deferCommitOnReturn: true,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '5',
    replayCursorMs: t1,
    candles: [bar0, bar1],
    openPositions: [pos],
    pendingOrders: [],
  });
  expect(batch1.map((b) => b.timestampMs)).toEqual([bar1.timestampMs]);
  expect(committed.get('perpetual:bybit:BTCUSDT:5')).toBe(t0);

  // While batch1 is queued, advancing to bar2 only returns bar2 (no duplicate bar1)
  queued.set('perpetual:bybit:BTCUSDT:5', t1);
  // Re-render at the same cursor while /settle is pending or failed.
  expect(advanceScopeSettlementCursor({
    settledByScope: committed, queuedWatermarks: queued, deferCommitOnReturn: true,
    market: 'perpetual', symbol: 'BTCUSDT', timeframe: '5', replayCursorMs: t1,
    candles: [bar0, bar1], openPositions: [pos], pendingOrders: [],
  })).toEqual([]);
  expect(committed.get('perpetual:bybit:BTCUSDT:5')).toBe(t0);
  const batch2 = advanceScopeSettlementCursor({
    settledByScope: committed,
    queuedWatermarks: queued,
    deferCommitOnReturn: true,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '5',
    replayCursorMs: t2,
    candles: [bar0, bar1, bar2],
    openPositions: [pos],
    pendingOrders: [],
  });
  expect(batch2.map((b) => b.timestampMs)).toEqual([bar2.timestampMs]);
  queued.set('perpetual:bybit:BTCUSDT:5', t2);
  expect(advanceScopeSettlementCursor({
    settledByScope: committed, queuedWatermarks: queued, deferCommitOnReturn: true,
    market: 'perpetual', symbol: 'BTCUSDT', timeframe: '5', replayCursorMs: t1,
    candles: [bar0, bar1], openPositions: [pos], pendingOrders: [],
  })).toEqual([]);
  expect(committed.get('perpetual:bybit:BTCUSDT:5')).toBe(t0);

  // Simulating remount after failed /settle (empty queued map): committed is still t0,
  // so bar1 and bar2 are NOT silently skipped on return!
  const retryAfterRemount = advanceScopeSettlementCursor({
    settledByScope: committed,
    queuedWatermarks: new Map(),
    deferCommitOnReturn: true,
    market: 'perpetual',
    symbol: 'BTCUSDT',
    timeframe: '5',
    replayCursorMs: t2,
    candles: [bar0, bar1, bar2],
    openPositions: [pos],
    pendingOrders: [],
  });
  expect(retryAfterRemount.map((b) => b.timestampMs)).toEqual([
    bar1.timestampMs,
    bar2.timestampMs,
  ]);
});

test('breakeven covers booked fees and partial losses even when the closing fee changes', () => {
  const long = makePosition({ entryPrice: 100, initialQuantity: 100, quantity: 50,
    realizedPnl: -5.5, liqPrice: 90.5 });
  const fee = 0.00055;
  const buy = evaluatePositionBreakeven(long, 101, fee, 2);
  expect(buy.canApply).toBe(true);
  expect(buy.breakevenPrice).toBe(100.17);
  expect(long.realizedPnl + long.quantity * (buy.breakevenPrice * (1 - fee) - 100)).toBeGreaterThanOrEqual(0);
  const short = { ...long, side: 'SHORT' as const, liqPrice: 109.5 };
  expect(evaluatePositionBreakeven(short, 99, 0, 2).breakevenPrice).toBe(99.89);
  expect(evaluatePositionBreakeven({ ...long, realizedPnl: -2, quantity: 100 }, 101, fee, 2)
    .breakevenPrice).toBe(100.08);
  const tight = { ...long, quantity: 100, slPrice: 100.114 };
  expect(evaluatePositionBreakeven(tight, 100.117, fee, 2).canApply).toBe(false);
});

test('evaluatePositionBreakeven refuses to move a better trailing SL backwards and roundPrice guards non-positive values', () => {
  const longBetterSl = evaluatePositionBreakeven(
    {
      side: 'LONG',
      entryPrice: 100,
      slPrice: 110,
      tpPrice: 130,
      liqPrice: 90.5,
    },
    115,
    0.00055,
    2
  );
  expect(longBetterSl.canApply).toBe(false);
  expect(longBetterSl.disabledReason).toContain('优于保本价');

  const shortBetterSl = evaluatePositionBreakeven(
    {
      side: 'SHORT',
      entryPrice: 100,
      slPrice: 92,
      tpPrice: 80,
      liqPrice: 109.5,
    },
    88,
    0.00055,
    2
  );
  expect(shortBetterSl.canApply).toBe(false);
  expect(shortBetterSl.disabledReason).toContain('优于保本价');

  expect(roundPrice(-5, 2)).toBe(0);
  expect(roundPrice(0, 2)).toBe(0);
  expect(roundPrice(Number.NaN, 2)).toBe(0);
  expect(roundPrice(Number.POSITIVE_INFINITY, 2)).toBe(0);
  expect(roundPrice(1.08456, 5)).toBe(1.08456);
});
