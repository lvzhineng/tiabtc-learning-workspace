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
  computeClosedStats,
  computeIsolatedLiqPrice,
  computeOrderPreview,
  computePositionRMultiple,
  computePositionRoePct,
  computeSizingFromRisk,
  computeUnrealizedPnl,
  simMarkKey,
} from '../src/features/sim-trading/sim-math';
import { matchSimEventsForCandles } from '../src/features/sim-trading/sim-matcher';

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

  // At cursor = end of bar 1, openPos (4 levels) + visibleOrder (1 level) are shown, futureOrder is hidden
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
  expect(liveOverlay.levels).toHaveLength(5);
  expect(liveOverlay.levels.map((l) => l.price)).toEqual([101, 110, 97, 91.4, 99]);
  // Bar 0 completion-time trade anchors on bar 0 (not bar 1!)
  expect(liveOverlay.levels[0].timestampMs).toBe(candles[0].timestampMs);
  expect(liveOverlay.levels[4].timestampMs).toBe(candles[1].timestampMs);
  expect(liveOverlay.markers).toHaveLength(1);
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
