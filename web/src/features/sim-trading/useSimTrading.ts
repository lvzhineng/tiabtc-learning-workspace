import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import { toast } from '@/ui/feedback/toast';
import {
  cancelSimOrder,
  closeSimPosition,
  deleteSimRecord,
  fetchSimRecord,
  fetchSimState,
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
  simMarkKey,
} from './sim-math';
import { matchSimEventsForCandles } from './sim-matcher';
import type {
  SimAccount,
  SimAccountMetrics,
  SimChartOverlay,
  SimMarket,
  SimModifyPositionPayload,
  SimPlaceOrderPayload,
  SimPlaceOrderResponse,
  SimPositionMutationResponse,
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
}

export type PlaceSimOrderInput = Omit<
  SimPlaceOrderPayload,
  'market' | 'symbol' | 'timeMs'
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
  settlementFailed: boolean;
  retrySettlement: () => void;
  error: string | null;
  metrics: SimAccountMetrics | null;
  currentMarkPrice: number | null;
  markPricesByKey: Record<string, number>;
  /**
   * Minimum allowed replay cursor completion timestamp for ArrowLeft on the
   * current (market, symbol). Block backstep whenever `previousCursor < minAllowedBackstepTimeMs`.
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

const replayQuotes = new Map<string, { price: number; time: number }>();

function lastPartialCloses(state: SimStateResponse | null) {
  const times = new Map<string, number>();
  for (const point of state?.equityCurve ?? []) {
    if (point.refId && point.eventType === 'PARTIAL_CLOSE') {
      times.set(point.refId, point.timeMs);
    }
  }
  return times;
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
  symbol,
  timeframe,
  visibleCandles,
  replayActive,
  replayStartMs,
  replayCursorMs,
  enabled,
  panelOpen,
  pricePrecision,
}: UseSimTradingParams): UseSimTradingResult {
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

  const mutationInFlightRef = useRef(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadedOnceRef = useRef(false);

  const symbolCandles = useMemo(
    () => visibleCandles.filter((bar) => bar.symbol === symbol && bar.interval === timeframe),
    [visibleCandles, symbol, timeframe]
  );
  const key = simMarkKey(market, symbol);
  const lastBar = symbolCandles.at(-1);
  const currentMarkPrice = enabled && replayActive && replayCursorMs != null &&
    lastBar && lastBar.timestampMs < replayCursorMs &&
    lastBar.timestampMs + timeframeMs(timeframe) >= replayCursorMs &&
    Number.isFinite(lastBar.close) && lastBar.close > 0 ? lastBar.close : null;

  // Only keep actual replay quotes for live positions across workspace switches.
  // Browsing a chart outside replay must never reprice a position.
  const partialCloses = useMemo(() => lastPartialCloses(state), [state]);
  const { markPricesByKey, markTimes } = useMemo(() => {
    const prices: Record<string, number> = {};
    const times: Record<string, number> = {};
    const missing = new Set<string>();
    for (const pos of state?.openPositions ?? []) {
      const scope = simMarkKey(pos.market, pos.symbol);
      const quote = scope === key && replayActive
        ? currentMarkPrice != null && replayCursorMs != null
          ? { price: currentMarkPrice, time: replayCursorMs } : null
        : replayQuotes.get(pos.id);
      if (quote && quote.time >= (partialCloses.get(pos.id) ?? pos.openedAtMs)) {
        prices[scope] = quote.price;
        times[scope] = quote.time;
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
    const ids = new Set(state.openPositions.map((p) => p.id));
    for (const id of replayQuotes.keys()) {
      if (!ids.has(id)) replayQuotes.delete(id);
    }
    for (const pos of state.openPositions) {
      if (simMarkKey(pos.market, pos.symbol) !== key || !replayActive) continue;
      if (currentMarkPrice != null && replayCursorMs != null && replayCursorMs >= pos.openedAtMs) {
        replayQuotes.set(pos.id, { price: currentMarkPrice, time: replayCursorMs });
      } else {
        replayQuotes.delete(pos.id);
      }
    }
  }, [state, enabled, key, currentMarkPrice, replayActive, replayCursorMs]);

  const refresh = useCallback(async (): Promise<SimStateResponse | null> => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchSimState();
      if (!mountedRef.current) return null;
      stateRef.current = next;
      setState(next);
      loadedOnceRef.current = true;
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
  const lastSettledBarRef = useRef<{ key: string; timestampMs: number } | null>(
    null
  );
  const pendingSettleQueueRef = useRef<
    Array<{
      market: SimMarket;
      symbol: string;
      timeframe: ReviewTimeframe;
      candles: Candlestick[];
    }>
  >([]);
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

        const hasTarget =
          current.openPositions.some(
            (p) => p.market === batch.market && p.symbol === batch.symbol
          ) ||
          current.pendingOrders.some(
            (o) => o.market === batch.market && o.symbol === batch.symbol
          );
        if (!hasTarget) continue;

        const partialTimes = lastPartialCloses(current);
        const { events, notifications } = matchSimEventsForCandles({
          market: batch.market,
          symbol: batch.symbol,
          candles: batch.candles,
          openPositions: current.openPositions.map((pos) => {
            const since = partialTimes.get(pos.id);
            return since == null ? pos : { ...pos, openedAtMs: since };
          }),
          pendingOrders: current.pendingOrders,
          timeframe: batch.timeframe,
        });

        if (events.length === 0) continue;

        setBusyCount((count) => count + 1);
        try {
          const response = await settleSimEvents(events);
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
    if (!enabled || !replayActive) {
      lastSettledBarRef.current = null;
      return;
    }
    if (replayCursorMs == null) return;
    const intervalMs = timeframeMs(timeframe);
    const scopeKey = `${market}:${symbol}:${timeframe}`;
    const prev = lastSettledBarRef.current;
    if (!prev || prev.key !== scopeKey || replayCursorMs <= prev.timestampMs) {
      lastSettledBarRef.current = { key: scopeKey, timestampMs: replayCursorMs };
      return;
    }
    // Keep the previous cursor until both the account and the new bar are ready.
    if (!state || !lastBar || lastBar.timestampMs + intervalMs < replayCursorMs) return;
    lastSettledBarRef.current = { key: scopeKey, timestampMs: replayCursorMs };
    if (!mutationInFlightRef.current && !state.openPositions.length && !state.pendingOrders.length) return;

    let end = symbolCandles.length;
    while (end > 0 && symbolCandles[end - 1].timestampMs + intervalMs > replayCursorMs) end--;
    let start = end;
    while (start > 0 && symbolCandles[start - 1].timestampMs + intervalMs > prev.timestampMs) start--;
    if (start === end) return;
    const newlyRevealed = symbolCandles.slice(start, end);

    pendingSettleQueueRef.current.push({
      market,
      symbol,
      timeframe,
      candles: newlyRevealed,
    });
    void drainSettleQueue();
  }, [
    enabled,
    replayActive,
    replayCursorMs,
    market,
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
      options?: { exclusive?: boolean }
    ): Promise<T> => {
      const exclusive = options?.exclusive ?? true;
      if (exclusive && (mutationInFlightRef.current || settlingRef.current || failedRef.current)) {
        throw new Error('模拟账户正在结算，请稍后重试');
      }
      if (exclusive) {
        mutationInFlightRef.current = true;
      }
      setBusyCount((count) => count + 1);
      setError(null);
      try {
        return await action();
      } catch (err) {
        const msg = getErrorMessage(err, fallbackError);
        if (mountedRef.current) {
          setError(msg);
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
          symbol,
          timeMs: replayCursorMs,
          ...(input.orderType === 'MARKET' ? { price: currentMarkPrice } : {}),
        };
        const res = await placeSimOrder(payload);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '模拟下单失败'),
    [market, symbol, currentMarkPrice, replayCursorMs, runMutation]
  );

  const cancelOrder = useCallback(
    (orderId: string): Promise<SimStateResponse | null> => {
      if (mutationInFlightRef.current) return Promise.resolve(null);
      return runMutation(async () => {
        const res = await cancelSimOrder(orderId);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res.state;
      }, '撤销模拟挂单失败');
    },
    [runMutation]
  );

  const modifyPosition = useCallback(
    (
      positionId: string,
      payload: SimModifyPositionPayload
    ): Promise<SimPositionMutationResponse> =>
      runMutation(async () => {
        const res = await modifySimPosition(positionId, payload);
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '修改模拟仓位失败'),
    [runMutation]
  );

  const closePosition = useCallback(
    (
      positionId: string,
      options?: CloseSimPositionOptions
    ): Promise<SimPositionMutationResponse | null> => {
      if (mutationInFlightRef.current) return Promise.resolve(null);
      return runMutation(async () => {
        const existing = stateRef.current?.openPositions.find(
          (p) => p.id === positionId
        );
        if (!existing) throw new Error('模拟持仓已变更，请刷新后重试');
        const scope = simMarkKey(existing.market, existing.symbol);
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
      }, '模拟平仓失败');
    },
    [markPricesByKey, markTimes, runMutation]
  );

  const closeAllPositions = useCallback(
    (filter?: {
      market?: SimMarket;
      symbol?: string;
    }): Promise<SimStateResponse | null> => {
      if (mutationInFlightRef.current) return Promise.resolve(null);
      return runMutation(async () => {
        const current = stateRef.current;
        if (!current) return null;
        const targets = current.openPositions.filter(
          (pos) =>
            (!filter?.market || pos.market === filter.market) &&
            (!filter?.symbol || pos.symbol === filter.symbol)
        );
        if (targets.length === 0) return current;

        const events = targets.map((pos) => {
          const scope = simMarkKey(pos.market, pos.symbol);
          if (!markPricesByKey[scope]) throw new Error(`请先打开 ${pos.symbol} 回放获取报价`);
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
      }, '一键全平失败');
    },
    [markPricesByKey, markTimes, runMutation]
  );

  const saveRecord = useCallback(
    (input: SaveSimRecordInput): Promise<SimSaveRecordResponse> =>
      runMutation(async () => {
        const defaultContext: SimRecordContext = {
          market,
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
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res;
      }, '保存模拟记录失败'),
    [market, symbol, timeframe, replayStartMs, replayCursorMs, markPricesByKey, markTimes, runMutation]
  );

  const updateRecord = useCallback(
    (
      recordId: string,
      payload: SimUpdateRecordPayload
    ): Promise<SimUpdateRecordResponse> =>
      runMutation(async () => {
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
      }, '更新模拟记录失败'),
    [runMutation]
  );

  const deleteRecord = useCallback(
    (recordId: string): Promise<void> =>
      runMutation(async () => {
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
      }, '删除模拟记录失败'),
    [runMutation]
  );

  const resetAccount = useCallback(
    (): Promise<SimStateResponse> =>
      runMutation(async () => {
        const res = await resetSimAccount();
        if (mountedRef.current) {
          stateRef.current = res.state;
          setState(res.state);
        }
        return res.state;
      }, '重置模拟账户失败'),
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
        }
        return res.account;
      }, '保存模拟交易设置失败'),
    [runMutation]
  );

  const inspectRecord = useCallback(
    async (recordId: string): Promise<SimSavedRecord | null> => {
      setLoadingRecord(true);
      setError(null);
      try {
        const record = await fetchSimRecord(recordId);
        if (!mountedRef.current) return null;
        setInspectedRecord(record);
        return record;
      } catch (err) {
        if (!mountedRef.current) return null;
        const msg = getErrorMessage(err, '加载模拟记录详情失败');
        setError(msg);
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

  const metrics = useMemo<SimAccountMetrics | null>(() => {
    if (!state) return null;
    return computeAccountMetrics(state, markPricesByKey);
  }, [state, markPricesByKey]);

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

    for (const pos of state.openPositions) {
      if (pos.market === market && pos.symbol === symbol) {
        consider(partialCloses.get(pos.id) ?? pos.openedAtMs);
      }
    }
    for (const order of state.pendingOrders) {
      if (order.market === market && order.symbol === symbol) {
        consider(order.createdAtMs);
      }
    }
    for (const pos of state.closedPositions) {
      if (pos.market === market && pos.symbol === symbol) {
        consider(pos.openedAtMs);
        consider(pos.closedAtMs);
      }
    }

    // Trade/order timestamps are recorded in replayCursorMs (completion-time)
    // coordinates, so `maxTradeTimeMs` directly guards backstep across any timeframe.
    return maxTradeTimeMs;
  }, [enabled, state, market, symbol, partialCloses]);

  const overlay = useMemo<SimChartOverlay>(() => {
    if (!enabled || !isPanelOpen || !state || symbolCandles.length === 0) {
      return EMPTY_OVERLAY;
    }
    return buildSimChartOverlay({
      market,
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
    settlementFailed,
    retrySettlement,
    error,
    metrics,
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
