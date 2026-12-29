import type { ReviewTimeframe } from '@/domain/timeframe';
import type { SystemMarker } from '@/chart/system-marker';
import type { TradePricePoint } from '@/chart/TradePricePrimitive';

export type SimMarket = 'perpetual' | 'cfd';
export type SimSide = 'LONG' | 'SHORT';
export type SimOrderType = 'MARKET' | 'LIMIT';
export type SimPositionStatus = 'OPEN' | 'CLOSED' | 'LIQUIDATED';
export type SimCloseReason =
  | 'MANUAL'
  | 'TP'
  | 'SL'
  | 'LIQUIDATION'
  | 'TP_SL_CONFLICT_SL'
  | 'ARCHIVE_CLOSE';
export type SimSettleCloseReason =
  | 'TP'
  | 'SL'
  | 'LIQUIDATION'
  | 'TP_SL_CONFLICT_SL';
export type SimOrderStatus = 'PENDING' | 'FILLED' | 'CANCELLED';
export type SimSaveMode = 'archive_reset' | 'snapshot';

export interface SimAccount {
  id: string;
  initialBalance: number;
  balance: number;
  feeMaker: number;
  feeTaker: number;
  defaultLeverage: number;
  createdAt: string;
  updatedAt: string;
}

export interface SimPosition {
  id: string;
  accountId: string;
  market: SimMarket;
  symbol: string;
  side: SimSide;
  status: SimPositionStatus;
  leverage: number;
  margin: number;
  initialMargin: number;
  quantity: number;
  initialQuantity: number;
  entryPrice: number;
  exitPrice: number | null;
  tpPrice: number | null;
  slPrice: number | null;
  liqPrice: number;
  openFee: number;
  closeFee: number;
  realizedPnl: number;
  riskAmount: number | null;
  closeReason: SimCloseReason | null;
  note: string;
  openedAtMs: number;
  closedAtMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SimOrder {
  id: string;
  accountId: string;
  market: SimMarket;
  symbol: string;
  side: SimSide;
  orderType: SimOrderType;
  status: SimOrderStatus;
  limitPrice: number;
  leverage: number;
  margin: number;
  quantity: number;
  tpPrice: number | null;
  slPrice: number | null;
  riskAmount: number | null;
  createdAtMs: number;
  filledAtMs: number | null;
  cancelledAtMs: number | null;
  positionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SimEquityPoint {
  id: number;
  accountId: string;
  timeMs: number;
  balance: number;
  equity: number;
  eventType: string;
  refId: string | null;
  createdAt: string;
}

export interface SimRecordContext {
  market?: SimMarket;
  symbol?: string;
  timeframe?: ReviewTimeframe;
  replayStartMs?: number | null;
  replayCursorMs?: number | null;
  [key: string]: unknown;
}

export interface SimSavedRecordSummary {
  id: string;
  title: string;
  summaryNote: string;
  saveMode: SimSaveMode;
  markets: SimMarket[];
  symbols: string[];
  initialBalance: number;
  finalEquity: number;
  realizedPnl: number;
  returnPct: number;
  totalFees: number;
  tradeCount: number;
  winCount: number;
  lossCount: number;
  winRatePct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
  context: SimRecordContext | null;
  createdAt: string;
  updatedAt: string;
}

export interface SimSavedRecord extends SimSavedRecordSummary {
  trades: SimPosition[];
  equityCurve: SimEquityPoint[];
}

export interface SimStateResponse {
  account: SimAccount;
  openPositions: SimPosition[];
  closedPositions: SimPosition[];
  pendingOrders: SimOrder[];
  equityCurve: SimEquityPoint[];
  savedRecords: SimSavedRecordSummary[];
}

export type SimSettleEvent =
  | {
      type: 'FILL_ORDER';
      orderId: string;
      fillPrice: number;
      timeMs: number;
    }
  | {
      type: 'CLOSE_POSITION';
      positionId: string;
      exitPrice: number;
      timeMs: number;
      closeReason: SimSettleCloseReason | 'MANUAL';
      orderId?: string;
    };

export interface SimClosedStats {
  tradeCount: number;
  winCount: number;
  lossCount: number;
  winRatePct: number;
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  totalFees: number;
  realizedPnl: number;
  maxDrawdownPct: number;
  maxDrawdownAmount: number;
}

export interface SimAccountMetrics {
  unpricedSymbols: string[];
  usedMargin: number;
  pendingMargin: number;
  availableBalance: number;
  unrealizedPnl: number;
  equity: number;
  totalPnl: number;
  returnPct: number;
  totalFees: number;
  tradeCount: number;
  winCount: number;
  lossCount: number;
  winRatePct: number;
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  maxDrawdownPct: number;
  maxDrawdownAmount: number;
}

export interface SimChartLevel {
  timestampMs: number;
  price: number;
  title: string;
  color: string;
  dashed?: boolean;
}

export interface SimChartOverlay {
  levels: SimChartLevel[];
  markers: SystemMarker[];
  pricePoints: TradePricePoint[];
}

export interface SimRiskSizingInput {
  riskAmount: number;
  entryPrice: number;
  slPrice: number;
  leverage: number;
  openFeeRate?: number;
  closeFeeRate?: number;
}

export interface SimRiskSizingResult {
  quantity: number;
  notional: number;
  margin: number;
}

export interface SimOrderPreviewInput {
  side: SimSide;
  entryPrice: number;
  leverage: number;
  margin?: number;
  riskAmount?: number;
  slPrice?: number | null;
  tpPrice?: number | null;
  feeRate: number;
  closeFeeRate?: number;
  availableBalance?: number;
}

export interface SimOrderPreview {
  notional: number;
  quantity: number;
  margin: number;
  openFee: number;
  liqPrice: number;
  rrRatio: number | null;
  estimatedProfit: number | null;
  /** Positive loss magnitude in U at SL price. */
  estimatedLoss: number | null;
  valid: boolean;
  error?: string;
}

export interface SimMatchNotification {
  type: 'info' | 'success' | 'warning' | 'error';
  message: string;
  timeMs: number;
  eventType: SimSettleEvent['type'];
  refId: string;
  closeReason?: SimSettleCloseReason;
}

export interface SimUpdateSettingsPayload {
  feeMaker?: number;
  feeTaker?: number;
  defaultLeverage?: number;
}

export interface SimPlaceOrderPayload {
  market: SimMarket;
  symbol: string;
  side: SimSide;
  orderType: SimOrderType;
  leverage: number;
  margin: number;
  price?: number;
  limitPrice?: number;
  tpPrice?: number | null;
  slPrice?: number | null;
  riskAmount?: number | null;
  timeMs?: number;
  note?: string;
}

export interface SimModifyPositionPayload {
  tpPrice?: number | null;
  slPrice?: number | null;
  note?: string;
}

export interface SimClosePositionPayload {
  exitPrice: number;
  ratio?: number;
  timeMs?: number;
  closeReason?: SimCloseReason;
}

export interface SimSaveRecordPayload {
  title: string;
  summaryNote?: string;
  saveMode: SimSaveMode;
  closeOpenPositions?: boolean;
  markPrices?: Record<string, number>;
  markTimes?: Record<string, number>;
  timeMs?: number;
  context?: SimRecordContext | null;
}

export interface SimUpdateRecordPayload {
  title?: string;
  summaryNote?: string;
}

export interface SimSettingsResponse {
  account: SimAccount;
}

export interface SimStateEnvelope {
  state: SimStateResponse;
}

export interface SimPlaceOrderResponse {
  state: SimStateResponse;
  position?: SimPosition;
  order?: SimOrder;
}

export interface SimPositionMutationResponse {
  state: SimStateResponse;
  position: SimPosition;
}

export interface SimSettleResponse {
  state: SimStateResponse;
  appliedCount: number;
}

export interface SimSaveRecordResponse {
  state: SimStateResponse;
  record: SimSavedRecord;
}

export interface SimUpdateRecordResponse {
  record: SimSavedRecord;
}

export interface SimDeleteRecordResponse {
  deleted: boolean;
}
