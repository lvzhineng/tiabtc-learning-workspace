import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createCandleEdgeLoadGuard,
  recordEarlierCandleLoad,
  recordLaterCandleLoad,
  resetCandleEdgeLoadGuard,
  shouldAttemptEarlierCandleLoad,
  shouldAttemptLaterCandleLoad,
} from '@/chart/candle-edge-load-guard';
import { mergeCandleWindow } from '@/chart/candle-retention';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';

const EMPTY_CANDLES: Candlestick[] = [];

export type TradeCandleBatch = {
  candles: Candlestick[];
  warning: string | null;
  truncated?: boolean;
  candleVenue?: string;
};

export type TradeChartEdgeIssue = {
  anchorMs: number;
  message: string;
  failed: boolean;
};

export type TradeChartInitialCache = {
  candles: Candlestick[];
  venue?: string | null;
  truncated?: boolean;
};

export type MainBatchValidationResult = {
  candles: Candlestick[];
  error: string | null;
  warning: string | null;
};

export type UseTradeChartWindowOptions = {
  /** Stable key identifying the active trade/position + timeframe + venue scope. */
  contextKey: string;
  timeframe: ReviewTimeframe;
  /** Initial candle venue scope (e.g. 'bybit' or positionCandleCacheVenue(...)). */
  initialVenue?: string;
  /** Optional synchronous cache lookup for instant warm-render on mount/switch. */
  getInitialCache?: () => TradeChartInitialCache | null;
  /** Fetches the initial bounded window around the trade/position. */
  fetchMain: (signal: AbortSignal, retry: boolean) => Promise<TradeCandleBatch>;
  /** Fetches an earlier candle chunk before `beforeMs`. */
  fetchEarlier: (
    beforeMs: number,
    signal: AbortSignal,
    retry: boolean,
    candleVenue: string
  ) => Promise<TradeCandleBatch>;
  /** Fetches a later candle chunk after `afterMs`. */
  fetchLater: (
    afterMs: number,
    signal: AbortSignal,
    retry: boolean,
    candleVenue: string
  ) => Promise<TradeCandleBatch>;
  /** Optional venue-specific validation of the main batch (e.g. Exness entry coverage). */
  validateMainBatch?: (batch: TradeCandleBatch) => MainBatchValidationResult;
  /** Rejects edge extensions whose candleVenue drifted from the active venue. */
  enforceConsistentVenue?: boolean;
  /** Suppresses automatic edge re-fetching while an edge issue is active for this venue. */
  blockEdgeAutoRetryOnIssue?: (candleVenue: string) => boolean;
  emptyErrorMessage?: string;
  mainErrorMessage?: string;
  earlierErrorMessage?: string;
  laterErrorMessage?: string;
  /** Called whenever contextKey changes (e.g. to clear crosshair hover state). */
  onContextReset?: () => void;
};

export type TradeChartWindowResult = {
  candles: Candlestick[];
  candleVenue: string;
  contextReady: boolean;
  loading: boolean;
  chartLoading: boolean;
  isLoadingEarlier: boolean;
  isLoadingLater: boolean;
  retrying: boolean;
  truncated: boolean;
  error: string | null;
  warning: string | null;
  loadEarlier: () => void;
  loadLater: () => void;
  retryLoad: () => void;
};

