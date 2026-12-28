import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as marketApi from '@/api/market-api';
import * as cfdApi from '@/api/cfd-api';
import {
  TIMEFRAME_DISPLAY_MAP,
  TIMEFRAME_SECONDS_MAP,
  type ReviewTimeframe,
} from '@/domain/timeframe';
import { isCompleteMinuteSession, type Candlestick } from '@/domain/candle';
import type { ReplayState } from '@/features/replay/replay-state';
import { lowerBoundCandle, mergeCandleWindow } from '@/chart/candle-retention';
import { getNextCursorTimeMs, getPrevCursorTimeMs } from '@/features/replay/free-replay-logic';
import { aggregateUsSession } from '@/features/replay/us-day-replay';
import { getFullUsEquitySession } from '@/features/replay/us-equity-session';
import {
  createCandleEdgeLoadGuard,
  recordEarlierCandleLoad,
  recordLaterCandleLoad,
  resetCandleEdgeLoadGuard,
  shouldAttemptEarlierCandleLoad,
  shouldAttemptLaterCandleLoad,
} from '@/chart/candle-edge-load-guard';

type CandleWorkspaceData = {
  candles: Candlestick[];
  coverage: { first: number | null; last: number | null; count: number } | null;
  loading: boolean;
  isLoadingEarlier: boolean;
  isLoadingLater: boolean;
  offlineWarning: string | null;
  error: string | null;
  loadEarlier: () => void;
  loadLater: () => void;
  retryLoad: () => void;
  prefetchFuture: () => Promise<number>;
  previousReplayCursor: () => Promise<number | null>;
  verifyReplayStep: (cursor: number, next: number) => Promise<number | null>;
  checkingGap: boolean;
};

