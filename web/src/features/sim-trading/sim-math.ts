import { statsWithLiveEquity, updateSimHistory, type SimHistory } from './sim-history';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import { candlePricePrecision, formatPrice } from '@/chart/chart-price';
import { buildTradeMarkers, type TradeMarkerEvent } from '@/chart/system-marker';
import type {
  SimAccountMetrics,
  SimChartOverlay,
  SimCloseReason,
  SimClosedStats,
  SimEquityPoint,
  SimMarket,
  SimOrder,
  SimOrderPreview,
  SimOrderPreviewInput,
  SimPosition,
  SimQuoteSource,
  SimRiskSizingInput,
  SimRiskSizingResult,
  SimSide,
  SimStateResponse,
} from './sim-types';

export const DEFAULT_MMR = 0.005;
export const MIN_SIM_LEVERAGE = 1;
export const MAX_SIM_LEVERAGE = 100;
export const MAX_SIM_PRICE_DECIMALS = 10;

export function normalizeSimQuoteSource(
  market: SimMarket,
  quoteSource?: SimQuoteSource | null
): SimQuoteSource {
  if (market === 'perpetual') return 'bybit';
  return quoteSource === 'exness' ? 'exness' : 'gate';
}

export function simMarkKey(
  market: SimMarket,
  symbol: string,
  quoteSource?: SimQuoteSource | null
): string {
  const source = normalizeSimQuoteSource(market, quoteSource);
  return `${market}:${source}:${symbol}`;
}

export function countSignificantDecimals(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const text = Math.abs(value)
    .toFixed(MAX_SIM_PRICE_DECIMALS)
    .replace(/\.?0+$/, '');
  return text.split('.')[1]?.length ?? 0;
}

export function toFixedPriceStr(value: number, precision: number): string {
  const digits = Math.max(0, Math.min(MAX_SIM_PRICE_DECIMALS, Math.round(precision)));
  return value.toFixed(digits);
}

export function formatSimPrice(
  value: number | null | undefined,
  symbol: string,
  currentSymbol: string,
  currentPricePrecision: number
): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const rawDecimals = countSignificantDecimals(value);
  let digits: number;
  if (symbol === currentSymbol) {
    digits = Math.min(MAX_SIM_PRICE_DECIMALS, Math.max(currentPricePrecision, rawDecimals));
  } else {
    const abs = Math.abs(value);
    if (abs >= 100) digits = Math.max(2, Math.min(4, rawDecimals));
    else if (abs >= 1) digits = Math.max(2, Math.min(6, rawDecimals));
    else if (abs >= 0.0001) digits = Math.max(4, Math.min(8, rawDecimals));
    else digits = Math.max(6, Math.min(MAX_SIM_PRICE_DECIMALS, rawDecimals));
  }
  return formatPrice(value, digits);
}

export function formatSimUsdt(value: number, signed = false): string {
  if (!Number.isFinite(value)) return '0.00';
  const sign = signed && value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function computeBreakevenPrice(
  side: SimSide,
  entryPrice: number,
  feeTaker: number,
  realizedPnlPerUnit?: number
): number {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return 0;
  }
  const rate =
    Number.isFinite(feeTaker) && feeTaker >= 0 && feeTaker < 0.5 ? feeTaker : 0;
  // The ledger already includes the actual opening fee and net partial
  // closes. Only the remaining quantity pays the current closing fee.
  const realized = realizedPnlPerUnit ?? -entryPrice * rate;
  if (side === 'LONG') {
    return (entryPrice - realized) / (1 - rate);
  }
  return (entryPrice + realized) / (1 + rate);
}

export interface SimBreakevenCheck {
  breakevenPrice: number;
  roundedPrice: number;
  alreadyAtBreakeven: boolean;
  canApply: boolean;
  disabledReason?: string;
}

