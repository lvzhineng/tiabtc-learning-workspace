import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveSimConflicts } from './sim-intrabar';
import { updateSimHistory, type SimHistory, type EquityIndex } from './sim-history';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import { toast } from '@/ui/feedback/toast';
import { readLocalUiState, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import {
  cancelSimOrder,
  closeSimPosition,
  deleteSimRecord,
  fetchSimRecord,
  fetchSimState,
  modifySimOrder,
  modifySimPosition,
  placeSimOrder,
  resetSimAccount,
  saveSimRecord,
  settleSimEvents,
  updateSimRecord,
  updateSimSettings,
} from '@/api/sim-trading-api';
import {
  buildSimChartOverlay,
  computeAccountMetrics,
  normalizeSimQuoteSource,
  simMarkKey,
} from './sim-math';
import {
  advanceScopeSettlementCursor,
  getLastPartialCloseTimes,
  lastScopeSettlement,
  matchSimEventsForCandles,
  type MatchSimEventsResult,
} from './sim-matcher';
import type {
  SimAccount,
  SimAccountMetrics,
  SimChartOverlay,
  SimMarket,
  SimModifyOrderPayload,
  SimModifyPositionPayload,
  SimOrderMutationResponse,
  SimPlaceOrderPayload,
  SimPlaceOrderResponse,
  SimPositionMutationResponse,
  SimQuoteSource,
  SimRecordContext,
  SimSavedRecord,
  SimSaveRecordPayload,
  SimSaveRecordResponse,
  SimStateResponse,
  SimUpdateRecordPayload,
  SimUpdateRecordResponse,
  SimUpdateSettingsPayload,
} from './sim-types';

export interface UseSimTradingParams {
  market: SimMarket;
  quoteSource?: SimQuoteSource;
  symbol: string;
  timeframe: ReviewTimeframe;
  visibleCandles: Candlestick[];
  replayActive: boolean;
  replayStartMs: number | null;
  replayCursorMs: number | null;
  /**
   * Whether simulated trading is permitted in this workspace (e.g. `!tradeSetup`).
   * While `enabled` is true, state is loaded once and background auto-settlement +
   * `minAllowedBackstepTimeMs` remain active even when `panelOpen` is false.
   */
  enabled: boolean;
  /**
   * Whether the simulated trading panel/overlay UI is expanded.
   * Defaults to `enabled` for backward compatibility.
   */
  panelOpen?: boolean;
  pricePrecision?: number;
  /**
   * Optional callback notified when account defaultLeverage is loaded, reset, or updated.
   */
  onDefaultLeverageSync?: (
    defaultLeverage: number,
    reason: 'load' | 'reset' | 'settings'
  ) => void;
}

export type PlaceSimOrderInput = Omit<
  SimPlaceOrderPayload,
  'market' | 'quoteSource' | 'symbol' | 'timeMs'
>;

export interface CloseSimPositionOptions {
  ratio?: number;
}

export type SaveSimRecordInput = Omit<
  SimSaveRecordPayload,
  'markPrices' | 'markTimes' | 'timeMs' | 'context'
> & {
  timeMs?: number;
  context?: SimRecordContext | null;
};

export interface UseSimTradingResult {
  state: SimStateResponse | null;
  loading: boolean;
  busy: boolean;
  mutating: boolean;
  settlementFailed: boolean;
  checkingIntrabar: boolean;
  retrySettlement: () => void;
  error: string | null;
  metrics: SimAccountMetrics | null;
  equityIndex?: EquityIndex;
  currentMarkPrice: number | null;
  markPricesByKey: Record<string, number>;
  /**
   * Minimum allowed replay cursor completion timestamp for ArrowLeft on the
   * current (market, quoteSource, symbol). Block backstep whenever
   * `previousCursor < minAllowedBackstepTimeMs`.
   */
  minAllowedBackstepTimeMs: number | null;
  hasActiveExposure: boolean;
  overlay: SimChartOverlay;
  inspectedRecord: SimSavedRecord | null;
  loadingRecord: boolean;
  inspectRecord: (recordId: string) => Promise<SimSavedRecord | null>;
  clearInspectedRecord: () => void;
  refresh: () => Promise<SimStateResponse | null>;
  placeOrder: (input: PlaceSimOrderInput) => Promise<SimPlaceOrderResponse>;
  modifyOrder: (
    orderId: string,
    payload: SimModifyOrderPayload
  ) => Promise<SimOrderMutationResponse>;
  cancelOrder: (orderId: string) => Promise<SimStateResponse | null>;
  modifyPosition: (
    positionId: string,
    payload: SimModifyPositionPayload
  ) => Promise<SimPositionMutationResponse>;
  closePosition: (
    positionId: string,
    options?: CloseSimPositionOptions
  ) => Promise<SimPositionMutationResponse | null>;
  closeAllPositions: (filter?: {
    market?: SimMarket;
    quoteSource?: SimQuoteSource;
    symbol?: string;
  }) => Promise<SimStateResponse | null>;
  saveRecord: (input: SaveSimRecordInput) => Promise<SimSaveRecordResponse>;
  updateRecord: (
    recordId: string,
    payload: SimUpdateRecordPayload
  ) => Promise<SimUpdateRecordResponse>;
  deleteRecord: (recordId: string) => Promise<void>;
  resetAccount: () => Promise<SimStateResponse>;
  updateSettings: (payload: SimUpdateSettingsPayload) => Promise<SimAccount>;
}

const REPLAY_QUOTES_STORAGE_KEY = 'tiabtc-sim-replay-quotes-v1';
const SCOPE_QUOTES_STORAGE_KEY = 'tiabtc-sim-scope-quotes-v1';
const SETTLED_WATERMARKS_STORAGE_KEY = 'tiabtc-sim-settled-watermarks-v1';
const MAX_SETTLED_WATERMARKS = 64;
const MAX_SCOPE_QUOTES = 64;

interface StoredReplayQuote {
  price: number;
  time: number;
}

function loadQuoteMapFromStorage(
  storageKey: string,
  maxEntries?: number
): Map<string, StoredReplayQuote> {
  const map = new Map<string, StoredReplayQuote>();
  if (typeof window === 'undefined') return map;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || !entry || typeof entry !== 'object') continue;
      const candidate = entry as { price?: unknown; time?: unknown };
      if (
        typeof candidate.price === 'number' &&
        Number.isFinite(candidate.price) &&
        candidate.price > 0 &&
        typeof candidate.time === 'number' &&
        Number.isFinite(candidate.time) &&
        candidate.time > 0
      ) {
        map.set(id, { price: candidate.price, time: candidate.time });
      }
    }
    if (maxEntries != null) {
      while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
      }
    }
  } catch {
    // Ignore storage parse/access errors
  }
  return map;
}

