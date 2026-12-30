import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { ReviewSession, ReviewSessionState } from '@/api/review-session-api';
import type { VideoReviewContext } from '@/domain/review-context';
import type { ReviewTimeframe } from '@/domain/timeframe';
import type { TradingSession } from '@/chart/trading-sessions';
import { timeframeMs } from '@/chart/chart-time';
import { buildVideoPublishedMarker } from '@/chart/system-marker';
import type { ReplayState } from '@/features/replay/replay-state';
import {
  filterVisibleCandles,
  getNextCursorTimeMs,
  shouldPrefetchFuture,
} from '@/features/replay/free-replay-logic';
import { US_DAY_TIMEFRAMES, type UsDayReplay } from '@/features/replay/us-day-replay';
import {
  TRADE_SETUP_LEVELS,
  findTradeSetupEntryAnchor,
  type TradeSetupLink,
} from './trade-setup-link';
import type { StoredFreeReplay } from './review-ui-state';
import { useCandleWorkspaceData } from './useCandleWorkspaceData';
import { useReplayPartialCandle } from './useReplayPartialCandle';
import { usePreviousDayCandles } from './usePreviousDayCandles';
import { toast } from '@/ui/feedback/toast';

export interface UseReplayControllerParams {
  market: 'perpetual' | 'cfd';
  activeSymbol: string;
  setActiveSymbol: Dispatch<SetStateAction<string>>;
  activeTimeframe: ReviewTimeframe;
  setActiveTimeframe: Dispatch<SetStateAction<ReviewTimeframe>>;
  initialSession: ReviewSession | null;
  initialVideoContext?: VideoReviewContext | null;
  tradeSetup?: TradeSetupLink | null;
  onClearTradeSetup?: () => void;
  onBeginArchive?: (state: ReviewSessionState, copyCurrentDrawings?: boolean) => Promise<void>;
  archiveBusy: boolean;
  waitingForSetupCatalog: boolean;
  effectiveCfdSource: 'gate' | 'exness';
  restoredFreeReplay: StoredFreeReplay | null;
  restoredFocusTimeMs: number | null;
  archiveViewport: { timestampMs: number; visibleSpan: number };
  isLogScale: boolean;
  sessionBands: TradingSession[];
  showWeekendBands: boolean;
  lastPositionTimeMsRef: MutableRefObject<number | null>;
  lastVisibleSpanRef: MutableRefObject<number>;
  replayMemoryRef: MutableRefObject<StoredFreeReplay | null>;
  scheduleStoredReviewLocation: (
    timeframe: ReviewTimeframe,
    timestampMs: number,
    visibleSpan?: number,
    replay?: StoredFreeReplay | null
  ) => void;
  settlementFailedRef: MutableRefObject<boolean>;
  minBackstepTimeMsRef?: MutableRefObject<number | null>;
}