export function evaluatePositionBreakeven(
  pos: {
    side: SimSide;
    entryPrice: number;
    slPrice: number | null;
    tpPrice: number | null;
    liqPrice: number;
    quantity?: number;
    realizedPnl?: number;
  },
  markPrice: number | null | undefined,
  feeTaker: number,
  pricePrecision: number
): SimBreakevenCheck {
  const digits = Number.isFinite(pricePrecision)
    ? Math.min(MAX_SIM_PRICE_DECIMALS, Math.max(0, Math.round(pricePrecision)))
    : 2;
  const realizedPerUnit =
    pos.quantity != null && pos.quantity > 0 && pos.realizedPnl != null
      ? pos.realizedPnl / pos.quantity
      : undefined;
  const rawBe = computeBreakevenPrice(pos.side, pos.entryPrice, feeTaker, realizedPerUnit);
  if (!Number.isFinite(rawBe) || rawBe <= 0) {
    return {
      breakevenPrice: 0,
      roundedPrice: 0,
      alreadyAtBreakeven: false,
      canApply: false,
      disabledReason: '无法计算有效保本价',
    };
  }

  const isLong = pos.side === 'LONG';
  const factor = 10 ** digits;
  const scaled = rawBe * factor;
  let roundedPrice = rawBe;
  if (Number.isFinite(scaled) && Math.abs(scaled) <= 1e15) {
    const scaleEps = Math.max(1e-12, Math.abs(scaled) * 1e-12);
    const roundedInt = isLong
      ? Math.ceil(scaled - scaleEps)
      : Math.floor(scaled + scaleEps);
    const candidate = Number((roundedInt / factor).toFixed(digits));
    if (Number.isFinite(candidate) && candidate > 0) {
      roundedPrice = candidate;
    }
  }

  const hasMark =
    markPrice != null && Number.isFinite(markPrice) && markPrice > 0;
  const roundedPastMark =
    hasMark && (isLong ? roundedPrice >= markPrice : roundedPrice <= markPrice);
  const rawOnProfitSide =
    hasMark && (isLong ? markPrice > rawBe : markPrice < rawBe);
  const breakevenPrice =
    roundedPastMark && rawOnProfitSide ? rawBe : roundedPrice;

  const eps = Number.EPSILON * Math.max(roundedPrice, rawBe) * 8;
  const alreadyAtBreakeven =
    pos.slPrice != null &&
    Number.isFinite(pos.slPrice) &&
    (Math.abs(pos.slPrice - roundedPrice) <= eps ||
      Math.abs(pos.slPrice - rawBe) <= eps ||
      Math.abs(pos.slPrice - breakevenPrice) <= eps);
  const alreadyBetterThanBreakeven =
    !alreadyAtBreakeven &&
    pos.slPrice != null &&
    Number.isFinite(pos.slPrice) &&
    (isLong ? pos.slPrice > breakevenPrice : pos.slPrice < breakevenPrice);
  const markPastBe =
    hasMark &&
    (isLong ? markPrice > breakevenPrice : markPrice < breakevenPrice);
  const tpClear =
    pos.tpPrice == null ||
    !Number.isFinite(pos.tpPrice) ||
    (isLong ? breakevenPrice < pos.tpPrice : breakevenPrice > pos.tpPrice);
  const liqClear =
    !Number.isFinite(pos.liqPrice) ||
    pos.liqPrice <= 0 ||
    (isLong ? breakevenPrice > pos.liqPrice : breakevenPrice < pos.liqPrice);
  const canApply =
    !alreadyAtBreakeven &&
    !alreadyBetterThanBreakeven &&
    markPastBe &&
    tpClear &&
    liqClear;

  const displayDigits = Math.min(
    MAX_SIM_PRICE_DECIMALS,
    Math.max(digits, countSignificantDecimals(breakevenPrice))
  );
  const formattedBe = formatPrice(breakevenPrice, displayDigits);

  let disabledReason: string | undefined;
  if (alreadyAtBreakeven) {
    disabledReason = `当前止损已在保本价 ${formattedBe}`;
  } else if (alreadyBetterThanBreakeven) {
    disabledReason = `当前止损已优于保本价 ${formattedBe}`;
  } else if (!hasMark) {
    disabledReason = '请先打开该品种回放获取报价';
  } else if (!markPastBe) {
    disabledReason = `浮盈越过保本价 ${formattedBe}（含双边手续费）后可用`;
  } else if (!tpClear) {
    disabledReason = '保本价与止盈价冲突';
  } else if (!liqClear) {
    disabledReason = '保本价与强平价冲突';
  }

  return {
    breakevenPrice,
    roundedPrice,
    alreadyAtBreakeven,
    canApply,
    ...(disabledReason ? { disabledReason } : {}),
  };
}