const replayQuotes = loadQuoteMapFromStorage(REPLAY_QUOTES_STORAGE_KEY);
const scopeReplayQuotes = loadQuoteMapFromStorage(
  SCOPE_QUOTES_STORAGE_KEY,
  MAX_SCOPE_QUOTES
);

function persistQuoteMapToStorage(
  map: Map<string, StoredReplayQuote>,
  storageKey: string,
  maxEntries?: number
): void {
  if (typeof window === 'undefined') return;
  try {
    if (maxEntries != null) {
      while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
      }
    }
    if (map.size === 0) {
      window.sessionStorage.removeItem(storageKey);
      return;
    }
    const obj: Record<string, StoredReplayQuote> = {};
    for (const [id, quote] of map.entries()) {
      obj[id] = quote;
    }
    window.sessionStorage.setItem(storageKey, JSON.stringify(obj));
  } catch {
    // Ignore storage quota/access errors
  }
}

function persistReplayQuotesToSession() {
  persistQuoteMapToStorage(replayQuotes, REPLAY_QUOTES_STORAGE_KEY);
}

function persistScopeReplayQuotesToSession() {
  persistQuoteMapToStorage(
    scopeReplayQuotes,
    SCOPE_QUOTES_STORAGE_KEY,
    MAX_SCOPE_QUOTES
  );
}

const settledByScope = new Map(
  Object.entries(readLocalUiState(SETTLED_WATERMARKS_STORAGE_KEY))
    .filter((entry): entry is [string, number] =>
      Boolean(entry[0]) && typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0
    )
    .slice(-MAX_SETTLED_WATERMARKS)
);

function syncSettledWatermarksToStorage(before: Map<string, number>): void {
  let changed = settledByScope.size !== before.size;
  const touchedKeys: string[] = [];
  for (const [k, ts] of settledByScope.entries()) {
    if (before.get(k) !== ts) {
      changed = true;
      touchedKeys.push(k);
    }
  }
  if (!changed) return;
  for (const k of touchedKeys) {
    const ts = settledByScope.get(k);
    if (ts !== undefined) {
      settledByScope.delete(k);
      settledByScope.set(k, ts);
    }
  }
  while (settledByScope.size > MAX_SETTLED_WATERMARKS) {
    const oldestKey = settledByScope.keys().next().value;
    if (oldestKey === undefined) break;
    settledByScope.delete(oldestKey);
  }
  writeLocalUiState(SETTLED_WATERMARKS_STORAGE_KEY, Object.fromEntries(settledByScope));
}

function commitScopeWatermark(scopeKey: string, watermarkMs: number): void {
  const prev = settledByScope.get(scopeKey);
  if (prev !== undefined && prev >= watermarkMs) return;
  const before = new Map(settledByScope);
  settledByScope.set(scopeKey, watermarkMs);
  syncSettledWatermarksToStorage(before);
}