export function useCandleWorkspaceData(
  symbol: string,
  timeframe: ReviewTimeframe,
  replayState: ReplayState,
  idleAnchorTimeMs: number | null = null,
  market: 'perpetual' | 'cfd' = 'perpetual',
  enabled = true,
  cfdSource: cfdApi.CfdDataSource = 'gate',
  fullTrade?: { entryTimeMs: number; endTimeMs: number }
): CandleWorkspaceData {
  const fetchChartCandles = useCallback(
    (sym: string, tf: ReviewTimeframe, anchor: number, signal?: AbortSignal) =>
      market === 'cfd'
        ? cfdApi.fetchChartCandles(sym, tf, anchor, signal, cfdSource)
        : marketApi.fetchChartCandles(sym, tf, anchor, signal),
    [market, cfdSource]
  );
  const fetchEarlierCandles = useCallback(
    (sym: string, tf: ReviewTimeframe, before: number, limit = 1000, signal?: AbortSignal) =>
      market === 'cfd'
        ? cfdApi.fetchEarlierCandles(sym, tf, before, limit, signal, cfdSource)
        : marketApi.fetchEarlierCandles(sym, tf, before, limit, signal),
    [market, cfdSource]
  );
  const fetchLaterCandles = useCallback(
    (sym: string, tf: ReviewTimeframe, after: number, limit = 1000, cutoff?: number, signal?: AbortSignal) =>
      market === 'cfd'
        ? cfdApi.fetchLaterCandles(sym, tf, after, limit, cutoff, signal, cfdSource)
        : marketApi.fetchLaterCandles(sym, tf, after, limit, cutoff, signal),
    [market, cfdSource]
  );
  const fetchReplayCandles = useCallback(
    (sym: string, tf: ReviewTimeframe, cursor: number, limit = 500, signal?: AbortSignal) =>
      market === 'cfd'
        ? cfdApi.fetchReplayCandles(sym, tf, cursor, limit, signal, cfdSource)
        : marketApi.fetchReplayCandles(sym, tf, cursor, limit, signal),
    [market, cfdSource]
  );
  const [candles, setCandles] = useState<Candlestick[]>([]);
  const [coverage, setCoverage] = useState<CandleWorkspaceData['coverage']>(null);
  const [loading, setLoading] = useState(true);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [isLoadingLater, setIsLoadingLater] = useState(false);
  const [offlineWarning, setOfflineWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [checkingGap, setCheckingGap] = useState(false);
  const [gapError, setGapError] = useState<{ cursor: number; message: string } | null>(null);
  const gapRequest = useRef<AbortController | null>(null);
  const confirmedBreaks = useRef(new Map<string, number>());
  const failedEdgeRef = useRef<'main' | 'earlier' | 'later' | null>(null);

  const mainRequestRef = useRef<AbortController | null>(null);
  const earlierRequestRef = useRef<AbortController | null>(null);
  const laterRequestRef = useRef<AbortController | null>(null);
  const futureRequestControllerRef = useRef<AbortController | null>(null);
  const futurePrefetchRef = useRef<Promise<number> | null>(null);
  const edgeLoadGuardRef = useRef(createCandleEdgeLoadGuard());
  const contextKeyRef = useRef('');
  const contextRevisionRef = useRef(0);
  const replayStateRef = useRef(replayState);
  replayStateRef.current = replayState;
  const replayCursor = replayState.status === 'idle' ? null : replayState.cursorTimeMs;

  const replayMode =
    replayState.status === 'idle' ? 'live' : replayState.context.mode;
  const replayAnchorTimeMs =
    replayState.status === 'idle' ? 0 : replayState.startTimeMs;
  const chartAnchorTimeMs =
    replayState.status === 'idle' ? idleAnchorTimeMs : null;
  const daySession = market === 'cfd' && replayState.status !== 'idle' ? replayState.daySession : undefined;
  // Idle switch anchors are one-shot fetch hints and must not stay in the
  // context key, otherwise live mode remains pinned to a historical window.
  const contextKey = useMemo(
    () =>
      `${market}:${market === 'cfd' ? cfdSource : 'bybit'}:${symbol}:${timeframe}:${replayMode}:${replayAnchorTimeMs}:${daySession?.date ?? ''}:${fullTrade?.entryTimeMs ?? ''}:${fullTrade?.endTimeMs ?? ''}`,
    [market, cfdSource, replayAnchorTimeMs, replayMode, symbol, timeframe, daySession?.date, fullTrade?.entryTimeMs, fullTrade?.endTimeMs]
  );

  useEffect(() => {
    if (!enabled) return;
    mainRequestRef.current?.abort();
    earlierRequestRef.current?.abort();
    laterRequestRef.current?.abort();
    futureRequestControllerRef.current?.abort();
    earlierRequestRef.current = null;
    laterRequestRef.current = null;
    futureRequestControllerRef.current = null;
    futurePrefetchRef.current = null;
    gapRequest.current = null;
    confirmedBreaks.current.clear();
    setCheckingGap(false);
    setGapError(null);
    resetCandleEdgeLoadGuard(edgeLoadGuardRef.current);

    const contextRevision = ++contextRevisionRef.current;
    const controller = new AbortController();
    mainRequestRef.current = controller;
    contextKeyRef.current = contextKey;
    // Do not briefly render the previous interval's candles under the new
    // interval. That would make the chart retain an unrelated logical range.
    setCandles([]);
    setCoverage(null);
    setLoading(true);
    setIsLoadingEarlier(false);
    setIsLoadingLater(false);
    setError(null);
    setOfflineWarning(null);
    failedEdgeRef.current = null;

    // The normal Bybit anchor request ends at the anchor. A completed trade
    // needs candles on both sides, with room for the indicator warm-up.
    const step = TIMEFRAME_SECONDS_MAP[timeframe] * 1000;
    const request =
      daySession
        ? (async () => {
            // Revalidate archives too, including entries supplied by older/external clients.
            const expected = getFullUsEquitySession(daySession.date);
            if (!expected || expected.fromMs !== daySession.fromMs || expected.toMs !== daySession.toMs) {
              throw new Error('归档中的美股交易日不是完整交易日，请重新抽取');
            }
            const batch = await cfdApi.fetchUsSessionCandles(
              symbol, daySession.fromMs, daySession.toMs, controller.signal, cfdSource
            );
            if (batch.warning || !isCompleteMinuteSession(batch.candles, daySession)) {
              throw new Error(batch.warning || '该交易日分钟行情不完整，请重新抽取或重试加载');
            }
            return { ...batch, candles: aggregateUsSession(batch.candles, timeframe) };
          })()
        : fullTrade && replayState.status === 'idle'
        ? fetchLaterCandles(symbol, timeframe, fullTrade.entryTimeMs - 150 * step - 1,
            Math.min(1000, 202 + Math.ceil((fullTrade.endTimeMs - fullTrade.entryTimeMs) / step)),
            Math.min(Date.now(), fullTrade.endTimeMs + 50 * step), controller.signal)
        : replayState.status === 'idle'
        ? fetchChartCandles(
            symbol,
            timeframe,
            chartAnchorTimeMs ?? Math.floor(Date.now() / 60_000) * 60_000,
            controller.signal
          )
        : fetchReplayCandles(
            symbol,
            timeframe,
            // A symbol/timeframe switch must reload around the current replay
            // position. Reloading around startTimeMs can leave a long-running
            // replay cursor beyond the fixed initial window until playback
            // triggers a later-candle prefetch.
            replayState.cursorTimeMs,
            500,
            controller.signal
          );

    void request
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextRevisionRef.current !== contextRevision
        ) {
          return;
        }
        setCandles(batch.candles);
        setCoverage(batch.coverage ?? null);
        setOfflineWarning(
          batch.warning ||
            (batch.candles.length === 0
              ? market === 'cfd'
                ? `${cfdSource === 'exness' ? 'Exness 原生' : 'Gate CFD'} 当前时段没有行情，可能处于休市或超出数据源历史范围，请调整复盘时间。`
                : `符号 ${symbol} (${TIMEFRAME_DISPLAY_MAP[timeframe]}) 当前时段没有 K 线。已尝试从 Bybit 拉取，可切换到 1h 或拖到更近的时间后重试。`
              : null)
        );
      })
      .catch((requestError) => {
        if (
          controller.signal.aborted ||
          contextRevisionRef.current !== contextRevision
        ) {
          return;
        }
        failedEdgeRef.current = 'main';
        setError(
          requestError instanceof Error
            ? requestError.message
            : '加载 K 线数据失败'
        );
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          contextRevisionRef.current === contextRevision
        ) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
      gapRequest.current?.abort();
      earlierRequestRef.current?.abort();
      laterRequestRef.current?.abort();
      futureRequestControllerRef.current?.abort();
    };
  }, [contextKey, enabled, reloadToken]);

  const loadEarlier = useCallback(() => {
    if (replayStateRef.current.status !== 'idle' && replayStateRef.current.daySession) return;
    if (
      loading ||
      isLoadingEarlier ||
      candles.length === 0 ||
      earlierRequestRef.current
    ) {
      return;
    }

    const earliestTimestamp = candles[0].timestampMs;
    if (!shouldAttemptEarlierCandleLoad(edgeLoadGuardRef.current, earliestTimestamp)) {
      return;
    }

    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    const requestContextRevision = contextRevisionRef.current;
    earlierRequestRef.current = controller;
    setIsLoadingEarlier(true);
    setError(null);

    void fetchEarlierCandles(
      symbol,
      timeframe,
      earliestTimestamp,
      1000,
      controller.signal
    )
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== requestContextKey ||
          contextRevisionRef.current !== requestContextRevision
        ) {
          return;
        }
        recordEarlierCandleLoad(
          edgeLoadGuardRef.current,
          earliestTimestamp,
          batch.candles,
          Boolean(batch.warning)
        );
        setCandles((current) => mergeCandleWindow(current, batch.candles, 'before'));
        if (batch.warning) setOfflineWarning(batch.warning);
        setError(null);
      })
      .catch((requestError) => {
        if (!controller.signal.aborted) {
          failedEdgeRef.current = 'earlier';
          setError(
            requestError instanceof Error
              ? requestError.message
              : '加载更早 K 线失败'
          );
          console.warn('扩展加载更早 K 线失败:', requestError);
        }
      })
      .finally(() => {
        if (earlierRequestRef.current === controller) {
          earlierRequestRef.current = null;
          setIsLoadingEarlier(false);
        }
      });
  }, [candles, isLoadingEarlier, loading, symbol, timeframe, fetchEarlierCandles]);

  const loadLater = useCallback(() => {
    if (
      loading ||
      isLoadingLater ||
      candles.length === 0 ||
      laterRequestRef.current
    ) {
      return;
    }

    const latestTimestamp = candles[candles.length - 1].timestampMs;
    if (!shouldAttemptLaterCandleLoad(edgeLoadGuardRef.current, latestTimestamp)) {
      return;
    }

    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    const requestContextRevision = contextRevisionRef.current;
    laterRequestRef.current = controller;
    setIsLoadingLater(true);
    setError(null);

    void fetchLaterCandles(
      symbol,
      timeframe,
      latestTimestamp,
      1000,
      undefined,
      controller.signal
    )
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== requestContextKey ||
          contextRevisionRef.current !== requestContextRevision
        ) {
          return;
        }
        recordLaterCandleLoad(
          edgeLoadGuardRef.current,
          latestTimestamp,
          timeframe,
          batch.candles,
          Boolean(batch.warning)
        );
        setCandles((current) => mergeCandleWindow(current, batch.candles, 'after'));
        if (batch.warning) setOfflineWarning(batch.warning);
        setError(null);
      })
      .catch((requestError) => {
        if (!controller.signal.aborted) {
          failedEdgeRef.current = 'later';
          setError(
            requestError instanceof Error
              ? requestError.message
              : '加载更晚 K 线失败'
          );
          console.warn('扩展加载更晚 K 线失败:', requestError);
        }
      })
      .finally(() => {
        if (laterRequestRef.current === controller) {
          laterRequestRef.current = null;
          setIsLoadingLater(false);
        }
      });
  }, [candles, isLoadingLater, loading, symbol, timeframe, fetchLaterCandles]);

  const retryLoad = useCallback(() => {
    const kind = failedEdgeRef.current;
    if (kind === 'earlier') {
      loadEarlier();
      return;
    }
    if (kind === 'later') {
      loadLater();
      return;
    }
    setReloadToken((value) => value + 1);
  }, [loadEarlier, loadLater]);

  const prefetchFuture = useCallback((): Promise<number> => {
    if (replayStateRef.current.status !== 'idle' && replayStateRef.current.daySession) return Promise.resolve(0);
    if (candles.length === 0) return Promise.resolve(0);
    if (futurePrefetchRef.current) return futurePrefetchRef.current;

    const latestTimestamp = candles[candles.length - 1].timestampMs;
    const requestContextKey = contextKeyRef.current;
    const requestContextRevision = contextRevisionRef.current;
    const controller = new AbortController();
    futureRequestControllerRef.current = controller;
    setError(null);
    const request = fetchLaterCandles(
      symbol,
      timeframe,
      latestTimestamp,
      1000,
      undefined,
      controller.signal
    )
      .then(async (batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== requestContextKey ||
          contextRevisionRef.current !== requestContextRevision
        ) {
          return -1;
        }
        const firstLaterCandle = batch.candles[0];
        const step = TIMEFRAME_SECONDS_MAP[timeframe] * 1000;
        let incoming = batch.candles;
        if (market !== 'cfd' && firstLaterCandle && firstLaterCandle.timestampMs > latestTimestamp + step) {
          const repaired = await marketApi.fetchGapCandles(
            symbol, timeframe, latestTimestamp, firstLaterCandle.timestampMs, controller.signal
          );
          if (controller.signal.aborted || contextRevisionRef.current !== requestContextRevision) return -1;
          if (repaired[0]?.timestampMs !== latestTimestamp + step) {
            setError('后续 K 线缺口尚未补齐，请点击播放或下一根重试。');
            return -2;
          }
          incoming = [...repaired, ...batch.candles];
        }
        setCandles((current) =>
          mergeCandleWindow(current, incoming, 'after',
            replayStateRef.current.status === 'idle' ? null : replayStateRef.current.cursorTimeMs)
        );
        if (batch.warning) setOfflineWarning(batch.warning);
        setError(null);
        return incoming.length;
      })
      .catch((requestError) => {
        if (controller.signal.aborted) return -1;
        setError(
          `${
            requestError instanceof Error
              ? requestError.message
              : '加载后续 K 线失败'
          }。已暂停播放，请点击播放或下一根重试。`
        );
        console.warn('预取未来数据失败:', requestError);
        return -2;
      })
      .finally(() => {
        if (futurePrefetchRef.current === request) {
          futurePrefetchRef.current = null;
          futureRequestControllerRef.current = null;
        }
      });

    futurePrefetchRef.current = request;
    return request;
  }, [candles, symbol, timeframe, market, fetchLaterCandles]);

  const verifyReplayStep = useCallback(async (cursor: number, next: number, reverse = false, windowBars = candles) => {
    if (gapRequest.current) return null;
    const step = TIMEFRAME_SECONDS_MAP[timeframe] * 1000;
    const index = lowerBoundCandle(windowBars, next - step);
    const left = windowBars[index - 1]?.timestampMs;
    const right = windowBars[index]?.timestampMs;
    const key = `${left}:${right}`;
    if ((confirmedBreaks.current.get(key) ?? 0) > Date.now()) return reverse ? cursor : next;
    const controller = new AbortController();
    gapRequest.current = controller;
    setCheckingGap(true);
    setGapError(null);
    try {
      if (left == null || right == null) throw new Error('缺少相邻 K 线，请重新加载');
      const recovered = market === 'cfd'
        ? await cfdApi.verifyCfdGap(symbol, timeframe, left, right, controller.signal, cfdSource)
        : await marketApi.fetchGapCandles(symbol, timeframe, left, right, controller.signal);
      if (controller.signal.aborted) return null;
      setError(null);
      if (!recovered.length && market === 'cfd') {
        confirmedBreaks.current.set(key, Date.now() + 30_000);
        if (confirmedBreaks.current.size > 64) confirmedBreaks.current.delete(confirmedBreaks.current.keys().next().value!);
        return reverse ? cursor : next;
      }
      if (recovered.length) {
        setCandles(current => mergeCandleWindow(current, recovered, reverse ? 'before' : 'after', reverse ? next : cursor));
        if (reverse) {
          const repaired = getPrevCursorTimeMs(recovered, next, cursor, timeframe);
          if (repaired < next && next - repaired <= step) return repaired;
        } else {
          const repaired = getNextCursorTimeMs(recovered, cursor, timeframe);
          if (repaired > cursor && repaired - cursor <= step) return repaired;
        }
      }
      throw new Error('尚未确认相邻 K 线');
    } catch (cause) {
      if (!controller.signal.aborted) {
        failedEdgeRef.current = 'main';
        // An unrelated successful edge prefetch must not clear this warning.
        setGapError({ cursor: reverse ? next : cursor,
          message: `回放已暂停，行情缺口核验失败（${cause instanceof Error ? cause.message : '请重试'}）` });
      }
      return null;
    } finally {
      if (gapRequest.current === controller && !controller.signal.aborted) {
        gapRequest.current = null;
        setCheckingGap(false);
      }
    }
  }, [candles, market, symbol, timeframe, cfdSource]);

  const previousReplayCursor = useCallback(async (): Promise<number | null> => {
    const replay = replayStateRef.current;
    if (loading || replay.status === 'idle' || !candles.length) return null;
    const step = TIMEFRAME_SECONDS_MAP[timeframe] * 1000;
    const previous = (bars: Candlestick[]) => {
      const time = getPrevCursorTimeMs(bars, replay.cursorTimeMs, replay.startTimeMs, timeframe);
      return replay.cursorTimeMs - time > step
        ? verifyReplayStep(time, replay.cursorTimeMs, true, bars) : time;
    };
    const firstCompletion = candles[0].timestampMs + step;
    if (replay.daySession || replay.cursorTimeMs > firstCompletion || replay.cursorTimeMs <= replay.startTimeMs) {
      return previous(candles);
    }
    // Rewind at an evicted edge must reload history instead of jumping to start.
    if (earlierRequestRef.current) return null;
    const controller = new AbortController();
    const revision = contextRevisionRef.current;
    earlierRequestRef.current = controller;
    setIsLoadingEarlier(true);
    try {
      const batch = await fetchEarlierCandles(symbol, timeframe, candles[0].timestampMs, 1000, controller.signal);
      if (controller.signal.aborted || contextRevisionRef.current !== revision || !batch.candles.length) return null;
      const merged = mergeCandleWindow(candles, batch.candles, 'before', replay.cursorTimeMs);
      setCandles((current) => mergeCandleWindow(current, batch.candles, 'before', replayStateRef.current.status === 'idle' ? null : replayStateRef.current.cursorTimeMs));
      if (batch.warning) setOfflineWarning(batch.warning);
      setError(null);
      return previous(merged);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '加载回放历史失败');
      return null;
    } finally {
      if (earlierRequestRef.current === controller) {
        earlierRequestRef.current = null;
        setIsLoadingEarlier(false);
      }
    }
  }, [candles, fetchEarlierCandles, loading, symbol, timeframe, verifyReplayStep]);

  return {
    // Never pass the preceding interval's data to the new chart while its
    // request effect is still waiting to run.
    candles: contextKeyRef.current === contextKey ? candles : [],
    coverage,
    loading: loading || contextKeyRef.current !== contextKey,
    checkingGap,
    verifyReplayStep,
    isLoadingEarlier,
    isLoadingLater,
    offlineWarning,
    error: gapError?.cursor === replayCursor ? gapError.message : error,
    loadEarlier,
    loadLater,
    retryLoad,
    prefetchFuture,
    previousReplayCursor,
  };
}