export function computeIsolatedLiqPrice(
  side: SimSide,
  entryPrice: number,
  leverage: number,
  mmr = DEFAULT_MMR
): number {
  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(leverage) ||
    leverage <= 0 ||
    !Number.isFinite(mmr) ||
    mmr < 0
  ) {
    return 0;
  }
  if (side === 'LONG') {
    return entryPrice * Math.max(0.0001, 1 - 1 / leverage + mmr);
  }
  return entryPrice * Math.max(0.0001, 1 + 1 / leverage - mmr);
}

export function computeUnrealizedPnl(
  position: Pick<SimPosition, 'side' | 'entryPrice' | 'quantity'>,
  markPrice: number
): number {
  if (
    !Number.isFinite(markPrice) ||
    !Number.isFinite(position.entryPrice) ||
    !Number.isFinite(position.quantity) ||
    position.quantity <= 0
  ) {
    return 0;
  }
  return position.side === 'LONG'
    ? (markPrice - position.entryPrice) * position.quantity
    : (position.entryPrice - markPrice) * position.quantity;
}

export function computePositionRoePct(
  position: Pick<SimPosition, 'side' | 'entryPrice' | 'quantity' | 'margin'>,
  markPrice: number
): number {
  if (!Number.isFinite(position.margin) || position.margin <= 0) {
    return 0;
  }
  return (computeUnrealizedPnl(position, markPrice) / position.margin) * 100;
}

export function computePositionRMultiple(
  position: Pick<
    SimPosition,
    | 'side'
    | 'status'
    | 'entryPrice'
    | 'exitPrice'
    | 'slPrice'
    | 'quantity'
    | 'initialQuantity'
    | 'riskAmount'
    | 'realizedPnl'
  >,
  markPrice?: number
): number | null {
  const hasPartialClose =
    position.initialQuantity > 0 &&
    position.quantity < position.initialQuantity - 1e-12;

  let risk = 0;
  if (
    position.riskAmount != null &&
    Number.isFinite(position.riskAmount) &&
    position.riskAmount > 0
  ) {
    risk = position.riskAmount;
  } else if (
    position.slPrice != null &&
    Number.isFinite(position.slPrice) &&
    Number.isFinite(position.entryPrice)
  ) {
    const stopDistance =
      position.side === 'LONG'
        ? position.entryPrice - position.slPrice
        : position.slPrice - position.entryPrice;
    const qty =
      position.status === 'OPEN' && !hasPartialClose
        ? position.quantity
        : position.initialQuantity > 0
          ? position.initialQuantity
          : position.quantity;
    if (stopDistance > 0 && Number.isFinite(qty) && qty > 0) {
      risk = stopDistance * qty;
    }
  }
  if (!Number.isFinite(risk) || risk <= 0) return null;

  if (position.status === 'OPEN') {
    if (markPrice == null || !Number.isFinite(markPrice)) return null;
    const unrealized = computeUnrealizedPnl(position, markPrice);
    const pnl = hasPartialClose ? unrealized + position.realizedPnl : unrealized;
    return pnl / risk;
  }

  if (Number.isFinite(position.realizedPnl)) {
    return position.realizedPnl / risk;
  }
  const refPrice = markPrice ?? position.exitPrice;
  if (refPrice == null || !Number.isFinite(refPrice)) return null;
  const qty =
    position.initialQuantity > 0 ? position.initialQuantity : position.quantity;
  const fallbackPnl = computeUnrealizedPnl(
    { side: position.side, entryPrice: position.entryPrice, quantity: qty },
    refPrice
  );
  return fallbackPnl / risk;
}

export function computeSizingFromRisk({
  riskAmount,
  entryPrice,
  slPrice,
  leverage,
  openFeeRate = 0,
  closeFeeRate = 0,
}: SimRiskSizingInput): SimRiskSizingResult {
  if (
    !Number.isFinite(riskAmount) ||
    riskAmount <= 0 ||
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(slPrice) ||
    slPrice <= 0 ||
    !Number.isFinite(leverage) ||
    leverage <= 0
  ) {
    return { quantity: 0, notional: 0, margin: 0 };
  }
  const stopDistance = Math.abs(entryPrice - slPrice);
  if (stopDistance <= 0) {
    return { quantity: 0, notional: 0, margin: 0 };
  }
  const quantity =
    riskAmount / (stopDistance + entryPrice * openFeeRate + slPrice * closeFeeRate);
  const notional = quantity * entryPrice;
  const margin = notional / leverage;
  return { quantity, notional, margin };
}