export function clearStoredSimSessionState(): void {
  replayQuotes.clear();
  scopeReplayQuotes.clear();
  settledByScope.clear();
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(REPLAY_QUOTES_STORAGE_KEY);
    window.sessionStorage?.removeItem(SCOPE_QUOTES_STORAGE_KEY);
    window.sessionStorage?.removeItem(SETTLED_WATERMARKS_STORAGE_KEY);
  } catch {
    // Local storage may still be available even if session storage is blocked.
  }
  try {
    window.localStorage?.removeItem(SETTLED_WATERMARKS_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
}

const EMPTY_OVERLAY: SimChartOverlay = {
  levels: [],
  markers: [],
  pricePoints: [],
};

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function useSimTrading({
  market,
  quoteSource,
  symbol,
  timeframe,
  visibleCandles,
  replayActive,
  replayStartMs,
  replayCursorMs,
  enabled,
  panelOpen,
  pricePrecision,
  onDefaultLeverageSync,
}: UseSimTradingParams): UseSimTradingResult {
  const activeQuoteSource = normalizeSimQuoteSource(market, quoteSource);
  const isPanelOpen = panelOpen ?? enabled;
  const [state, setState] = useState<SimStateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyCount, setBusyCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [inspectedRecord, setInspectedRecord] = useState<SimSavedRecord | null>(
    null
  );
  const [loadingRecord, setLoadingRecord] = useState(false);

  const stateRef = useRef<SimStateResponse | null>(null);
  stateRef.current = state;

  const onDefaultLeverageSyncRef = useRef(onDefaultLeverageSync);
  onDefaultLeverageSyncRef.current = onDefaultLeverageSync;

  const mutationInFlightRef = useRef(false);

  const [checkingIntrabar, setCheckingIntrabar] = useState(false);
  const detailRequest = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detailRequest.current?.abort();
    };
  }, []);

  const loadedOnceRef = useRef(false);

  const symbolCandles = useMemo(
    () => visibleCandles.filter((bar) => bar.symbol === symbol && bar.interval === timeframe),
    [visibleCandles, symbol, timeframe]
  );
  const key = simMarkKey(market, symbol, activeQuoteSource);
  const lastBar = symbolCandles.at(-1);
  const currentMarkPrice =
    enabled &&
    replayActive &&
    replayCursorMs != null &&
    lastBar &&
    lastBar.timestampMs < replayCursorMs &&
    lastBar.timestampMs + timeframeMs(timeframe) >= replayCursorMs &&
    Number.isFinite(lastBar.close) &&
    lastBar.close > 0
      ? lastBar.close
      : null;

  // Only keep actual replay quotes for live positions & pending-order scopes across
  // workspace switches and page refreshes (via sessionStorage). Browsing outside replay
  // never reprices.
  const partialCloses = useMemo(
    () => getLastPartialCloseTimes(state?.equityCurve),
    [state]
  );
  const { markPricesByKey, markTimes } = useMemo(() => {
    const prices: Record<string, number> = {};
    const times: Record<string, number> = {};
    const missing = new Set<string>();

    // First collect known scope-level replay quotes (covering pending orders too).
    for (const ord of state?.pendingOrders ?? []) {
      const scope = simMarkKey(ord.market, ord.symbol, ord.quoteSource);
      const quote =
        scope === key && replayActive
          ? currentMarkPrice != null && replayCursorMs != null
            ? { price: currentMarkPrice, time: replayCursorMs }
            : null
          : scopeReplayQuotes.get(scope);
      if (quote && quote.price > 0) {
        prices[scope] = quote.price;
        times[scope] = quote.time;
      }
    }

    // Track best known quote per scope from existing open-position replayQuotes so a
    // newly filled 2nd position on the same scope inherits the scope quote instead of
    // wiping markPricesByKey[scope] for all positions on that symbol.
    const scopeBestPosQuote = new Map<string, StoredReplayQuote>();
    for (const pos of state?.openPositions ?? []) {
      const scope = simMarkKey(pos.market, pos.symbol, pos.quoteSource);
      const q = replayQuotes.get(pos.id) ?? scopeReplayQuotes.get(scope);
      if (!q) continue;
      const existingBest = scopeBestPosQuote.get(scope);
      if (!existingBest || q.time > existingBest.time) {
        scopeBestPosQuote.set(scope, q);
      }
    }

    for (const pos of state?.openPositions ?? []) {
      const scope = simMarkKey(pos.market, pos.symbol, pos.quoteSource);
      const quote =
        scope === key && replayActive
          ? currentMarkPrice != null && replayCursorMs != null
            ? { price: currentMarkPrice, time: replayCursorMs }
            : null
          : replayQuotes.get(pos.id) ??
            scopeReplayQuotes.get(scope) ??
            scopeBestPosQuote.get(scope);
      if (quote && quote.time >= (partialCloses.get(pos.id) ?? pos.openedAtMs)) {
        if (times[scope] == null || quote.time >= times[scope]) {
          prices[scope] = quote.price;
          times[scope] = quote.time;
        }
      } else {
        missing.add(scope);
      }
    }
    for (const scope of missing) {
      delete prices[scope];
      delete times[scope];
    }
    return { markPricesByKey: prices, markTimes: times };
  }, [state, key, currentMarkPrice, replayActive, replayCursorMs, partialCloses]);

  useEffect(() => {
    if (!state || !enabled) return;
    let posChanged = false;
    let scopeChanged = false;
    const ids = new Set(state.openPositions.map((p) => p.id));
    for (const id of [...replayQuotes.keys()]) {
      if (!ids.has(id)) {
        replayQuotes.delete(id);
        posChanged = true;
      }
    }

    if (replayActive && currentMarkPrice != null && replayCursorMs != null) {
      const prevScope = scopeReplayQuotes.get(key);
      if (
        !prevScope ||
        prevScope.price !== currentMarkPrice ||
        prevScope.time !== replayCursorMs
      ) {
        scopeReplayQuotes.delete(key);
        scopeReplayQuotes.set(key, {
          price: currentMarkPrice,
          time: replayCursorMs,
        });
        scopeChanged = true;
      }
    }

    for (const pos of state.openPositions) {
      if (simMarkKey(pos.market, pos.symbol, pos.quoteSource) !== key || !replayActive) {
        continue;
      }
      const minTime = partialCloses.get(pos.id) ?? pos.openedAtMs;
      if (
        currentMarkPrice != null &&
        replayCursorMs != null &&
        replayCursorMs >= minTime
      ) {
        const prev = replayQuotes.get(pos.id);
        if (!prev || prev.price !== currentMarkPrice || prev.time !== replayCursorMs) {
          replayQuotes.set(pos.id, { price: currentMarkPrice, time: replayCursorMs });
          posChanged = true;
        }
      } else if (replayCursorMs != null && replayCursorMs < minTime) {
        if (replayQuotes.delete(pos.id)) {
          posChanged = true;
        }
      }
    }
    if (posChanged) {
      persistReplayQuotesToSession();
    }
    if (scopeChanged) {
      persistScopeReplayQuotesToSession();
    }
  }, [state, enabled, key, currentMarkPrice, replayActive, replayCursorMs, partialCloses]);

  const refresh = useCallback(async (): Promise<SimStateResponse | null> => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchSimState();
      if (!mountedRef.current) return null;
      const firstLoad = !loadedOnceRef.current;
      stateRef.current = next;
      setState(next);
      loadedOnceRef.current = true;
      if (firstLoad && Number.isFinite(next.account.defaultLeverage)) {
        onDefaultLeverageSyncRef.current?.(
          Math.round(next.account.defaultLeverage),
          'load'
        );
      }
      return next;
    } catch (err) {
      if (!mountedRef.current) return null;
      const msg = getErrorMessage(err, '加载模拟交易状态失败');
      setError(msg);
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  // Lazy load on first enable (StrictMode-safe: only mark loaded on success)
  useEffect(() => {
    if (!enabled || loadedOnceRef.current || stateRef.current !== null) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchSimState(controller.signal)
      .then((next) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        loadedOnceRef.current = true;
        stateRef.current = next;
        setState(next);
        if (Number.isFinite(next.account.defaultLeverage)) {
          onDefaultLeverageSyncRef.current?.(
            Math.round(next.account.defaultLeverage),
            'load'
          );
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setError(getErrorMessage(err, '加载模拟交易状态失败'));
      })
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) {
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [enabled]);

  // Automatic serialized replay settlement (remains active when panel collapsed)
  const pendingSettleQueueRef = useRef<
    Array<{
      market: SimMarket;
      quoteSource: SimQuoteSource;
      symbol: string;
      timeframe: ReviewTimeframe;
      scopeKey: string;
      watermarkMs: number;
      resolved?: MatchSimEventsResult;
      candles: Candlestick[];
    }>
  >([]);
  // Tracks bars enqueued in pendingSettleQueueRef without committing them to
  // settledByScope/localStorage until matching or /settle actually succeeds.
  const queuedWatermarksRef = useRef<Map<string, number>>(new Map());
  const settlingRef = useRef(false);
  const [settlementFailed, setSettlementFailed] = useState(false);
  const failedRef = useRef(false);

  const drainSettleQueue = useCallback(async () => {
    if (settlingRef.current || mutationInFlightRef.current || failedRef.current) return;
    settlingRef.current = true;
    try {
      while (pendingSettleQueueRef.current.length > 0 && mountedRef.current) {
        const batch = pendingSettleQueueRef.current.shift()!;
        const current = stateRef.current;
        if (!current) continue;
        const commitBatch = () => {
          commitScopeWatermark(batch.scopeKey, batch.watermarkMs);
          // A newer batch for this scope may already be waiting.
          if (queuedWatermarksRef.current.get(batch.scopeKey) === batch.watermarkMs) {
            queuedWatermarksRef.current.delete(batch.scopeKey);
          }
        };

        const hasTarget =
          current.openPositions.some(
            (p) =>
              p.market === batch.market &&
              p.symbol === batch.symbol &&
              normalizeSimQuoteSource(p.market, p.quoteSource) === batch.quoteSource
          ) ||
          current.pendingOrders.some(
            (o) =>
              o.market === batch.market &&
              o.symbol === batch.symbol &&
              normalizeSimQuoteSource(o.market, o.quoteSource) === batch.quoteSource
          );
        if (!hasTarget) {
          commitBatch();
          continue;
        }

        const partialTimes = getLastPartialCloseTimes(current.equityCurve);
        const params = {
          settledThroughMs: lastScopeSettlement(
            settledByScope, `${simMarkKey(batch.market, batch.symbol, batch.quoteSource)}:`
          ),
          market: batch.market,
          quoteSource: batch.quoteSource,
          symbol: batch.symbol,
          candles: batch.candles,
          openPositions: current.openPositions.map((pos) => {
            const since = partialTimes.get(pos.id);
            return since == null ? pos : { ...pos, openedAtMs: since };
          }),
          pendingOrders: current.pendingOrders,
          timeframe: batch.timeframe,
        };
        const coarse = batch.resolved ?? matchSimEventsForCandles(params);

        if (coarse.events.length === 0) {
          commitBatch();
          continue;
        }

        setBusyCount((count) => count + 1);
        try {
          if (!batch.resolved && coarse.notifications.some(n => n.closeReason === 'TP_SL_CONFLICT_SL')) {
            const controller = new AbortController();
            detailRequest.current = controller;
            setCheckingIntrabar(true);
            const timer = setTimeout(() => controller.abort(), 10_000);
            try {
              batch.resolved = await resolveSimConflicts(params, coarse, controller.signal);
            } finally {
              clearTimeout(timer);
              detailRequest.current = null;
              if (mountedRef.current) setCheckingIntrabar(false);
            }
            if (!mountedRef.current) return;
          }
          // Retries must submit the same prices and times, even after a data refresh.
          const { events, notifications } = batch.resolved ?? coarse;
          const response = await settleSimEvents(events);
          commitBatch();
          const lastBatchBar = batch.candles[batch.candles.length - 1];
          if (
            lastBatchBar &&
            Number.isFinite(lastBatchBar.close) &&
            lastBatchBar.close > 0
          ) {
            const batchMarkKey = simMarkKey(
              batch.market,
              batch.symbol,
              batch.quoteSource
            );
            scopeReplayQuotes.delete(batchMarkKey);
            scopeReplayQuotes.set(batchMarkKey, {
              price: lastBatchBar.close,
              time: batch.watermarkMs,
            });
            persistScopeReplayQuotesToSession();
          }
          if (!mountedRef.current) return;
          stateRef.current = response.state;
          setState(response.state);
          if (response.appliedCount === events.length) {
            for (const item of notifications) {
              toast[item.type](item.message);
            }
          } else {
            toast.info('部分委托未成交或已处理，已同步最新账户状态');
          }
        } catch (err) {
          if (!mountedRef.current) return;
          pendingSettleQueueRef.current.unshift(batch);
          failedRef.current = true;
          setSettlementFailed(true);
          const msg = getErrorMessage(err, '模拟撮合结算失败');
          setError(msg);
          toast.error(msg);
          return;
        } finally {
          if (mountedRef.current) setBusyCount((count) => count - 1);
        }
      }
    } finally {
      settlingRef.current = false;
    }
  }, []);

  const retrySettlement = useCallback(() => {
    failedRef.current = false;
    setSettlementFailed(false);
    setError(null);
    void drainSettleQueue();
  }, [drainSettleQueue]);

  useEffect(() => {
    if (!enabled || !replayActive || replayCursorMs == null || !state || !lastBar) {
      return;
    }

    const scopePrefix = `${market}:${activeQuoteSource}:${symbol}:`;
    const scopeKey = `${scopePrefix}${timeframe}`;
    const beforeWatermarks = new Map(settledByScope);
    const newlyRevealed = advanceScopeSettlementCursor({
      settledByScope,
      queuedWatermarks: queuedWatermarksRef.current,
      deferCommitOnReturn: true,
      market,
      quoteSource: activeQuoteSource,
      symbol,
      timeframe,
      replayCursorMs,
      candles: symbolCandles,
      openPositions: state.openPositions,
      pendingOrders: state.pendingOrders,
      equityCurve: state.equityCurve,
      mutationInFlight: mutationInFlightRef.current,
    });
    syncSettledWatermarksToStorage(beforeWatermarks);

    if (newlyRevealed.length === 0) return;

    const watermarkMs =
      newlyRevealed[newlyRevealed.length - 1].timestampMs + timeframeMs(timeframe);
    queuedWatermarksRef.current.set(scopeKey, watermarkMs);
    pendingSettleQueueRef.current.push({
      market,
      quoteSource: activeQuoteSource,
      symbol,
      timeframe,
      scopeKey,
      watermarkMs,
      candles: newlyRevealed,
    });
    void drainSettleQueue();
  }, [
    enabled,
    replayActive,
    replayCursorMs,
    market,
    activeQuoteSource,
    symbol,
    timeframe,
    symbolCandles,
    lastBar,
    state,
    drainSettleQueue,
  ]);

  const runMutation = useCallback(
    async <T,>(
      action: () => Promise<T>,
      fallbackError: string,
      options?: { exclusive?: boolean; allowWhenFailed?: boolean }
    ): Promise<T> => {
      const exclusive = options?.exclusive ?? true;
      const allowWhenFailed = options?.allowWhenFailed ?? false;
      if (
        exclusive &&
        (mutationInFlightRef.current ||
          settlingRef.current ||
          (!allowWhenFailed && failedRef.current))
      ) {
        const busyMsg =
          !allowWhenFailed && failedRef.current
            ? '存在未完成的撮合结算，请先重试结算或重置账户'
            : settlingRef.current
              ? '模拟账户正在结算，请稍后重试'
              : '模拟操作处理中，请稍候';
        if (
          mountedRef.current &&
          (settlingRef.current || (!allowWhenFailed && failedRef.current))
        ) {
          toast.info(busyMsg);
        }
        throw new Error(busyMsg);
      }
      if (exclusive) {
        mutationInFlightRef.current = true;
      }
      setBusyCount((count) => count + 1);
      if (exclusive || !failedRef.current) {
        setError(null);
      }
      try {
        return await action();
      } catch (err) {
        const msg = getErrorMessage(err, fallbackError);
        if (mountedRef.current) {
          if (exclusive || !failedRef.current) {
            setError(msg);
          }
          toast.error(msg);
        }
        throw err;
      } finally {
        if (exclusive) {
          mutationInFlightRef.current = false;
          if (mountedRef.current) void drainSettleQueue();
        }
        if (mountedRef.current) {
          setBusyCount((count) => Math.max(0, count - 1));
        }
      }
    },
    [drainSettleQueue]
  );

  const placeOrder = useCallback(
    (input: PlaceSimOrderInput): Promise<SimPlaceOrderResponse> =>
      runMutation(async () => {
        if (!stateRef.current || currentMarkPrice == null || replayCursorMs == null) {
          throw new Error('请等待当前品种的回放报价加载完成');
        }
        const payload: SimPlaceOrderPayload = {
          ...input,
          market,
          quoteSource: activeQuoteSource,
          symbol,
          timeMs: replayCursorMs,
          ...(input.orderType === 'MARKET' ? { price: currentMarkPrice } : {}),
          ...(input.orderType === 'STOP'
            ? { markPrice: input.markPrice ?? currentMarkPrice }
            : {}),
        };
        const res = await placeSimOrder(payload);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '模拟下单失败'),
    [market, activeQuoteSource, symbol, currentMarkPrice, replayCursorMs, runMutation]
  );

  const modifyOrder = useCallback(
    (
      orderId: string,
      payload: SimModifyOrderPayload
    ): Promise<SimOrderMutationResponse> =>
      runMutation(async () => {
        const existing = stateRef.current?.pendingOrders.find(
          (o) => o.id === orderId
        );
        let nextPayload = payload;
        if (
          existing &&
          existing.orderType === 'STOP' &&
          payload.markPrice === undefined
        ) {
          const scope = simMarkKey(
            existing.market,
            existing.symbol,
            existing.quoteSource
          );
          const candidateMark =
            scope === key && currentMarkPrice != null
              ? currentMarkPrice
              : (markPricesByKey[scope] ?? scopeReplayQuotes.get(scope)?.price);
          if (
            candidateMark != null &&
            Number.isFinite(candidateMark) &&
            candidateMark > 0
          ) {
            nextPayload = { ...payload, markPrice: candidateMark };
          }
        }
        const res = await modifySimOrder(orderId, nextPayload);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '修改模拟挂单失败'),
    [key, currentMarkPrice, markPricesByKey, runMutation]
  );

  const cancelOrder = useCallback(
    (orderId: string): Promise<SimStateResponse | null> =>
      runMutation(async () => {
        const res = await cancelSimOrder(orderId);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res.state;
      }, '撤销模拟挂单失败'),
    [runMutation]
  );

  const modifyPosition = useCallback(
    (
      positionId: string,
      payload: SimModifyPositionPayload
    ): Promise<SimPositionMutationResponse> =>
      runMutation(async () => {
        const existing = stateRef.current?.openPositions.find(
          (p) => p.id === positionId
        );
        let nextPayload = payload;
        if (
          existing &&
          payload.markPrice === undefined &&
          ('tpPrice' in payload || 'slPrice' in payload)
        ) {
          const scope = simMarkKey(
            existing.market,
            existing.symbol,
            existing.quoteSource
          );
          const candidateMark =
            markPricesByKey[scope] ?? scopeReplayQuotes.get(scope)?.price;
          if (
            candidateMark != null &&
            Number.isFinite(candidateMark) &&
            candidateMark > 0
          ) {
            nextPayload = { ...payload, markPrice: candidateMark };
          }
        }
        const res = await modifySimPosition(positionId, nextPayload);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '修改模拟仓位失败'),
    [markPricesByKey, runMutation]
  );

  const closePosition = useCallback(
    (
      positionId: string,
      options?: CloseSimPositionOptions
    ): Promise<SimPositionMutationResponse | null> =>
      runMutation(async () => {
        const existing = stateRef.current?.openPositions.find(
          (p) => p.id === positionId
        );
        if (!existing) throw new Error('模拟持仓已变更，请刷新后重试');
        const scope = simMarkKey(
          existing.market,
          existing.symbol,
          existing.quoteSource
        );
        if (!markPricesByKey[scope]) throw new Error('请先打开该品种回放获取报价');
        const res = await closeSimPosition(positionId, {
          exitPrice: markPricesByKey[scope],
          ratio: options?.ratio,
          timeMs: markTimes[scope],
        });
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '模拟平仓失败'),
    [markPricesByKey, markTimes, runMutation]
  );

  const closeAllPositions = useCallback(
    (filter?: {
      market?: SimMarket;
      quoteSource?: SimQuoteSource;
      symbol?: string;
    }): Promise<SimStateResponse | null> =>
      runMutation(async () => {
        const current = stateRef.current;
        if (!current) return null;
        const targets = current.openPositions.filter(
          (pos) =>
            (!filter?.market || pos.market === filter.market) &&
            (!filter?.quoteSource ||
              normalizeSimQuoteSource(pos.market, pos.quoteSource) ===
                filter.quoteSource) &&
            (!filter?.symbol || pos.symbol === filter.symbol)
        );
        if (targets.length === 0) return current;

        const events = targets.map((pos) => {
          const scope = simMarkKey(pos.market, pos.symbol, pos.quoteSource);
          if (!markPricesByKey[scope]) {
            throw new Error(`请先打开 ${pos.symbol} 回放获取报价`);
          }
          return {
            type: 'CLOSE_POSITION' as const,
            positionId: pos.id,
            exitPrice: markPricesByKey[scope],
            timeMs: markTimes[scope],
            closeReason: 'MANUAL' as const,
          };
        });
        const res = await settleSimEvents(events);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res.state;
      }, '一键全平失败'),
    [markPricesByKey, markTimes, runMutation]
  );

  const saveRecord = useCallback(
    (input: SaveSimRecordInput): Promise<SimSaveRecordResponse> =>
      runMutation(async () => {
        const defaultContext: SimRecordContext = {
          market,
          quoteSource: activeQuoteSource,
          symbol,
          timeframe,
          replayStartMs,
          replayCursorMs,
        };
        const res = await saveSimRecord({
          ...input,
          markPrices: markPricesByKey,
          markTimes,
          timeMs: input.timeMs ?? replayCursorMs ?? Date.now(),
          context: input.context !== undefined ? input.context : defaultContext,
        });
        if (input.saveMode === 'archive_reset') {
          pendingSettleQueueRef.current = [];
          queuedWatermarksRef.current.clear();
          clearStoredSimSessionState();
        }
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '保存模拟记录失败'),
    [
      market,
      activeQuoteSource,
      symbol,
      timeframe,
      replayStartMs,
      replayCursorMs,
      markPricesByKey,
      markTimes,
      runMutation,
    ]
  );

  const updateRecord = useCallback(
    (
      recordId: string,
      payload: SimUpdateRecordPayload
    ): Promise<SimUpdateRecordResponse> =>
      runMutation(
        async () => {
          const res = await updateSimRecord(recordId, payload);
          if (mountedRef.current) {
            setState((prev) => {
              if (!prev) return prev;
              const nextState: SimStateResponse = {
                ...prev,
                savedRecords: prev.savedRecords.map((item) =>
                  item.id === recordId
                    ? {
                        ...item,
                        title: res.record.title,
                        summaryNote: res.record.summaryNote,
                        updatedAt: res.record.updatedAt,
                      }
                    : item
                ),
              };
              stateRef.current = nextState;
              return nextState;
            });
            setInspectedRecord((prev) =>
              prev && prev.id === recordId ? res.record : prev
            );
          }
          return res;
        },
        '更新模拟记录失败',
        { exclusive: false }
      ),
    [runMutation]
  );

  const deleteRecord = useCallback(
    (recordId: string): Promise<void> =>
      runMutation(
        async () => {
          await deleteSimRecord(recordId);
          if (mountedRef.current) {
            setState((prev) => {
              if (!prev) return prev;
              const nextState: SimStateResponse = {
                ...prev,
                savedRecords: prev.savedRecords.filter(
                  (item) => item.id !== recordId
                ),
              };
              stateRef.current = nextState;
              return nextState;
            });
            setInspectedRecord((prev) =>
              prev && prev.id === recordId ? null : prev
            );
          }
        },
        '删除模拟记录失败',
        { exclusive: false }
      ),
    [runMutation]
  );

  const resetAccount = useCallback(
    (): Promise<SimStateResponse> =>
      runMutation(
        async () => {
          const res = await resetSimAccount();
          failedRef.current = false;
          pendingSettleQueueRef.current = [];
          queuedWatermarksRef.current.clear();
          clearStoredSimSessionState();
          if (mountedRef.current) {
            setSettlementFailed(false);
            stateRef.current = res.state;
            setState(res.state);
            if (Number.isFinite(res.state.account.defaultLeverage)) {
              onDefaultLeverageSyncRef.current?.(
                Math.round(res.state.account.defaultLeverage),
                'reset'
              );
            }
          }
          return res.state;
        },
        '重置模拟账户失败',
        { exclusive: true, allowWhenFailed: true }
      ),
    [runMutation]
  );

  const updateSettings = useCallback(
    (payload: SimUpdateSettingsPayload): Promise<SimAccount> =>
      runMutation(async () => {
        const res = await updateSimSettings(payload);
        if (mountedRef.current) {
          setState((prev) => {
            if (!prev) return prev;
            const nextState: SimStateResponse = {
              ...prev,
              account: res.account,
            };
            stateRef.current = nextState;
            return nextState;
          });
          if (
            payload.defaultLeverage !== undefined &&
            Number.isFinite(res.account.defaultLeverage)
          ) {
            onDefaultLeverageSyncRef.current?.(
              Math.round(res.account.defaultLeverage),
              'settings'
            );
          }
        }
        return res.account;
      }, '保存模拟交易设置失败'),
    [runMutation]
  );

  const inspectRecord = useCallback(
    async (recordId: string): Promise<SimSavedRecord | null> => {
      setLoadingRecord(true);
      if (!failedRef.current) {
        setError(null);
      }
      try {
        const record = await fetchSimRecord(recordId);
        if (!mountedRef.current) return null;
        setInspectedRecord(record);
        return record;
      } catch (err) {
        if (!mountedRef.current) return null;
        const msg = getErrorMessage(err, '加载模拟记录详情失败');
        if (!failedRef.current) {
          setError(msg);
        }
        toast.error(msg);
        return null;
      } finally {
        if (mountedRef.current) setLoadingRecord(false);
      }
    },
    []
  );

  const clearInspectedRecord = useCallback(() => {
    setInspectedRecord(null);
  }, []);

  const priorHistory = useRef<SimHistory>();
  const history = useMemo(() => state ? updateSimHistory(
    state.closedPositions, state.account.initialBalance, state.equityCurve, priorHistory.current
  ) : undefined, [state]);
  useEffect(() => { priorHistory.current = history; }, [history]);

  const metrics = useMemo<SimAccountMetrics | null>(() => {
    if (!state) return null;
    return computeAccountMetrics(state, markPricesByKey, history);
  }, [state, markPricesByKey, history]);

  const hasActiveExposure =
    (state?.openPositions.length ?? 0) > 0 ||
    (state?.pendingOrders.length ?? 0) > 0;

  const minAllowedBackstepTimeMs = useMemo<number | null>(() => {
    if (!enabled || !state) return null;

    let maxTradeTimeMs: number | null = null;
    const consider = (ts: number | null | undefined) => {
      if (ts == null || !Number.isFinite(ts)) return;
      if (maxTradeTimeMs == null || ts > maxTradeTimeMs) {
        maxTradeTimeMs = ts;
      }
    };

    const matchesScope = (item: {
      market: SimMarket;
      quoteSource?: SimQuoteSource;
      symbol: string;
    }) =>
      item.market === market &&
      item.symbol === symbol &&
      normalizeSimQuoteSource(item.market, item.quoteSource) === activeQuoteSource;

    for (const pos of state.openPositions) {
      if (matchesScope(pos)) {
        consider(partialCloses.get(pos.id) ?? pos.openedAtMs);
      }
    }
    for (const order of state.pendingOrders) {
      if (matchesScope(order)) {
        consider(order.createdAtMs);
      }
    }
    for (const pos of state.closedPositions) {
      if (matchesScope(pos)) {
        consider(pos.openedAtMs);
        consider(pos.closedAtMs);
      }
    }

    // Trade/order timestamps are recorded in replayCursorMs (completion-time)
    // coordinates, so `maxTradeTimeMs` directly guards backstep across any timeframe.
    return maxTradeTimeMs;
  }, [enabled, state, market, activeQuoteSource, symbol, partialCloses]);

  const overlay = useMemo<SimChartOverlay>(() => {
    if (!enabled || !isPanelOpen || !state || symbolCandles.length === 0) {
      return EMPTY_OVERLAY;
    }
    return buildSimChartOverlay({
      market,
      quoteSource: activeQuoteSource,
      symbol,
      candles: symbolCandles,
      timeframe,
      openPositions: state.openPositions,
      closedPositions: state.closedPositions,
      pendingOrders: state.pendingOrders,
      currentCursorMs: replayActive ? replayCursorMs : null,
      inspectTrades: inspectedRecord?.trades ?? null,
      pricePrecision,
    });
  }, [
    enabled,
    isPanelOpen,
    state,
    symbolCandles,
    market,
    activeQuoteSource,
    symbol,
    timeframe,
    replayActive,
    replayCursorMs,
    inspectedRecord,
    pricePrecision,
  ]);

  return {
    state,
    loading,
    busy: busyCount > 0 || settlementFailed,
    checkingIntrabar,
    mutating: busyCount > 0,
    settlementFailed,
    retrySettlement,
    error,
    metrics,
    equityIndex: history?.curve,
    currentMarkPrice,
    markPricesByKey,
    minAllowedBackstepTimeMs,
    hasActiveExposure,
    overlay,
    inspectedRecord,
    loadingRecord,
    inspectRecord,
    clearInspectedRecord,
    refresh,
    placeOrder,
    modifyOrder,
    cancelOrder,
    modifyPosition,
    closePosition,
    closeAllPositions,
    saveRecord,
    updateRecord,
    deleteRecord,
    resetAccount,
    updateSettings,
  };
}