export function useReplayController({
  market,
  activeSymbol,
  setActiveSymbol,
  activeTimeframe,
  setActiveTimeframe,
  initialSession,
  initialVideoContext,
  tradeSetup,
  onClearTradeSetup,
  onBeginArchive,
  archiveBusy,
  waitingForSetupCatalog,
  effectiveCfdSource,
  restoredFreeReplay,
  restoredFocusTimeMs,
  archiveViewport,
  isLogScale,
  sessionBands,
  showWeekendBands,
  lastPositionTimeMsRef,
  lastVisibleSpanRef,
  replayMemoryRef,
  scheduleStoredReviewLocation,
  settlementFailedRef,
  minBackstepTimeMsRef,
}: UseReplayControllerParams) {
  const isCfd = market === 'cfd';
  const fullTrade = useMemo(() => tradeSetup?.mode === 'full' ? {
    entryTimeMs: tradeSetup.entryTimeMs, endTimeMs: tradeSetup.exits?.at(-1)?.timeMs ?? tradeSetup.entryTimeMs,
  } : undefined, [tradeSetup]);

  const [chartFocusTimeMs, setChartFocusTimeMs] = useState<number | null>(
    restoredFocusTimeMs
  );
  const [focusRevision, setFocusRevision] = useState(0);
  const [timeframeSwitchAnchorTimeMs, setTimeframeSwitchAnchorTimeMs] =
    useState<number | null>(restoredFocusTimeMs);

  // Replay State Machine
  const [replayState, setReplayState] = useState<ReplayState>(() => {
    if (initialVideoContext && !initialSession) {
      return {
        status: 'ready',
        context: initialVideoContext,
        startTimeMs: initialVideoContext.anchorTimeMs,
        progressTimeMs: initialVideoContext.anchorTimeMs,
        cursorTimeMs: initialVideoContext.anchorTimeMs,
        speed: 1,
      };
    }
    if (restoredFreeReplay) {
      return {
        status:
          restoredFreeReplay.daySession &&
          restoredFreeReplay.cursorTimeMs >= restoredFreeReplay.daySession.toMs
            ? 'completed'
            : 'paused',
        context: initialSession?.state.videoContext ?? {
          mode: 'free',
          symbol: activeSymbol,
          anchorTimeMs: restoredFreeReplay.startTimeMs,
        },
        startTimeMs: restoredFreeReplay.startTimeMs,
        progressTimeMs: restoredFreeReplay.cursorTimeMs,
        cursorTimeMs: restoredFreeReplay.cursorTimeMs,
        speed: restoredFreeReplay.speed,
        ...(isCfd && restoredFreeReplay.daySession
          ? { daySession: restoredFreeReplay.daySession }
          : {}),
      };
    }
    return { status: 'idle' };
  });

  const daySession =
    isCfd && replayState.status !== 'idle' ? replayState.daySession : undefined;
  const [setupEntryStatus, setSetupEntryStatus] = useState<
    'pending' | 'ready' | 'missing'
  >(tradeSetup ? 'pending' : 'ready');
  const setupEntryPending = Boolean(tradeSetup && setupEntryStatus === 'pending');

  useEffect(() => {
    if (archiveBusy) {
      setReplayState((current) =>
        current.status === 'playing' ? { ...current, status: 'paused' } : current
      );
    }
  }, [archiveBusy]);

  useEffect(() => {
    if (replayState.status === 'idle') return;
    replayMemoryRef.current =
      replayState.context.mode === 'free'
        ? {
            startTimeMs: replayState.startTimeMs,
            cursorTimeMs: replayState.cursorTimeMs,
            speed: replayState.speed,
            ...(replayState.daySession ? { daySession: replayState.daySession } : {}),
          }
        : null;
    lastPositionTimeMsRef.current = replayState.cursorTimeMs;
    scheduleStoredReviewLocation(activeTimeframe, replayState.cursorTimeMs);
  }, [
    activeTimeframe,
    lastPositionTimeMsRef,
    replayMemoryRef,
    replayState,
    scheduleStoredReviewLocation,
  ]);

  // Sync initialVideoContext if passed from parent
  useEffect(() => {
    if (initialVideoContext && !initialSession) {
      setActiveSymbol(initialVideoContext.symbol || 'BTCUSDT');
      setReplayState({
        status: 'ready',
        context: initialVideoContext,
        startTimeMs: initialVideoContext.anchorTimeMs,
        progressTimeMs: initialVideoContext.anchorTimeMs,
        cursorTimeMs: initialVideoContext.anchorTimeMs,
        speed: 1,
      });
    }
  }, [initialVideoContext, initialSession, setActiveSymbol]);

  const {
    candles,
    loading,
    isLoadingEarlier,
    isLoadingLater,
    offlineWarning,
    error,
    loadEarlier: handleLoadEarlier,
    loadLater: handleLoadLater,
    retryLoad: handleRetryLoad,
    prefetchFuture: prefetchFutureCandles,
    previousReplayCursor,
    checkingGap,
    verifyReplayStep,
  } = useCandleWorkspaceData(
    activeSymbol,
    activeTimeframe,
    replayState,
    timeframeSwitchAnchorTimeMs,
    market,
    !waitingForSetupCatalog,
    effectiveCfdSource,
    fullTrade
  );

  useEffect(() => {
    if (!tradeSetup || !setupEntryPending || loading || error) return;
    const entry = findTradeSetupEntryAnchor(candles, tradeSetup);
    if (!entry?.containsEntry || entry.closeTimeMs > Date.now()) {
      setSetupEntryStatus('missing');
      return;
    }
    // The chart labels bars by open time, while replay reveals them at close.
    const { bar, closeTimeMs } = entry;
    setChartFocusTimeMs(bar.timestampMs);
    setReplayState((current) =>
      current.status === 'idle'
        ? current
        : {
            ...current,
            cursorTimeMs: closeTimeMs,
            progressTimeMs: closeTimeMs,
          }
    );
    setSetupEntryStatus('ready');
  }, [candles, tradeSetup, error, loading, setupEntryPending]);

  // Gate serializes public requests; give today's candles priority.
  const previousDay = usePreviousDayCandles(
    activeSymbol,
    activeTimeframe,
    daySession?.date ?? null,
    !loading
  );

  // One-shot anchor for the timeframe switch fetch; clear once data arrives so
  // subsequent live requests are not pinned to a historical window.
  useEffect(() => {
    if (loading || candles.length === 0 || timeframeSwitchAnchorTimeMs === null) {
      return;
    }
    setTimeframeSwitchAnchorTimeMs(null);
  }, [candles.length, loading, timeframeSwitchAnchorTimeMs]);

  // A newly listed symbol can inherit a historical cursor from the previous
  // chart. If the loaded bars all start after that cursor, drop the stale
  // focus so the live tip is visible.
  useEffect(() => {
    if (
      replayState.status !== 'idle' ||
      loading ||
      candles.length === 0 ||
      chartFocusTimeMs === null
    ) {
      return;
    }
    if (chartFocusTimeMs >= candles[0].timestampMs) {
      return;
    }
    const latestTimeMs = candles[candles.length - 1].timestampMs;
    setChartFocusTimeMs(null);
    setTimeframeSwitchAnchorTimeMs(null);
    lastPositionTimeMsRef.current = latestTimeMs;
    scheduleStoredReviewLocation(activeTimeframe, latestTimeMs);
  }, [
    activeTimeframe,
    candles,
    chartFocusTimeMs,
    lastPositionTimeMsRef,
    loading,
    scheduleStoredReviewLocation,
    replayState.status,
  ]);

  const archiveState = useMemo<ReviewSessionState>(
    () => ({
      symbol: activeSymbol,
      timeframe: activeTimeframe,
      timestampMs: Math.min(
        Date.now(),
        replayState.status === 'idle'
          ? archiveViewport.timestampMs
          : replayState.cursorTimeMs
      ),
      visibleSpan: archiveViewport.visibleSpan,
      replay:
        replayState.status === 'idle'
          ? null
          : {
              startTimeMs: replayState.startTimeMs,
              cursorTimeMs: replayState.cursorTimeMs,
              speed: replayState.speed,
              ...(replayState.daySession
                ? { daySession: replayState.daySession }
                : {}),
            },
      isLogScale,
      sessionBands,
      showWeekendBands,
      videoContext:
        replayState.status !== 'idle' && replayState.context.mode === 'video'
          ? replayState.context
          : null,
    }),
    [
      activeSymbol,
      activeTimeframe,
      archiveViewport,
      replayState,
      isLogScale,
      sessionBands,
      showWeekendBands,
    ]
  );

  const replayDataContextKey =
    replayState.status === 'idle'
      ? 'live'
      : `${replayState.context.mode}:${replayState.startTimeMs}`;

  // Replay Actions
  const handleStartReplay = useCallback(
    (
      symbol: string,
      startTimeMs: number,
      timeframe = activeTimeframe,
      session?: UsDayReplay
    ) => {
      onClearTradeSetup?.();
      if (onBeginArchive) {
        void onBeginArchive({
          ...archiveState,
          symbol,
          timeframe,
          timestampMs: startTimeMs,
          videoContext: null,
          replay: {
            startTimeMs,
            cursorTimeMs: startTimeMs,
            speed: 1,
            ...(session ? { daySession: session } : {}),
          },
        });
        return;
      }
      setActiveSymbol(symbol);
      setActiveTimeframe(timeframe);
      setTimeframeSwitchAnchorTimeMs(null);
      lastPositionTimeMsRef.current = startTimeMs;
      setChartFocusTimeMs(startTimeMs);
      setReplayState({
        status: 'ready',
        context: {
          mode: 'free',
          symbol,
          anchorTimeMs: startTimeMs,
        },
        startTimeMs,
        progressTimeMs: startTimeMs,
        cursorTimeMs: startTimeMs,
        speed: 1,
        ...(session ? { daySession: session } : {}),
      });
    },
    [
      activeTimeframe,
      archiveState,
      lastPositionTimeMsRef,
      onBeginArchive,
      onClearTradeSetup,
      setActiveSymbol,
      setActiveTimeframe,
    ]
  );

  const handleBeginRandomReplay = useCallback(() => {
    setReplayState((current) =>
      current.status === 'idle' ? current : { ...current, status: 'paused' }
    );
  }, []);

  const handleStartDayReplay = useCallback(
    (symbol: string, session: UsDayReplay) => {
      handleStartReplay(
        symbol,
        session.fromMs,
        US_DAY_TIMEFRAMES.includes(activeTimeframe) ? activeTimeframe : '1',
        session
      );
    },
    [activeTimeframe, handleStartReplay]
  );

  const handleStartReplayFromCurrentPosition = useCallback(() => {
    if (archiveBusy || loading || candles.length === 0) return;

    const firstCandleTimeMs = candles[0].timestampMs;
    const lastCandleTimeMs = candles[candles.length - 1].timestampMs;
    const requestedAnchorTimeMs =
      lastPositionTimeMsRef.current ?? chartFocusTimeMs ?? lastCandleTimeMs;
    const anchorTimeMs = Math.min(
      Date.now(),
      lastCandleTimeMs,
      Math.max(firstCandleTimeMs, requestedAnchorTimeMs)
    );
    const candidate = Math.min(
      Date.now(),
      getNextCursorTimeMs(candles, anchorTimeMs, activeTimeframe)
    );
    // An anchor inside a break must enter replay before crossing it.
    const nextCursorTimeMs =
      candidate - anchorTimeMs > timeframeMs(activeTimeframe)
        ? anchorTimeMs
        : candidate;

    if (onBeginArchive && !initialSession) {
      void onBeginArchive(
        {
          ...archiveState,
          timestampMs: nextCursorTimeMs,
          videoContext: null,
          replay: {
            startTimeMs: anchorTimeMs,
            cursorTimeMs: nextCursorTimeMs,
            speed: 1,
          },
        },
        true
      );
      return;
    }

    setChartFocusTimeMs(anchorTimeMs);
    setReplayState({
      status: 'paused',
      context: {
        mode: 'free',
        symbol: activeSymbol,
        anchorTimeMs,
      },
      startTimeMs: anchorTimeMs,
      progressTimeMs: nextCursorTimeMs,
      cursorTimeMs: nextCursorTimeMs,
      speed: 1,
    });
  }, [
    activeSymbol,
    activeTimeframe,
    candles,
    chartFocusTimeMs,
    initialSession,
    lastPositionTimeMsRef,
    loading,
    archiveState,
    onBeginArchive,
    archiveBusy,
  ]);

  const handleStopReplay = useCallback(() => {
    onClearTradeSetup?.();
    const lastReplayTimeMs =
      replayState.status === 'idle'
        ? lastPositionTimeMsRef.current
        : replayState.cursorTimeMs;
    replayMemoryRef.current = null;
    if (lastReplayTimeMs !== null) {
      scheduleStoredReviewLocation(
        activeTimeframe,
        lastReplayTimeMs,
        lastVisibleSpanRef.current,
        null
      );
    }
    setChartFocusTimeMs(null);
    setReplayState({ status: 'idle' });
  }, [
    activeTimeframe,
    lastPositionTimeMsRef,
    lastVisibleSpanRef,
    onClearTradeSetup,
    replayMemoryRef,
    replayState,
    scheduleStoredReviewLocation,
  ]);

  const handleDoubleClickTime = useCallback(
    (timestampMs: number) => {
      const intervalMs = timeframeMs(activeTimeframe);
      // The right-side padding may extend beyond the current time. Replay
      // cannot start in the future, so keep that edge on the latest valid
      // instant while preserving the exact clicked period for past data.
      const cutInTimeMs = Math.min(timestampMs + intervalMs, Date.now());
      if (replayState.status !== 'idle') {
        const floor = minBackstepTimeMsRef?.current;
        if (settlementFailedRef.current ||
            (floor != null && cutInTimeMs < replayState.cursorTimeMs && cutInTimeMs < floor)) {
          // Still locate the clicked bar, without moving the simulation behind its ledger.
          setChartFocusTimeMs(timestampMs);
          setReplayState((prev) => prev.status === 'playing' ? { ...prev, status: 'paused' } : prev);
          toast.info(settlementFailedRef.current
            ? '模拟结算未完成，请先重试结算或重置账户'
            : '已定位到该 K 线，回放不能退到最近的模拟成交或挂单之前');
          return;
        }
      }
      if (daySession) {
        const cursor = Math.max(
          daySession.fromMs,
          Math.min(daySession.toMs, cutInTimeMs)
        );
        setChartFocusTimeMs(cursor - intervalMs);
        setReplayState((current) =>
          current.status === 'idle'
            ? current
            : {
                ...current,
                status: cursor === daySession.toMs ? 'completed' : 'paused',
                cursorTimeMs: cursor,
                progressTimeMs: Math.max(current.progressTimeMs, cursor),
              }
        );
        return;
      }
      if (onBeginArchive && !initialSession && replayState.status === 'idle') {
        void onBeginArchive(
          {
            ...archiveState,
            timestampMs: cutInTimeMs,
            videoContext: null,
            replay: {
              startTimeMs: cutInTimeMs,
              cursorTimeMs: cutInTimeMs,
              speed: 1,
            },
          },
          true
        );
        return;
      }
      setChartFocusTimeMs(cutInTimeMs - intervalMs);
      setReplayState((current) =>
        current.status === 'idle'
          ? {
              status: 'ready',
              context: {
                mode: 'free',
                symbol: activeSymbol,
                anchorTimeMs: cutInTimeMs,
              },
              startTimeMs: cutInTimeMs,
              progressTimeMs: cutInTimeMs,
              cursorTimeMs: cutInTimeMs,
              speed: 1,
            }
          : {
              ...current,
              status: 'paused',
              startTimeMs: Math.min(current.startTimeMs, cutInTimeMs),
              progressTimeMs: Math.max(current.progressTimeMs, cutInTimeMs),
              cursorTimeMs: cutInTimeMs,
            }
      );
    },
    [
      activeSymbol,
      activeTimeframe,
      archiveState,
      initialSession,
      onBeginArchive,
      daySession,
      replayState,
      minBackstepTimeMsRef,
      settlementFailedRef,
    ]
  );

  const handleNextBar = useCallback(() => {
    if (
      settlementFailedRef.current ||
      replayState.status === 'idle' ||
      archiveBusy ||
      loading ||
      setupEntryPending ||
      checkingGap
    ) {
      return;
    }
    if (daySession && replayState.cursorTimeMs >= daySession.toMs) return;
    const nextCursorMs = getNextCursorTimeMs(
      candles,
      replayState.cursorTimeMs,
      activeTimeframe
    );
    if (nextCursorMs === replayState.cursorTimeMs) {
      const resumePlayback = replayState.status === 'playing';
      setReplayState((prev) =>
        prev.status === 'idle' ? prev : { ...prev, status: 'paused' }
      );
      void prefetchFutureCandles().then((addedCount) => {
        if (addedCount < 0) return;
        setReplayState((prev) => {
          if (prev.status === 'idle') return prev;
          return {
            ...prev,
            status:
              addedCount > 0
                ? resumePlayback
                  ? 'playing'
                  : 'paused'
                : 'completed',
          };
        });
      });
      return;
    }

    if (nextCursorMs - replayState.cursorTimeMs > timeframeMs(activeTimeframe)) {
      void verifyReplayStep(replayState.cursorTimeMs, nextCursorMs).then(
        (verified) => {
          setReplayState((prev) => {
            if (prev !== replayState) return prev;
            if (verified === null) return { ...replayState, status: 'paused' };
            return {
              ...replayState,
              cursorTimeMs: verified,
              progressTimeMs: Math.max(replayState.progressTimeMs, verified),
            };
          });
        }
      );
      return;
    }

    setReplayState((prev) => {
      if (prev.status === 'idle') return prev;
      return {
        ...prev,
        status:
          daySession && nextCursorMs >= daySession.toMs
            ? 'completed'
            : prev.status === 'completed'
              ? 'paused'
              : prev.status,
        cursorTimeMs: nextCursorMs,
        progressTimeMs: Math.max(prev.progressTimeMs, nextCursorMs),
      };
    });

    if (shouldPrefetchFuture(candles, nextCursorMs, activeTimeframe)) {
      void prefetchFutureCandles();
    }
  }, [
    activeTimeframe,
    candles,
    replayState,
    setupEntryPending,
    prefetchFutureCandles,
    checkingGap,
    verifyReplayStep,
    settlementFailedRef,
    archiveBusy,
    loading,
    daySession,
  ]);

  const handlePrevBar = useCallback(() => {
    if (
      replayState.status === 'idle' ||
      archiveBusy ||
      setupEntryPending ||
      checkingGap
    ) {
      return;
    }
    const cursor = replayState.cursorTimeMs;
    const start = replayState.startTimeMs;
    const effectiveMinBackstep = minBackstepTimeMsRef?.current;
    if (effectiveMinBackstep != null && cursor <= effectiveMinBackstep) {
      toast.info('当前位置已有模拟成交或挂单记录，无法继续向前步退');
      return;
    }
    setReplayState((prev) =>
      prev.status === 'idle' ? prev : { ...prev, status: 'paused' }
    );
    void previousReplayCursor().then((previous) => {
      if (previous === null) return;
      const latestMinBackstep = minBackstepTimeMsRef?.current;
      if (latestMinBackstep != null && previous < latestMinBackstep) {
        toast.info('当前位置已有模拟成交或挂单记录，无法回退到模拟交易之前');
        return;
      }
      setReplayState((prev) =>
        prev.status === 'idle' ||
        prev.cursorTimeMs !== cursor ||
        prev.startTimeMs !== start
          ? prev
          : { ...prev, status: 'paused', cursorTimeMs: previous }
      );
    });
  }, [
    previousReplayCursor,
    replayState,
    archiveBusy,
    setupEntryPending,
    checkingGap,
    minBackstepTimeMsRef,
  ]);

  const handleTogglePlay = useCallback(() => {
    if (archiveBusy) return;
    setReplayState((prev) => {
      if (prev.status === 'idle') return prev;
      if (prev.daySession && prev.cursorTimeMs >= prev.daySession.toMs) return prev;
      const nextStatus = prev.status === 'playing' ? 'paused' : 'playing';
      return { ...prev, status: nextStatus };
    });
  }, [archiveBusy]);

  const handleNextBarRef = useRef(handleNextBar);
  useEffect(() => {
    handleNextBarRef.current = handleNextBar;
  }, [handleNextBar]);

  const replaySpeed = replayState.status === 'idle' ? 1 : replayState.speed;

  // Keep one stable timer per speed instead of recreating it for every cursor
  // update during high-speed replay.
  useEffect(() => {
    if (replayState.status !== 'playing') return;

    const intervalMs = Math.max(100, Math.floor(1000 / replaySpeed));
    const timer = setInterval(() => {
      // A confirmation or chart order edit must keep the price the user saw.
      if (document.querySelector('.confirm-overlay, [data-sim-overlay].is-dragging, [data-sim-price-axis-menu]')) return;
      handleNextBarRef.current();
    }, intervalMs);

    return () => {
      clearInterval(timer);
    };
  }, [replaySpeed, replayState.status]);

  // Build System Markers for Video Review
  const videoReplayContext =
    replayState.status !== 'idle' && replayState.context.mode === 'video'
      ? replayState.context
      : null;

  const systemMarkers = useMemo(() => {
    if (videoReplayContext) {
      return [
        buildVideoPublishedMarker(
          videoReplayContext.anchorTimeMs,
          videoReplayContext.title,
          candles,
          activeTimeframe
        ),
      ];
    }
    return [];
  }, [activeTimeframe, candles, videoReplayContext]);

  // Determine Visible Candles for Chart Canvas
  const replayCursorTimeMs =
    replayState.status === 'idle' ? null : replayState.cursorTimeMs;
  const partialReplay = useReplayPartialCandle(
    activeSymbol,
    activeTimeframe,
    market,
    daySession || setupEntryPending ? null : replayCursorTimeMs,
    candles,
    loading,
    effectiveCfdSource
  );
  const revealedCandles = useMemo(() => {
    if (setupEntryPending) return [];
    if (replayCursorTimeMs === null) return candles;
    const closed = filterVisibleCandles(candles, replayCursorTimeMs, activeTimeframe);
    if (daySession) {
      return closed.filter(
        (bar) =>
          bar.interval === activeTimeframe &&
          bar.timestampMs >= daySession.fromMs &&
          bar.timestampMs + timeframeMs(activeTimeframe) <= daySession.toMs
      );
    }
    return partialReplay.candle ? [...closed, partialReplay.candle] : closed;
  }, [
    activeTimeframe,
    candles,
    replayCursorTimeMs,
    partialReplay.candle,
    daySession,
    setupEntryPending,
  ]);

  // EMA and candles share this regular-session sequence; no overnight bars or hidden future bars.
  const visibleCandles = useMemo(
    () => (daySession ? [...previousDay.candles, ...revealedCandles] : revealedCandles),
    [daySession, previousDay.candles, revealedCandles]
  );

  const setupEntryMarker = useMemo(() => {
    if (
      !tradeSetup ||
      loading ||
      (replayCursorTimeMs !== null && replayCursorTimeMs < tradeSetup.entryTimeMs)
    ) {
      return undefined;
    }
    const anchor = findTradeSetupEntryAnchor(revealedCandles, tradeSetup);
    if (!anchor) return undefined;
    const inGap = !anchor.containsEntry;
    // A short gap can be positioned from the preceding real bar. During
    // longer market closures the plan remains readable in the summary.
    if (
      inGap &&
      tradeSetup.entryTimeMs >= anchor.closeTimeMs + timeframeMs(tradeSetup.timeframe)
    ) {
      return undefined;
    }
    const price = tradeSetup.prices.entry;
    const direction =
      tradeSetup.side === 'long' ? '做多' : tradeSetup.side === 'short' ? '做空' : '';
    const label = `${inGap ? '计划' : ''}${direction}入场`;
    return {
      timestampMs: inGap ? tradeSetup.entryTimeMs : anchor.bar.timestampMs,
      inGap,
      price,
      label: price === undefined ? `${label}时间` : `${label} · ${price}`,
      color: TRADE_SETUP_LEVELS[0].color,
      stop: tradeSetup.prices.sl,
      target: tradeSetup.targets?.at(-1) ?? tradeSetup.prices.tp ?? tradeSetup.prices.swing,
    };
  }, [tradeSetup, loading, replayCursorTimeMs, revealedCandles]);

  const visibleExits = useMemo(() => {
    if (!tradeSetup?.exits || loading || setupEntryPending) return [];
    return tradeSetup.exits.filter(({ timeMs }) => replayCursorTimeMs === null || timeMs < replayCursorTimeMs)
      .map((exit, index) => {
        const bar = findTradeSetupEntryAnchor(revealedCandles, tradeSetup, exit.timeMs);
        return { ...exit, timestampMs: bar?.containsEntry ? bar.bar.timestampMs : null, number: index + 1 };
      });
  }, [tradeSetup, loading, setupEntryPending, revealedCandles, replayCursorTimeMs]);
  const exitMarkers = useMemo(() => visibleExits.flatMap(({ timestampMs, price, number }) =>
    timestampMs == null ? [] : [{ timestampMs, price, label: `平仓 ${number} · ${price}` }]), [visibleExits]);
  const lastExit = visibleExits.at(-1);
  const setupRange = useMemo(() => fullTrade && setupEntryMarker && lastExit?.timestampMs != null
    ? { from: fullTrade.entryTimeMs, to: lastExit.timeMs } : null, [fullTrade, setupEntryMarker, lastExit]);
  const exitWarning = visibleExits.length > exitMarkers.length
    ? '部分平仓时间没有对应的 K 线或超出当前行情窗口，可切换到更大的周期查看。' : null;

  const setupEntryWarning =
    tradeSetup &&
    setupEntryStatus === 'missing' &&
    (!setupEntryMarker || setupEntryMarker.inGap)
      ? `入场时间暂无对应的 ${isCfd ? (effectiveCfdSource === 'exness' ? 'Exness 原生' : 'Gate CFD') : 'Bybit'} K 线，交易计划中的价位仍可查看。`
      : null;

  const handleLocateSetupEntry = useCallback(() => {
    if (!setupEntryMarker) return;
    setChartFocusTimeMs(setupEntryMarker.timestampMs);
    setFocusRevision((current) => current + 1);
  }, [setupEntryMarker]);

  const dayPriceRange = useMemo(() => {
    if (!daySession) return undefined;
    let minValue = Infinity;
    let maxValue = -Infinity;
    for (const bar of revealedCandles) {
      if (
        bar.interval !== activeTimeframe ||
        bar.timestampMs < daySession.fromMs ||
        bar.timestampMs + timeframeMs(activeTimeframe) > daySession.toMs
      ) {
        continue;
      }
      minValue = Math.min(minValue, bar.low);
      maxValue = Math.max(maxValue, bar.high);
    }
    for (const bar of previousDay.candles) {
      minValue = Math.min(minValue, bar.low);
      maxValue = Math.max(maxValue, bar.high);
    }
    return Number.isFinite(minValue) && Number.isFinite(maxValue)
      ? { minValue, maxValue }
      : undefined;
  }, [revealedCandles, activeTimeframe, daySession, previousDay.candles]);

  const candleCountdownMs =
    replayCursorTimeMs !== null && partialReplay.candle
      ? partialReplay.candle.timestampMs +
        timeframeMs(activeTimeframe) -
        replayCursorTimeMs
      : null;

  return {
    replayState,
    setReplayState,
    daySession,
    setupEntryPending,
    setupEntryMarker,
    setupEntryWarning,
    fullTrade,
    visibleExits,
    exitMarkers,
    setupRange,
    exitWarning,
    handleLocateSetupEntry,
    chartFocusTimeMs,
    setChartFocusTimeMs,
    focusRevision,
    setFocusRevision,
    setTimeframeSwitchAnchorTimeMs,
    archiveState,
    replayDataContextKey,
    videoReplayContext,
    systemMarkers,
    candles,
    loading,
    isLoadingEarlier,
    isLoadingLater,
    offlineWarning,
    error,
    checkingGap,
    handleLoadEarlier,
    handleLoadLater,
    handleRetryLoad,
    previousDay,
    partialReplay,
    revealedCandles,
    visibleCandles,
    dayPriceRange,
    candleCountdownMs,
    handleStartReplay,
    handleBeginRandomReplay,
    handleStartDayReplay,
    handleStartReplayFromCurrentPosition,
    handleStopReplay,
    handleDoubleClickTime,
    handleNextBar,
    handlePrevBar,
    handleTogglePlay,
  };
}