function emptyOrderPreview(error: string): SimOrderPreview {
  return {
    notional: 0,
    quantity: 0,
    margin: 0,
    openFee: 0,
    liqPrice: 0,
    rrRatio: null,
    estimatedProfit: null,
    estimatedLoss: null,
    valid: false,
    error,
  };
}

export function computeOrderPreview({
  side,
  orderType,
  markPrice,
  entryPrice,
  leverage,
  margin: rawMargin,
  riskAmount,
  slPrice,
  tpPrice,
  feeRate,
  closeFeeRate,
  availableBalance,
}: SimOrderPreviewInput): SimOrderPreview {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    return emptyOrderPreview(
      orderType === 'STOP' ? '请输入有效的触发价格' : '请输入有效的入场价格'
    );
  }
  if (
    !Number.isFinite(leverage) ||
    leverage < MIN_SIM_LEVERAGE ||
    leverage > MAX_SIM_LEVERAGE
  ) {
    return emptyOrderPreview(
      `杠杆倍数需在 ${MIN_SIM_LEVERAGE}x 到 ${MAX_SIM_LEVERAGE}x 之间`
    );
  }

  const hasSl = slPrice != null && Number.isFinite(slPrice);
  const hasTp = tpPrice != null && Number.isFinite(tpPrice);
  const useRiskSizing =
    riskAmount != null && (rawMargin == null || !Number.isFinite(rawMargin));
  const safeFeeRate = Number.isFinite(feeRate) && feeRate > 0 ? feeRate : 0;
  // When the closing rate is supplied, both sizing and R use round-trip fees.
  const openRate = closeFeeRate != null ? safeFeeRate : 0;
  const closeRate = closeFeeRate ?? 0;

  let margin = 0;
  let notional = 0;
  let quantity = 0;

  if (useRiskSizing) {
    if (!Number.isFinite(riskAmount) || riskAmount <= 0) {
      return emptyOrderPreview('请输入有效的单笔风险金额');
    }
    if (!hasSl || slPrice <= 0) {
      return emptyOrderPreview('以损定仓需要先设置止损价');
    }
    if (side === 'LONG' && slPrice >= entryPrice) {
      return emptyOrderPreview('做多止损价必须低于入场价');
    }
    if (side === 'SHORT' && slPrice <= entryPrice) {
      return emptyOrderPreview('做空止损价必须高于入场价');
    }
    const sized = computeSizingFromRisk({
      riskAmount,
      entryPrice,
      slPrice,
      leverage,
      openFeeRate: openRate,
      closeFeeRate: closeRate,
    });
    quantity = sized.quantity;
    notional = sized.notional;
    margin = sized.margin;
  } else {
    if (rawMargin == null || !Number.isFinite(rawMargin) || rawMargin <= 0) {
      return emptyOrderPreview('请输入有效的保证金');
    }
    margin = rawMargin;
    notional = margin * leverage;
    quantity = notional / entryPrice;
  }

  const openFee = notional * safeFeeRate;
  const liqPrice = computeIsolatedLiqPrice(side, entryPrice, leverage);

  let error: string | undefined;

  if (
    orderType === 'STOP' &&
    markPrice != null &&
    Number.isFinite(markPrice) &&
    markPrice > 0
  ) {
    if (side === 'LONG' && entryPrice <= markPrice) {
      error = '做多突破价必须高于最新价';
    } else if (side === 'SHORT' && entryPrice >= markPrice) {
      error = '做空突破价必须低于最新价';
    }
  }

  if (error) {
    // Keep STOP trigger direction validation highest priority.
  } else if (slPrice != null && (!Number.isFinite(slPrice) || slPrice <= 0)) {
    error = '止损价必须大于 0';
  } else if (tpPrice != null && (!Number.isFinite(tpPrice) || tpPrice <= 0)) {
    error = '止盈价必须大于 0';
  } else if (hasSl && side === 'LONG' && slPrice >= entryPrice) {
    error = '做多止损价必须低于入场价';
  } else if (hasSl && side === 'SHORT' && slPrice <= entryPrice) {
    error = '做空止损价必须高于入场价';
  } else if (hasSl && (side === 'LONG' ? slPrice <= liqPrice : slPrice >= liqPrice)) {
    error = '止损价必须在强平前触发，请调整止损或降低杠杆';
  } else if (hasTp && side === 'LONG' && tpPrice <= entryPrice) {
    error = '做多止盈价必须高于入场价';
  } else if (hasTp && side === 'SHORT' && tpPrice >= entryPrice) {
    error = '做空止盈价必须低于入场价';
  }

  let estimatedProfit: number | null = null;
  if (hasTp && tpPrice > 0) {
    const rawProfit =
      side === 'LONG'
        ? (tpPrice - entryPrice) * quantity
        : (entryPrice - tpPrice) * quantity;
    if (rawProfit > 0) {
      estimatedProfit =
        rawProfit - quantity * (entryPrice * openRate + tpPrice * closeRate);
      if (!error && estimatedProfit <= 0) error = '止盈收益不足以覆盖开平仓手续费';
    }
  }

  let estimatedLoss: number | null = null;
  if (hasSl && slPrice > 0) {
    const rawLoss =
      side === 'LONG'
        ? (entryPrice - slPrice) * quantity
        : (slPrice - entryPrice) * quantity;
    if (rawLoss > 0) {
      estimatedLoss =
        rawLoss + quantity * (entryPrice * openRate + slPrice * closeRate);
    }
  }

  const rrRatio =
    estimatedProfit != null && estimatedLoss != null && estimatedLoss > 0
      ? estimatedProfit / estimatedLoss
      : null;

  if (
    !error &&
    availableBalance != null &&
    Number.isFinite(availableBalance) &&
    margin + openFee > availableBalance + 1e-9
  ) {
    error = '可用保证金不足';
  }

  return {
    notional,
    quantity,
    margin,
    openFee,
    liqPrice,
    rrRatio,
    estimatedProfit,
    estimatedLoss,
    valid: !error,
    ...(error ? { error } : {}),
  };
}