export function useTradeChartWindow(
  options: UseTradeChartWindowOptions
): TradeChartWindowResult {
  const { contextKey, initialVenue = 'bybit' } = options;

  const [candles, setCandles] = useState<Candlestick[]>(
    () => options.getInitialCache?.()?.candles ?? EMPTY_CANDLES
  );
  const [candleVenue, setCandleVenue] = useState<string>(
    () => options.getInitialCache?.()?.venue || initialVenue
  );
  const [loading, setLoading] = useState(true);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [isLoadingLater, setIsLoadingLater] = useState(false);
  const [loadedContextKey, setLoadedContextKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [earlierIssue, setEarlierIssue] = useState<TradeChartEdgeIssue | null>(
    null
  );
  const [laterIssue, setLaterIssue] = useState<TradeChartEdgeIssue | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const earlierRequestRef = useRef<AbortController | null>(null);
  const laterRequestRef = useRef<AbortController | null>(null);
  const edgeLoadGuardRef = useRef(createCandleEdgeLoadGuard());
  const contextKeyRef = useRef('');

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const candlesRef = useRef(candles);
  candlesRef.current = candles;

  const candleVenueRef = useRef(candleVenue);
  candleVenueRef.current = candleVenue;

  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  const earlierIssueRef = useRef(earlierIssue);
  earlierIssueRef.current = earlierIssue;

  const laterIssueRef = useRef(laterIssue);
  laterIssueRef.current = laterIssue;

  useEffect(() => {
    earlierRequestRef.current?.abort();
    laterRequestRef.current?.abort();
    earlierRequestRef.current = null;
    laterRequestRef.current = null;

    const controller = new AbortController();
    const retry = reloadToken > 0 && contextKeyRef.current === contextKey;
    contextKeyRef.current = contextKey;

    optionsRef.current.onContextReset?.();
    setIsLoadingEarlier(false);
    setIsLoadingLater(false);
    setError(null);
    setWarning(null);
    setTruncated(false);
    setEarlierIssue(null);
    setLaterIssue(null);
    earlierIssueRef.current = null;
    laterIssueRef.current = null;
    resetCandleEdgeLoadGuard(edgeLoadGuardRef.current);

    const cached = !retry ? optionsRef.current.getInitialCache?.() ?? null : null;
    if (cached?.candles.length) {
      candlesRef.current = cached.candles;
      setCandles(cached.candles);
      const cachedVenue = cached.venue || initialVenue;
      candleVenueRef.current = cachedVenue;
      setCandleVenue(cachedVenue);
      setTruncated(Boolean(cached.truncated));
      setLoadedContextKey(contextKey);
      loadingRef.current = false;
      setLoading(false);
    } else {
      candlesRef.current = EMPTY_CANDLES;
      setCandles(EMPTY_CANDLES);
      candleVenueRef.current = initialVenue;
      setCandleVenue(initialVenue);
      setLoadedContextKey('');
      loadingRef.current = true;
      setLoading(true);
    }

    optionsRef.current
      .fetchMain(controller.signal, retry)
      .then((batch) => {
        if (controller.signal.aborted || contextKeyRef.current !== contextKey) {
          return;
        }
        const activeOptions = optionsRef.current;
        const resolved = activeOptions.validateMainBatch
          ? activeOptions.validateMainBatch(batch)
          : {
              candles: batch.candles,
              warning: batch.warning,
              error: !batch.candles.length
                ? activeOptions.emptyErrorMessage ?? '未返回该时间范围的 K 线'
                : null,
            };
        candlesRef.current = resolved.candles;
        setCandles(resolved.candles);
        if (batch.candleVenue) {
          candleVenueRef.current = batch.candleVenue;
          setCandleVenue(batch.candleVenue);
        }
        setTruncated(Boolean(batch.truncated));
        setWarning(resolved.warning);
        setError(resolved.error);
        setLoadedContextKey(contextKey);
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === contextKey
        ) {
          setError(
            cause instanceof Error
              ? cause.message
              : optionsRef.current.mainErrorMessage ?? '加载 K 线失败'
          );
          setLoadedContextKey(contextKey);
        }
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === contextKey
        ) {
          loadingRef.current = false;
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
      earlierRequestRef.current?.abort();
      laterRequestRef.current?.abort();
    };
  }, [contextKey, initialVenue, reloadToken]);

  const loadEarlierInternal = useCallback((retryBefore?: number) => {
    const currentCandles = candlesRef.current;
    if (
      loadingRef.current ||
      currentCandles.length === 0 ||
      earlierRequestRef.current
    ) {
      return;
    }
    const earliestTimestamp = retryBefore ?? currentCandles[0].timestampMs;
    const activeVenue = candleVenueRef.current;
    const blockAutoRetry =
      optionsRef.current.blockEdgeAutoRetryOnIssue?.(activeVenue) ?? false;
    if (
      retryBefore === undefined &&
      ((blockAutoRetry && earlierIssueRef.current) ||
        !shouldAttemptEarlierCandleLoad(
          edgeLoadGuardRef.current,
          earliestTimestamp
        ))
    ) {
      return;
    }

    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    earlierRequestRef.current = controller;
    setIsLoadingEarlier(true);

    void optionsRef.current
      .fetchEarlier(
        earliestTimestamp,
        controller.signal,
        retryBefore !== undefined,
        activeVenue
      )
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== requestContextKey
        ) {
          return;
        }
        if (
          optionsRef.current.enforceConsistentVenue &&
          batch.candles.length &&
          batch.candleVenue &&
          batch.candleVenue !== activeVenue
        ) {
          recordEarlierCandleLoad(
            edgeLoadGuardRef.current,
            earliestTimestamp,
            EMPTY_CANDLES,
            false
          );
          setEarlierIssue({
            anchorMs: earliestTimestamp,
            message: '延展区间的行情来源已切换，仅展示当前来源的 K 线',
            failed: false,
          });
          return;
        }
        recordEarlierCandleLoad(
          edgeLoadGuardRef.current,
          earliestTimestamp,
          batch.candles,
          Boolean(batch.warning)
        );
        setCandles((current) => {
          const next = mergeCandleWindow(current, batch.candles, 'before');
          candlesRef.current = next;
          return next;
        });
        setEarlierIssue((current) =>
          batch.warning
            ? {
                anchorMs: earliestTimestamp,
                message: batch.warning,
                failed: false,
              }
            : current?.anchorMs === earliestTimestamp
              ? null
              : current
        );
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === requestContextKey
        ) {
          setEarlierIssue({
            anchorMs: earliestTimestamp,
            message:
              cause instanceof Error
                ? cause.message
                : optionsRef.current.earlierErrorMessage ?? '加载更早 K 线失败',
            failed: true,
          });
        }
      })
      .finally(() => {
        if (earlierRequestRef.current === controller) {
          earlierRequestRef.current = null;
          setIsLoadingEarlier(false);
        }
      });
  }, []);

  const loadLaterInternal = useCallback((retryAfter?: number) => {
    const currentCandles = candlesRef.current;
    if (
      loadingRef.current ||
      currentCandles.length === 0 ||
      laterRequestRef.current
    ) {
      return;
    }
    const latestTimestamp =
      retryAfter ?? currentCandles[currentCandles.length - 1].timestampMs;
    const activeVenue = candleVenueRef.current;
    const blockAutoRetry =
      optionsRef.current.blockEdgeAutoRetryOnIssue?.(activeVenue) ?? false;
    if (
      retryAfter === undefined &&
      ((blockAutoRetry && laterIssueRef.current) ||
        !shouldAttemptLaterCandleLoad(
          edgeLoadGuardRef.current,
          latestTimestamp
        ))
    ) {
      return;
    }

    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    laterRequestRef.current = controller;
    setIsLoadingLater(true);

    void optionsRef.current
      .fetchLater(
        latestTimestamp,
        controller.signal,
        retryAfter !== undefined,
        activeVenue
      )
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== requestContextKey
        ) {
          return;
        }
        if (
          optionsRef.current.enforceConsistentVenue &&
          batch.candles.length &&
          batch.candleVenue &&
          batch.candleVenue !== activeVenue
        ) {
          recordLaterCandleLoad(
            edgeLoadGuardRef.current,
            latestTimestamp,
            optionsRef.current.timeframe,
            EMPTY_CANDLES,
            false
          );
          setLaterIssue({
            anchorMs: latestTimestamp,
            message: '延展区间的行情来源已切换，仅展示当前来源的 K 线',
            failed: false,
          });
          return;
        }
        recordLaterCandleLoad(
          edgeLoadGuardRef.current,
          latestTimestamp,
          optionsRef.current.timeframe,
          batch.candles,
          Boolean(batch.warning)
        );
        setCandles((current) => {
          const next = mergeCandleWindow(current, batch.candles, 'after');
          candlesRef.current = next;
          return next;
        });
        setLaterIssue((current) =>
          batch.warning
            ? {
                anchorMs: latestTimestamp,
                message: batch.warning,
                failed: false,
              }
            : current?.anchorMs === latestTimestamp
              ? null
              : current
        );
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === requestContextKey
        ) {
          setLaterIssue({
            anchorMs: latestTimestamp,
            message:
              cause instanceof Error
                ? cause.message
                : optionsRef.current.laterErrorMessage ?? '加载更晚 K 线失败',
            failed: true,
          });
        }
      })
      .finally(() => {
        if (laterRequestRef.current === controller) {
          laterRequestRef.current = null;
          setIsLoadingLater(false);
        }
      });
  }, []);

  const loadEarlier = useCallback(() => {
    loadEarlierInternal();
  }, [loadEarlierInternal]);

  const loadLater = useCallback(() => {
    loadLaterInternal();
  }, [loadLaterInternal]);

  const retryEarlier = Boolean(
    earlierIssue && (earlierIssue.failed || !laterIssue?.failed)
  );
  const edgeIssue = retryEarlier ? earlierIssue : laterIssue;

  const retryLoad = useCallback(() => {
    if (error || !edgeIssue) {
      setReloadToken((value) => value + 1);
    } else if (retryEarlier) {
      loadEarlierInternal(edgeIssue.anchorMs);
    } else {
      loadLaterInternal(edgeIssue.anchorMs);
    }
  }, [edgeIssue, error, loadEarlierInternal, loadLaterInternal, retryEarlier]);

  const contextReady = loadedContextKey === contextKey;
  const chartLoading = loading || !contextReady;
  const chartError = contextReady
    ? error ?? (edgeIssue?.failed ? edgeIssue.message : null)
    : null;
  const chartWarning = contextReady ? edgeIssue?.message ?? warning : null;
  const retrying = loading || isLoadingEarlier || isLoadingLater;

  return {
    candles,
    candleVenue,
    contextReady,
    loading,
    chartLoading,
    isLoadingEarlier,
    isLoadingLater,
    retrying,
    truncated: contextReady ? truncated : false,
    error: chartError,
    warning: chartWarning,
    loadEarlier,
    loadLater,
    retryLoad,
  };
}