export function computeClosedStats(
  closedPositions: readonly SimPosition[],
  initialBalance: number,
  equityCurve: readonly SimEquityPoint[],
  currentEquity?: number
): SimClosedStats {
  const history = updateSimHistory(closedPositions, initialBalance, equityCurve);
  return statsWithLiveEquity(history, currentEquity);
}

export function computeAccountMetrics(
  state: SimStateResponse,
  markPricesByKey: Readonly<Record<string, number>>,
  history?: SimHistory
): SimAccountMetrics {
  let usedMargin = 0;
  let unrealizedPnl = 0;
  let openFees = 0;
  const unpricedSymbols = new Set<string>();
  const sourcesBySymbol = new Map<string, Set<SimQuoteSource>>();
  for (const pos of state.openPositions) {
    const source = normalizeSimQuoteSource(pos.market, pos.quoteSource);
    let set = sourcesBySymbol.get(pos.symbol);
    if (!set) {
      set = new Set<SimQuoteSource>();
      sourcesBySymbol.set(pos.symbol, set);
    }
    set.add(source);
  }

  for (const pos of state.openPositions) {
    usedMargin += Number.isFinite(pos.margin) ? pos.margin : 0;
    openFees +=
      (Number.isFinite(pos.openFee) ? pos.openFee : 0) +
      (Number.isFinite(pos.closeFee) ? pos.closeFee : 0);
    const source = normalizeSimQuoteSource(pos.market, pos.quoteSource);
    const scopedKey = simMarkKey(pos.market, pos.symbol, source);
    let candidate = markPricesByKey[scopedKey];
    if (
      !(Number.isFinite(candidate) && candidate > 0) &&
      (source === 'bybit' || source === 'gate')
    ) {
      candidate = markPricesByKey[`${pos.market}:${pos.symbol}`];
    }
    if (Number.isFinite(candidate) && candidate > 0) {
      unrealizedPnl += computeUnrealizedPnl(pos, candidate);
    } else {
      const hasMultipleSources = (sourcesBySymbol.get(pos.symbol)?.size ?? 0) > 1;
      if (hasMultipleSources || source === 'exness') {
        const sourceLabel =
          source === 'exness' ? 'Exness' : source === 'gate' ? 'Gate' : 'Bybit';
        unpricedSymbols.add(`${sourceLabel} ${pos.symbol}`);
      } else {
        unpricedSymbols.add(pos.symbol);
      }
    }
  }

  let pendingMargin = 0;
  let pendingFeeReserve = 0;
  const feeMaker =
    Number.isFinite(state.account.feeMaker) && state.account.feeMaker > 0
      ? state.account.feeMaker
      : 0;
  const feeTaker =
    Number.isFinite(state.account.feeTaker) && state.account.feeTaker > 0
      ? state.account.feeTaker
      : 0;
  for (const ord of state.pendingOrders) {
    const margin = Number.isFinite(ord.margin) ? ord.margin : 0;
    const leverage =
      Number.isFinite(ord.leverage) && ord.leverage > 0 ? ord.leverage : 0;
    const orderFeeRate = ord.orderType === 'STOP' ? feeTaker : feeMaker;
    pendingMargin += margin;
    pendingFeeReserve += margin * leverage * orderFeeRate;
  }

  const availableBalance = Math.max(
    0,
    state.account.balance - usedMargin - pendingMargin - pendingFeeReserve
  );
  const equity = state.account.balance + unrealizedPnl;
  const totalPnl = equity - state.account.initialBalance;
  const returnPct =
    state.account.initialBalance > 0
      ? (totalPnl / state.account.initialBalance) * 100
      : 0;

  const closedStats = history ? statsWithLiveEquity(history, equity) : computeClosedStats(
    state.closedPositions,
    state.account.initialBalance,
    state.equityCurve,
    equity
  );

  return {
    unpricedSymbols: [...unpricedSymbols],
    usedMargin,
    pendingMargin,
    availableBalance,
    unrealizedPnl,
    equity,
    totalPnl,
    returnPct,
    totalFees: closedStats.totalFees + openFees,
    tradeCount: closedStats.tradeCount,
    winCount: closedStats.winCount,
    lossCount: closedStats.lossCount,
    winRatePct: closedStats.winRatePct,
    profitFactor: closedStats.profitFactor,
    avgWin: closedStats.avgWin,
    avgLoss: closedStats.avgLoss,
    maxDrawdownPct: closedStats.maxDrawdownPct,
    maxDrawdownAmount: closedStats.maxDrawdownAmount,
  };
}

function closeReasonShortLabel(reason: SimCloseReason | null): string {
  switch (reason) {
    case 'TP':
      return '止盈';
    case 'SL':
      return '止损';
    case 'LIQUIDATION':
      return '强平';
    case 'TP_SL_CONFLICT_SL':
      return '止损';
    case 'ARCHIVE_CLOSE':
      return '归档平';
    case 'MANUAL':
    default:
      return '平仓';
  }
}

function normalizeBarEventTimeMs(
  timeMs: number,
  candles: Candlestick[],
  intervalMs: number
): number {
  if (!candles.length || !Number.isFinite(timeMs)) return timeMs;
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (candles[mid].timestampMs < timeMs) low = mid + 1;
    else high = mid;
  }
  const prev = low > 0 ? candles[low - 1] : null;
  if (prev && prev.timestampMs + intervalMs === timeMs) {
    return prev.timestampMs;
  }
  return timeMs;
}

export interface BuildSimChartOverlayParams {
  market: SimMarket;
  quoteSource?: SimQuoteSource;
  symbol: string;
  candles: Candlestick[];
  timeframe: ReviewTimeframe;
  openPositions: readonly SimPosition[];
  closedPositions: readonly SimPosition[];
  pendingOrders: readonly SimOrder[];
  currentCursorMs: number | null;
  inspectTrades?: readonly SimPosition[] | null;
  pricePrecision?: number;
}

export function buildSimChartOverlay({
  market,
  quoteSource,
  symbol,
  candles,
  timeframe,
  openPositions,
  closedPositions,
  pendingOrders: _pendingOrders,
  currentCursorMs,
  inspectTrades,
  pricePrecision,
}: BuildSimChartOverlayParams): SimChartOverlay {
  if (!candles.length) {
    return { levels: [], markers: [], pricePoints: [] };
  }

  const activeSource = normalizeSimQuoteSource(market, quoteSource);
  const matchesTarget = (item: {
    market: SimMarket;
    symbol: string;
    quoteSource?: SimQuoteSource;
  }) =>
    item.market === market &&
    item.symbol === symbol &&
    normalizeSimQuoteSource(item.market, item.quoteSource) === activeSource;

  const intervalMs = timeframeMs(timeframe);
  const lastEndMs = candles[candles.length - 1].timestampMs + intervalMs;
  const precision =
    pricePrecision !== undefined && Number.isInteger(pricePrecision)
      ? pricePrecision
      : candlePricePrecision(candles);
  const isInspecting = inspectTrades != null && inspectTrades.length > 0;
  const maxVisibleTimeMs =
    currentCursorMs != null && Number.isFinite(currentCursorMs)
      ? currentCursorMs
      : Infinity;
  const isVisibleLiveTime = (timeMs: number) =>
    timeMs >= candles[0].timestampMs && timeMs <= maxVisibleTimeMs && timeMs <= lastEndMs;

  // Active open-position and pending-order horizontal price lines are rendered
  // exclusively by the interactive chart overlay to avoid duplicate ghost lines.
  const events: TradeMarkerEvent[] = [];
  const selectedKeys = new Set<string>();

  if (isInspecting) {
    for (const trade of inspectTrades) {
      if (!matchesTarget(trade)) continue;
      const isLong = trade.side === 'LONG';
      const openKey = `inspect-open-${trade.id}`;
      selectedKeys.add(openKey);
      events.push({
        timeMs: normalizeBarEventTimeMs(trade.openedAtMs, candles, intervalMs),
        price: trade.entryPrice,
        label: isLong ? '开多' : '开空',
        shortLabel: isLong ? '多' : '空',
        side: isLong ? 'buy' : 'sell',
        key: openKey,
        color: isLong ? '#089981' : '#f23645',
      });

      if (trade.closedAtMs != null && trade.exitPrice != null) {
        const closeKey = `inspect-close-${trade.id}`;
        selectedKeys.add(closeKey);
        const reasonLabel = closeReasonShortLabel(trade.closeReason);
        events.push({
          timeMs: normalizeBarEventTimeMs(trade.closedAtMs, candles, intervalMs),
          price: trade.exitPrice,
          label: reasonLabel,
          shortLabel: reasonLabel,
          side: isLong ? 'sell' : 'buy',
          key: closeKey,
          color:
            trade.closeReason === 'LIQUIDATION'
              ? '#f59e0b'
              : trade.realizedPnl >= 0
                ? '#089981'
                : '#f23645',
        });
      }
    }
  } else {
    for (const pos of openPositions) {
      if (!matchesTarget(pos)) continue;
      if (!isVisibleLiveTime(pos.openedAtMs)) continue;

      const isLong = pos.side === 'LONG';
      const openKey = `open-${pos.id}`;
      selectedKeys.add(openKey);
      events.push({
        timeMs: normalizeBarEventTimeMs(pos.openedAtMs, candles, intervalMs),
        price: pos.entryPrice,
        label: isLong ? '开多' : '开空',
        shortLabel: isLong ? '多' : '空',
        side: isLong ? 'buy' : 'sell',
        key: openKey,
        color: isLong ? '#089981' : '#f23645',
      });
    }

    for (const pos of closedPositions) {
      if (!matchesTarget(pos)) continue;
      if (isVisibleLiveTime(pos.openedAtMs)) {
        const isLong = pos.side === 'LONG';
        events.push({
          timeMs: normalizeBarEventTimeMs(pos.openedAtMs, candles, intervalMs),
          price: pos.entryPrice,
          label: isLong ? '开多' : '开空',
          shortLabel: isLong ? '多' : '空',
          side: isLong ? 'buy' : 'sell',
          key: `closed-open-${pos.id}`,
          color: isLong ? '#089981' : '#f23645',
        });
      }
      if (
        pos.closedAtMs != null &&
        pos.exitPrice != null &&
        isVisibleLiveTime(pos.closedAtMs)
      ) {
        const isLong = pos.side === 'LONG';
        const reasonLabel = closeReasonShortLabel(pos.closeReason);
        events.push({
          timeMs: normalizeBarEventTimeMs(pos.closedAtMs, candles, intervalMs),
          price: pos.exitPrice,
          label: reasonLabel,
          shortLabel: reasonLabel,
          side: isLong ? 'sell' : 'buy',
          key: `closed-exit-${pos.id}`,
          color:
            pos.closeReason === 'LIQUIDATION'
              ? '#f59e0b'
              : pos.realizedPnl >= 0
                ? '#089981'
                : '#f23645',
        });
      }
    }
  }

  events.sort((a, b) => a.timeMs - b.timeMs);

  const { markers, pricePoints } = buildTradeMarkers(
    events,
    selectedKeys,
    false,
    timeframe,
    candles,
    precision,
    true
  );

  return { levels: [], markers, pricePoints };
}
