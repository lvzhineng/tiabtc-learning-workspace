import { TradingSessionControl } from '@/chart/TradingSessionControl';
import { useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from 'react';
import type { ReviewSession, ReviewSessionState } from '@/api/review-session-api';
import type { ReviewArchiveSnapshot } from './ReviewSessionWorkspace';
import { TRADE_SETUP_LEVELS, tradeSetupDrawings, findTradeSetupEntryAnchor, type TradeSetupLink } from './trade-setup-link';
import { serializeDrawing } from '@/features/drawings/drawing-engine';
import {
  REVIEW_TIMEFRAMES,
  TIMEFRAME_DISPLAY_MAP,
  type ReviewTimeframe,
} from '@/domain/timeframe';
import { formatChartTime, timeframeMs } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import {
  fetchSymbols,
  addCustomSymbol,
  type PerpetualSymbolSearchItem,
} from '@/api/market-api';
import { ChartCanvas } from '@/chart/ChartCanvas';
import { lowerBoundCandle } from '@/chart/candle-retention';
import { CFD_SYMBOLS, fetchCfdCatalog, type CfdSymbol } from '@/api/cfd-api';
import { CfdSymbolPicker } from './CfdSymbolPicker';
import { captureChartPng } from '@/chart/capture-chart-png';
import { candlePricePrecision } from '@/chart/chart-price';
import { computeReadoutInfo, type ReadoutInfo } from '@/chart/candlestick-readout';
import type { ReplayState } from '@/features/replay/replay-state';
import {
  filterVisibleCandles,
  getNextCursorTimeMs,
  shouldPrefetchFuture,
} from '@/features/replay/free-replay-logic';
import { FreeReplayPanel } from '@/features/replay/FreeReplayPanel';
import { RandomReplayControl } from '@/features/replay/RandomReplayControl';
import { US_DAY_TIMEFRAMES, type UsDayReplay } from '@/features/replay/us-day-replay';
import { ReplayBookmarks } from '@/features/replay/ReplayBookmarks';
import type { VideoReviewContext } from '@/domain/review-context';
import { buildVideoPublishedMarker } from '@/chart/system-marker';
import { useCandleWorkspaceData } from './useCandleWorkspaceData';
import { useReplayPartialCandle } from './useReplayPartialCandle';
import { usePreviousDayCandles } from './usePreviousDayCandles';
import { useDrawingWorkspace } from './useDrawingWorkspace';
import { ChartReadoutBar } from './ChartReadoutBar';
import { PerpetualSymbolSearchDialog } from './PerpetualSymbolSearchDialog';
import {
  readLocalUiState,
  writeLocalUiState,
} from '@/ui/persistence/local-ui-state';
import { toast } from '@/ui/feedback/toast';
import {
  AlertCircle,
  ChevronDown,
  Copy,
  Download,
  RefreshCw,
  Search,
  Target,
  Video,
} from 'lucide-react';
import '@/styles/review-workspace.css';

import {
  REVIEW_UI_STORAGE_KEY, REVIEW_LOCATION_STORAGE_KEY, DEFAULT_REVIEW_VISIBLE_SPAN,
  MIN_REVIEW_TIMESTAMP_MS,
  normalizeReviewVisibleSpan, loadReviewUiPreferences, loadStoredReviewLocation,
  saveStoredReviewLocation, type StoredFreeReplay, type StoredReviewLocation,
} from './review-ui-state';

interface ChartWorkspaceProps {
  initialVideoContext?: VideoReviewContext | null;
  themeMode?: 'dark' | 'light';
  market?: 'perpetual' | 'cfd';
  initialSession?: ReviewSession | null;
  tradeSetup?: TradeSetupLink | null;
  tradeSetupWarning?: string | null;
  onClearTradeSetup?: () => void;
  archiveControls?: ReactNode;
  onArchiveSnapshotChange?: (snapshot: ReviewArchiveSnapshot) => void;
  onBeginArchive?: (state: ReviewSessionState) => Promise<void>;
  archiveBusy?: boolean;
}

export function ChartWorkspace({
  initialVideoContext,
  themeMode = 'dark',
  market = 'perpetual',
  initialSession = null,
  tradeSetup,
  tradeSetupWarning,
  onClearTradeSetup,
  archiveControls,
  onArchiveSnapshotChange,
  onBeginArchive,
  archiveBusy = false,
}: ChartWorkspaceProps) {
  const isCfd = market === 'cfd';
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    workspaceRootRef.current?.toggleAttribute('inert', archiveBusy);
    if (archiveBusy) setReplayState((current) => current.status === 'playing' ? { ...current, status: 'paused' } : current);
  }, [archiveBusy]);
  const [retiredGc] = useState(() => !isCfd && readLocalUiState(REVIEW_UI_STORAGE_KEY).symbol === 'GC');
  const [initialLocation] = useState<StoredReviewLocation | null>(
    () => initialSession ? {
      timeframe: initialSession.state.timeframe, timestampMs: initialSession.state.timestampMs,
      visibleSpan: initialSession.state.visibleSpan, replay: initialSession.state.replay,
    } : tradeSetup ? {
      timeframe: tradeSetup.timeframe, timestampMs: tradeSetup.entryTimeMs, visibleSpan: 80,
      replay: {
        startTimeMs: Math.max(MIN_REVIEW_TIMESTAMP_MS, tradeSetup.entryTimeMs - 6 * timeframeMs('60')),
        cursorTimeMs: tradeSetup.entryTimeMs,
        speed: 1,
      },
    } : loadStoredReviewLocation(market)
  );
  const [initialUiPreferences] = useState(() => ({ ...loadReviewUiPreferences(market), ...initialSession?.state }));
  useEffect(() => {
    if (retiredGc) writeLocalUiState(REVIEW_LOCATION_STORAGE_KEY, {});
  }, [retiredGc]);
  const restoredTimestampMs = initialSession ? initialSession.state.timestampMs : initialVideoContext
    ? null
    : initialLocation?.timestampMs ?? null;
  const restoredFreeReplay = initialSession ? initialSession.state.replay : initialVideoContext
    ? null
    : initialLocation?.replay ?? null;
  const restoredFocusTimeMs = tradeSetup?.entryTimeMs ?? (restoredFreeReplay && initialLocation
    ? restoredFreeReplay.cursorTimeMs - (initialSession ? 1 : timeframeMs(initialLocation.timeframe))
    : restoredTimestampMs);
  const [symbols, setSymbols] = useState<string[]>(isCfd ? CFD_SYMBOLS.map((item) => item.symbol) : ['BTCUSDT']);
  const [cfdSymbols, setCfdSymbols] = useState<CfdSymbol[]>(CFD_SYMBOLS);
  const [catalogLoading, setCatalogLoading] = useState(isCfd);
  const [catalogWarning, setCatalogWarning] = useState<string | null>(null);
  const [catalogTrusted, setCatalogTrusted] = useState(false);
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  // A fresh Gate backend registers dynamic symbols when the directory arrives.
  const waitingForSetupCatalog = Boolean(isCfd && tradeSetup && (catalogLoading || catalogTrusted) &&
    !symbols.includes(tradeSetup.symbol));
  const [linkedPerpetualSymbol] = useState(() => isCfd ? undefined : tradeSetup?.symbol);
  const [activeSymbol, setActiveSymbol] = useState<string>(
    tradeSetup?.symbol ?? initialVideoContext?.symbol ?? initialUiPreferences.symbol
  );
  const [activeTimeframe, setActiveTimeframe] = useState<ReviewTimeframe>(
    initialLocation?.timeframe || '60'
  );
  const [isLogScale, setIsLogScale] = useState<boolean>(
    initialUiPreferences.isLogScale
  );
  const [sessionBands, setSessionBands] = useState(
    initialUiPreferences.sessionBands
  );
  const [showWeekendBands, setShowWeekendBands] = useState(
    initialUiPreferences.showWeekendBands
  );
  const [showBarCount, setShowBarCount] = useState(initialUiPreferences.showBarCount);
  const [chartFocusTimeMs, setChartFocusTimeMs] = useState<number | null>(
    restoredFocusTimeMs
  );
  const [focusRevision, setFocusRevision] = useState(0);
  const [timeframeSwitchAnchorTimeMs, setTimeframeSwitchAnchorTimeMs] =
    useState<number | null>(restoredFocusTimeMs);
  const lastPositionTimeMsRef = useRef<number | null>(
    restoredTimestampMs
  );
  const lastVisibleSpanRef = useRef(
    initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN
  );
  const pendingLocationRef = useRef<StoredReviewLocation | null>(null);
  const persistLocationTimerRef = useRef<number | null>(null);
  const replayMemoryRef = useRef<StoredFreeReplay | null>(restoredFreeReplay);
  const [archiveViewport, setArchiveViewport] = useState(() => ({
    timestampMs: restoredTimestampMs ?? Date.now(),
    visibleSpan: initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN,
  }));
  const viewportTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (viewportTimerRef.current !== null) window.clearTimeout(viewportTimerRef.current);
  }, [activeSymbol, activeTimeframe]);

  const flushStoredReviewLocation = useCallback(() => {
    if (persistLocationTimerRef.current !== null) {
      window.clearTimeout(persistLocationTimerRef.current);
      persistLocationTimerRef.current = null;
    }
    if (pendingLocationRef.current) {
      saveStoredReviewLocation(pendingLocationRef.current, market);
      pendingLocationRef.current = null;
    }
  }, [market]);

  const scheduleStoredReviewLocation = useCallback(
    (
      timeframe: ReviewTimeframe,
      timestampMs: number,
      visibleSpan = lastVisibleSpanRef.current,
      replay = replayMemoryRef.current
    ) => {
      if (tradeSetup || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
      const normalizedVisibleSpan = normalizeReviewVisibleSpan(visibleSpan);
      lastVisibleSpanRef.current = normalizedVisibleSpan;
      pendingLocationRef.current = {
        timeframe,
        timestampMs: Math.round(timestampMs),
        visibleSpan: normalizedVisibleSpan,
        replay,
      };
      if (persistLocationTimerRef.current !== null) return;
      persistLocationTimerRef.current = window.setTimeout(
        flushStoredReviewLocation,
        250
      );
    },
    [tradeSetup, flushStoredReviewLocation]
  );

  useEffect(() => {
    window.addEventListener('pagehide', flushStoredReviewLocation);
    return () => {
      window.removeEventListener('pagehide', flushStoredReviewLocation);
      flushStoredReviewLocation();
    };
  }, [flushStoredReviewLocation]);

  useEffect(() => {
    writeLocalUiState(isCfd ? 'tiabtc-cfd-ui-v1' : REVIEW_UI_STORAGE_KEY, {
      symbol: initialVideoContext || tradeSetup ? initialUiPreferences.symbol : activeSymbol,
      isLogScale,
      sessionBands,
      showWeekendBands,
      showEma20: initialUiPreferences.showEma20,
      showBarCount,
    });
  }, [
    activeSymbol,
    tradeSetup,
    initialUiPreferences.symbol,
    initialUiPreferences.showEma20,
    initialVideoContext,
    isLogScale,
    sessionBands,
    showWeekendBands,
    showBarCount,
    isCfd,
  ]);

  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  // Read the latest hovered bar from event handlers without making the copy /
  // export callbacks (and the memoized chart toolbar) change on every move.
  const hoveredCandleRef = useRef<Candlestick | null>(null);
  hoveredCandleRef.current = hoveredCandle;
  const [copyingChart, setCopyingChart] = useState(false);
  const [exportingChart, setExportingChart] = useState(false);
  const chartAreaRef = useRef<HTMLDivElement | null>(null);

  const [showSymbolSearch, setShowSymbolSearch] = useState<boolean>(false);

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
        status: restoredFreeReplay.daySession && restoredFreeReplay.cursorTimeMs >= restoredFreeReplay.daySession.toMs ? 'completed' : 'paused',
        context: initialSession?.state.videoContext ?? {
          mode: 'free',
          symbol: activeSymbol,
          anchorTimeMs: restoredFreeReplay.startTimeMs,
        },
        startTimeMs: restoredFreeReplay.startTimeMs,
        progressTimeMs: restoredFreeReplay.cursorTimeMs,
        cursorTimeMs: restoredFreeReplay.cursorTimeMs,
        speed: restoredFreeReplay.speed,
        ...(isCfd && restoredFreeReplay.daySession ? { daySession: restoredFreeReplay.daySession } : {}),
      };
    }
    return { status: 'idle' };
  });
  const daySession = isCfd && replayState.status !== 'idle' ? replayState.daySession : undefined;
  const [setupEntryStatus, setSetupEntryStatus] = useState<'pending' | 'ready' | 'missing'>(tradeSetup ? 'pending' : 'ready');
  const setupEntryPending = Boolean(tradeSetup && setupEntryStatus === 'pending');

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
  }, [activeTimeframe, replayState, scheduleStoredReviewLocation]);

  const handleViewportAnchorChange = useCallback(
    (timestampMs: number, visibleSpan: number) => {
      lastPositionTimeMsRef.current = timestampMs;
      // Keep navigation synchronous, but only serialize the archive once a
      // drag settles instead of re-rendering the workspace on every frame.
      if (viewportTimerRef.current !== null) window.clearTimeout(viewportTimerRef.current);
      viewportTimerRef.current = window.setTimeout(() => {
        viewportTimerRef.current = null;
        setArchiveViewport({ timestampMs, visibleSpan: normalizeReviewVisibleSpan(visibleSpan) });
      }, 100);
      scheduleStoredReviewLocation(
        activeTimeframe,
        timestampMs,
        visibleSpan
      );
    },
    [activeTimeframe, scheduleStoredReviewLocation]
  );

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
    !waitingForSetupCatalog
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
    setReplayState((current) => current.status === 'idle' ? current : {
      ...current, cursorTimeMs: closeTimeMs, progressTimeMs: closeTimeMs,
    });
    setSetupEntryStatus('ready');
  }, [candles, tradeSetup, error, loading, setupEntryPending]);
  // Gate serializes public requests; give today's candles priority.
  const previousDay = usePreviousDayCandles(activeSymbol, activeTimeframe, daySession?.date ?? null,
    !loading);

  // One-shot anchor for the timeframe switch fetch; clear once data arrives so
  // subsequent live requests are not pinned to a historical window.
  useEffect(() => {
    if (
      loading ||
      candles.length === 0 ||
      timeframeSwitchAnchorTimeMs === null
    ) {
      return;
    }
    setTimeframeSwitchAnchorTimeMs(null);
  }, [candles.length, loading, timeframeSwitchAnchorTimeMs]);

  // A newly listed symbol can inherit a historical cursor from the previous
  // chart. If the loaded bars all start after that cursor, drop the stale
  // focus so the live tip is visible.
  useEffect(() => {
    if (replayState.status !== 'idle' || loading || candles.length === 0 || chartFocusTimeMs === null) {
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
    loading,
    scheduleStoredReviewLocation,
    replayState.status,
  ]);

  const drawingWorkspace = useDrawingWorkspace(activeSymbol, activeTimeframe,
    initialSession ? 'session' : isCfd ? 'cfd' : 'server',
    initialSession ? { reviewSessionId: initialSession.id } : undefined,
    archiveBusy,
    !waitingForSetupCatalog && (isCfd || linkedPerpetualSymbol !== activeSymbol || !setupEntryPending)
  );
  const { drawings, ready: drawingReady, selectedDrawingId, flushDrawingSaves, savingDrawings } = drawingWorkspace;
  const setupDrawings = useMemo(() => tradeSetup ? tradeSetupDrawings(tradeSetup) : [], [tradeSetup]);
  const archiveState = useMemo<ReviewSessionState>(() => ({
    symbol: activeSymbol, timeframe: activeTimeframe,
    timestampMs: Math.min(Date.now(), replayState.status === 'idle'
      ? archiveViewport.timestampMs : replayState.cursorTimeMs),
    visibleSpan: archiveViewport.visibleSpan,
    replay: replayState.status === 'idle' ? null : {
      startTimeMs: replayState.startTimeMs, cursorTimeMs: replayState.cursorTimeMs, speed: replayState.speed,
      ...(replayState.daySession ? { daySession: replayState.daySession } : {}),
    },
    isLogScale, sessionBands, showWeekendBands,
    videoContext: replayState.status !== 'idle' && replayState.context.mode === 'video' ? replayState.context : null,
  }), [activeSymbol, activeTimeframe, archiveViewport, replayState, isLogScale, sessionBands, showWeekendBands]);
  useEffect(() => {
    onArchiveSnapshotChange?.({
      state: archiveState, drawings: [...drawings, ...setupDrawings].map(serializeDrawing),
      ready: drawingReady && !loading && !setupEntryPending, flushDrawings: flushDrawingSaves, savingDrawings,
    });
  }, [archiveState, drawings, setupDrawings, drawingReady, loading, setupEntryPending, flushDrawingSaves, savingDrawings, onArchiveSnapshotChange]);
  const replayDataContextKey =
    replayState.status === 'idle'
      ? 'live'
      : `${replayState.context.mode}:${replayState.startTimeMs}`;

  const handleTimeframeChange = useCallback(
    (nextTimeframe: ReviewTimeframe) => {
      if (daySession && !US_DAY_TIMEFRAMES.includes(nextTimeframe)) return;
      if (nextTimeframe === activeTimeframe) return;
      onClearTradeSetup?.();
      const selectedDrawing = drawings.find(
        (drawing) => drawing.id === selectedDrawingId
      );
      // Anchored text and notes store a screen fraction instead of a date.
      const lastAnchor = selectedDrawing?.points.at(-1)?.timestampMs;
      const drawingAnchorTimeMs = lastAnchor != null && lastAnchor > 1 ? lastAnchor : null;
      const replayAnchorTimeMs =
        replayState.status === 'idle' ? null : replayState.cursorTimeMs;
      // Keep an explicit review anchor (drawing / replay / double-click focus).
      // Do not use hoveredCandle: crosshair hover would pin mid-history bars to
      // the right edge and shove the live tip off-screen after a timeframe switch.
      const anchorTimeMs =
        drawingAnchorTimeMs ??
        replayAnchorTimeMs ??
        lastPositionTimeMsRef.current ??
        chartFocusTimeMs ??
        null;
      setTimeframeSwitchAnchorTimeMs(anchorTimeMs);
      setChartFocusTimeMs(anchorTimeMs);
      setActiveTimeframe(nextTimeframe);
      scheduleStoredReviewLocation(nextTimeframe, anchorTimeMs ?? Date.now());
    },
    [
      activeTimeframe,
      daySession,
      chartFocusTimeMs,
      drawings,
      onClearTradeSetup,
      replayState,
      scheduleStoredReviewLocation,
      selectedDrawingId,
    ]
  );

  const handleSymbolChange = useCallback(
    (nextSymbol: string, options?: { resetToLatest?: boolean }) => {
      if (nextSymbol === activeSymbol) return;
      onClearTradeSetup?.();
      if (initialSession && onBeginArchive) {
        void onBeginArchive({
          ...archiveState, symbol: nextSymbol, videoContext: null,
          timestampMs: options?.resetToLatest && replayState.status === 'idle' ? Date.now() : archiveState.timestampMs,
          replay: archiveState.replay ? {
            ...archiveState.replay, startTimeMs: archiveState.replay.cursorTimeMs,
          } : null,
          ...(daySession ? { replay: null } : {}),
        });
        return;
      }
      if (isCfd) {
        if (daySession) replayMemoryRef.current = null;
        setReplayState((current) => current.status === 'idle' || current.daySession ? { status: 'idle' } : {
          ...current,
          status: 'paused',
          context: { mode: 'free', symbol: nextSymbol, anchorTimeMs: current.startTimeMs },
        });
      }
      const resetToLatest =
        options?.resetToLatest === true && replayState.status === 'idle';
      if (resetToLatest) {
        const latestTimeMs = Date.now();
        setTimeframeSwitchAnchorTimeMs(null);
        setChartFocusTimeMs(null);
        lastPositionTimeMsRef.current = latestTimeMs;
        scheduleStoredReviewLocation(activeTimeframe, latestTimeMs);
        setActiveSymbol(nextSymbol);
        return;
      }
      const replayAnchorTimeMs =
        replayState.status === 'idle' ? null : replayState.cursorTimeMs;
      const anchorTimeMs =
        replayAnchorTimeMs ??
        lastPositionTimeMsRef.current ??
        chartFocusTimeMs ??
        null;
      setTimeframeSwitchAnchorTimeMs(anchorTimeMs);
      setChartFocusTimeMs(anchorTimeMs);
      lastPositionTimeMsRef.current = anchorTimeMs;
      if (anchorTimeMs !== null) {
        scheduleStoredReviewLocation(activeTimeframe, anchorTimeMs);
      }
      setActiveSymbol(nextSymbol);
    },
    [
      activeSymbol,
      activeTimeframe,
      chartFocusTimeMs,
      replayState,
      scheduleStoredReviewLocation,
      isCfd,
      initialSession,
      onBeginArchive,
      onClearTradeSetup,
      archiveState,
      daySession,
    ]
  );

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
  }, [initialVideoContext, initialSession]);

  // Load symbol list on mount
  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    if (isCfd) {
      void fetchCfdCatalog(catalogRefresh > 0).then((catalog) => {
        if (cancelled) return;
        setCfdSymbols(catalog.symbols);
        setSymbols(catalog.symbols.map((item) => item.symbol));
        setCatalogWarning(catalog.warning);
        setCatalogTrusted(!catalog.stale && !catalog.warning);
      }).catch((cause: unknown) => {
        if (!cancelled) {
          setCatalogTrusted(false);
          setCatalogWarning(cause instanceof Error ? cause.message : '品种目录加载失败，使用已有目录');
        }
      }).finally(() => { if (!cancelled) setCatalogLoading(false); });
      return () => { cancelled = true; };
    }
    void fetchSymbols()
      .then((list) => {
        if (cancelled) return;
        if (list.length > 0) {
          setSymbols(list);
          setCatalogTrusted(true);
        }
      })
      .catch((err) => {
        if (!cancelled) setCatalogTrusted(false);
        console.warn('拉取 Symbol 列表失败:', err);
      }).finally(() => { if (!cancelled) setCatalogLoading(false); });
    return () => { cancelled = true; };
  }, [isCfd, catalogRefresh]);

  useEffect(() => {
    // The server includes known historical scopes. A symbol absent from a
    // successful fresh directory and local history is an orphaned preference.
    // Offline/stale directories and archived sessions must retain their scope.
    if (catalogLoading || !catalogTrusted || initialSession || symbols.includes(activeSymbol)) return;
    if (!isCfd) {
      if (activeSymbol !== linkedPerpetualSymbol) setActiveSymbol(symbols[0]);
      return;
    }
    const fallback = cfdSymbols.find((item) => item.symbol === 'XAUUSD') ?? cfdSymbols[0];
    if (!fallback) return;
    onClearTradeSetup?.();
    const now = Date.now();
    replayMemoryRef.current = null;
    setReplayState({ status: 'idle' });
    setTimeframeSwitchAnchorTimeMs(null);
    setChartFocusTimeMs(null);
    lastPositionTimeMsRef.current = now;
    setActiveSymbol(fallback.symbol);
    scheduleStoredReviewLocation(activeTimeframe, now);
    toast.warning(tradeSetup ? `Gate CFD 品种目录中没有 ${activeSymbol}，已切换到 ${fallback.name}。`
      : `上次选择的品种已失效，已切换到 ${fallback.name}。`);
  }, [activeSymbol, activeTimeframe, catalogLoading, catalogTrusted, symbols, tradeSetup, cfdSymbols, initialSession, isCfd, linkedPerpetualSymbol, onClearTradeSetup, scheduleStoredReviewLocation]);

  useEffect(() => {
    setHoveredCandle(null);
  }, [activeSymbol, activeTimeframe, replayDataContextKey]);

  // Replay Actions
  const handleStartReplay = useCallback((symbol: string, startTimeMs: number, timeframe = activeTimeframe, session?: UsDayReplay) => {
    onClearTradeSetup?.();
    if (onBeginArchive) {
      void onBeginArchive({
        ...archiveState, symbol, timeframe, timestampMs: startTimeMs, videoContext: null,
        replay: { startTimeMs, cursorTimeMs: startTimeMs, speed: 1, ...(session ? { daySession: session } : {}) },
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
  }, [activeTimeframe, archiveState, onBeginArchive, onClearTradeSetup]);

  const handleBeginRandomReplay = useCallback(() => {
    setReplayState((current) => current.status === 'idle' ? current : { ...current, status: 'paused' });
  }, []);

  const handleStartDayReplay = useCallback((symbol: string, session: UsDayReplay) => {
    handleStartReplay(symbol, session.fromMs,
      US_DAY_TIMEFRAMES.includes(activeTimeframe) ? activeTimeframe : '1', session);
  }, [activeTimeframe, handleStartReplay]);

  const handleStartReplayFromCurrentPosition = useCallback(() => {
    if (archiveBusy || loading || candles.length === 0) return;

    const firstCandleTimeMs = candles[0].timestampMs;
    const lastCandleTimeMs = candles[candles.length - 1].timestampMs;
    const requestedAnchorTimeMs =
      lastPositionTimeMsRef.current ?? chartFocusTimeMs ?? lastCandleTimeMs;
    const anchorTimeMs = Math.min(
      Date.now(), lastCandleTimeMs,
      Math.max(firstCandleTimeMs, requestedAnchorTimeMs)
    );
    const candidate = Math.min(Date.now(), getNextCursorTimeMs(
      candles,
      anchorTimeMs,
      activeTimeframe
    ));
    // An anchor inside a break must enter replay before crossing it.
    const nextCursorTimeMs = candidate - anchorTimeMs > timeframeMs(activeTimeframe) ? anchorTimeMs : candidate;

    if (onBeginArchive) {
      void onBeginArchive({
        ...archiveState, timestampMs: nextCursorTimeMs, videoContext: null,
        replay: { startTimeMs: anchorTimeMs, cursorTimeMs: nextCursorTimeMs, speed: 1 },
      });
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
  }, [activeSymbol, activeTimeframe, candles, chartFocusTimeMs, loading, archiveState, onBeginArchive, archiveBusy]);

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
  }, [activeTimeframe, onClearTradeSetup, replayState, scheduleStoredReviewLocation]);

  const handleDoubleClickTime = useCallback(
    (timestampMs: number) => {
      const intervalMs = timeframeMs(activeTimeframe);
      // The right-side padding may extend beyond the current time.  Replay
      // cannot start in the future, so keep that edge on the latest valid
      // instant while preserving the exact clicked period for past data.
      const cutInTimeMs = Math.min(timestampMs + intervalMs, Date.now());
      if (daySession) {
        const cursor = Math.max(daySession.fromMs, Math.min(daySession.toMs, cutInTimeMs));
        setChartFocusTimeMs(cursor - intervalMs);
        setReplayState((current) => current.status === 'idle' ? current : {
          ...current, status: cursor === daySession.toMs ? 'completed' : 'paused',
          cursorTimeMs: cursor, progressTimeMs: Math.max(current.progressTimeMs, cursor),
        });
        return;
      }
      if (onBeginArchive) {
        void onBeginArchive({
          ...archiveState, timestampMs: cutInTimeMs, videoContext: null,
          replay: { startTimeMs: cutInTimeMs, cursorTimeMs: cutInTimeMs, speed: 1 },
        });
        return;
      }
      setChartFocusTimeMs(cutInTimeMs - intervalMs);
      setReplayState({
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
      });
    },
    [activeSymbol, activeTimeframe, archiveState, onBeginArchive, daySession]
  );

  const handleNextBar = useCallback(() => {
    if (replayState.status === 'idle' || archiveBusy || loading || setupEntryPending || checkingGap) return;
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
      void verifyReplayStep(replayState.cursorTimeMs, nextCursorMs).then((verified) => {
        setReplayState(prev => {
          if (prev !== replayState) return prev;
          if (verified === null) return { ...replayState, status: 'paused' };
          return { ...replayState, cursorTimeMs: verified, progressTimeMs: Math.max(replayState.progressTimeMs, verified) };
        });
      });
      return;
    }

    setReplayState((prev) => {
      if (prev.status === 'idle') return prev;
      return {
        ...prev,
        status: daySession && nextCursorMs >= daySession.toMs ? 'completed' : prev.status === 'completed' ? 'paused' : prev.status,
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
    archiveBusy,
    loading,
    daySession,
  ]);

  const handlePrevBar = useCallback(() => {
    if (replayState.status === 'idle' || archiveBusy || setupEntryPending || checkingGap) return;
    const cursor = replayState.cursorTimeMs;
    const start = replayState.startTimeMs;
    setReplayState((prev) => prev.status === 'idle' ? prev : { ...prev, status: 'paused' });
    void previousReplayCursor().then((previous) => {
      if (previous === null) return;
      setReplayState((prev) => prev.status === 'idle' || prev.cursorTimeMs !== cursor || prev.startTimeMs !== start
        ? prev : { ...prev, status: 'paused', cursorTimeMs: previous });
    });
  }, [previousReplayCursor, replayState, archiveBusy, setupEntryPending, checkingGap]);

  const handleTogglePlay = useCallback(() => {
    if (archiveBusy) return;
    setReplayState((prev) => {
      if (prev.status === 'idle') return prev;
      if (prev.daySession && prev.cursorTimeMs >= prev.daySession.toMs) return prev;
      const nextStatus = prev.status === 'playing' ? 'paused' : 'playing';
      return { ...prev, status: nextStatus };
    });
  }, [archiveBusy]);

  const handleSetSpeed = useCallback((speed: number) => {
    setReplayState((prev) => {
      if (prev.status === 'idle') return prev;
      return { ...prev, speed };
    });
  }, []);

  const handleNextBarRef = useRef(handleNextBar);
  useEffect(() => {
    handleNextBarRef.current = handleNextBar;
  }, [handleNextBar]);
  const replaySpeed =
    replayState.status === 'idle' ? 1 : replayState.speed;

  // Keep one stable timer per speed instead of recreating it for every cursor
  // update during high-speed replay.
  useEffect(() => {
    if (replayState.status !== 'playing') return;

    const intervalMs = Math.max(100, Math.floor(1000 / replaySpeed));
    const timer = setInterval(() => {
      handleNextBarRef.current();
    }, intervalMs);

    return () => {
      clearInterval(timer);
    };
  }, [replaySpeed, replayState.status]);

  const handleSelectSymbol = useCallback(
    async (item: PerpetualSymbolSearchItem) => {
      const alreadyAdded = item.added || symbols.includes(item.symbol);
      const selectedSymbol = alreadyAdded
        ? item.symbol
        : await addCustomSymbol(item.symbol);
      setSymbols((current) =>
        current.includes(selectedSymbol)
          ? current
          : [...current, selectedSymbol]
      );
      handleSymbolChange(selectedSymbol, { resetToLatest: !alreadyAdded });
    },
    [handleSymbolChange, symbols]
  );

  const [cfdPickerOpenSignal, setCfdPickerOpenSignal] = useState(0);

  useEffect(() => {
    const handleWorkspaceShortcuts = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        document.querySelector('[aria-modal="true"]')
      ) {
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (isCfd) {
          setCfdPickerOpenSignal((value) => value + 1);
        } else {
          setShowSymbolSearch(true);
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName.toUpperCase()) ||
          target.isContentEditable)
      ) {
        return;
      }
      if (/^[1-7]$/.test(event.key)) {
        const nextTimeframe = REVIEW_TIMEFRAMES[Number(event.key) - 1];
        if (nextTimeframe) {
          event.preventDefault();
          handleTimeframeChange(nextTimeframe);
        }
      }
    };
    window.addEventListener('keydown', handleWorkspaceShortcuts);
    return () => window.removeEventListener('keydown', handleWorkspaceShortcuts);
  }, [handleTimeframeChange, isCfd]);

  // Build System Markers for Video Review
  const videoReplayContext =
    replayState.status !== 'idle' &&
    replayState.context.mode === 'video'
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
    activeSymbol, activeTimeframe, market, daySession || setupEntryPending ? null : replayCursorTimeMs, candles, loading
  );
  const revealedCandles = useMemo(
    () => {
      if (setupEntryPending) return [];
      if (replayCursorTimeMs === null) return candles;
      const closed = filterVisibleCandles(candles, replayCursorTimeMs, activeTimeframe);
      if (daySession) return closed.filter((bar) => bar.interval === activeTimeframe &&
        bar.timestampMs >= daySession.fromMs && bar.timestampMs + timeframeMs(activeTimeframe) <= daySession.toMs);
      return partialReplay.candle ? [...closed, partialReplay.candle] : closed;
    },
    [activeTimeframe, candles, replayCursorTimeMs, partialReplay.candle, daySession, setupEntryPending]
  );
  // EMA and candles share this regular-session sequence; no overnight bars or hidden future bars.
  const visibleCandles = useMemo(() => daySession
    ? [...previousDay.candles, ...revealedCandles] : revealedCandles,
    [daySession, previousDay.candles, revealedCandles]);
  const setupEntryMarker = useMemo(() => {
    if (!tradeSetup || loading || replayCursorTimeMs === null ||
      replayCursorTimeMs < tradeSetup.entryTimeMs) return undefined;
    const anchor = findTradeSetupEntryAnchor(revealedCandles, tradeSetup);
    if (!anchor) return undefined;
    const inGap = !anchor.containsEntry;
    // A short gap can be positioned from the preceding real bar. During
    // longer market closures the plan remains readable in the summary.
    if (inGap && tradeSetup.entryTimeMs >= anchor.closeTimeMs + timeframeMs(tradeSetup.timeframe)) return undefined;
    const price = tradeSetup.prices.entry;
    const direction = tradeSetup.side === 'long' ? '做多' : tradeSetup.side === 'short' ? '做空' : '';
    const label = `${inGap ? '计划' : ''}${direction}入场`;
    return {
      timestampMs: inGap ? tradeSetup.entryTimeMs : anchor.bar.timestampMs,
      inGap,
      price,
      label: price === undefined ? `${label}时间` : `${label} · ${price}`,
      color: TRADE_SETUP_LEVELS[0].color,
    };
  }, [tradeSetup, loading, replayCursorTimeMs, revealedCandles]);
  const setupEntryWarning = tradeSetup && setupEntryStatus === 'missing' &&
    (!setupEntryMarker || setupEntryMarker.inGap)
    ? `入场时间暂无对应的 ${isCfd ? 'Gate CFD' : 'Bybit'} K 线，交易计划中的价位仍可查看。`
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
      if (bar.interval !== activeTimeframe || bar.timestampMs < daySession.fromMs ||
          bar.timestampMs + timeframeMs(activeTimeframe) > daySession.toMs) continue;
      minValue = Math.min(minValue, bar.low);
      maxValue = Math.max(maxValue, bar.high);
    }
    for (const bar of previousDay.candles) {
      minValue = Math.min(minValue, bar.low);
      maxValue = Math.max(maxValue, bar.high);
    }
    return Number.isFinite(minValue) && Number.isFinite(maxValue) ? { minValue, maxValue } : undefined;
  }, [revealedCandles, activeTimeframe, daySession, previousDay.candles]);
  const hoveredBar = hoveredCandle ? visibleCandles[lowerBoundCandle(visibleCandles, hoveredCandle.timestampMs)] : null;
  const displayCandle = hoveredBar && hoveredBar.timestampMs === hoveredCandle?.timestampMs
    ? hoveredBar : visibleCandles.at(-1);
  const candleCountdownMs = replayCursorTimeMs !== null && partialReplay.candle
    ? partialReplay.candle.timestampMs + timeframeMs(activeTimeframe) - replayCursorTimeMs
    : null;
  const copyChart = useCallback(async () => {
    if (!chartAreaRef.current || copyingChart) return;
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      toast.error('当前浏览器不支持复制图片到剪贴板');
      return;
    }
    const chartTimeMs =
      hoveredCandleRef.current?.timestampMs ??
      lastPositionTimeMsRef.current ??
      visibleCandles[visibleCandles.length - 1]?.timestampMs;
    setCopyingChart(true);
    try {
      const png = captureChartPng(chartAreaRef.current, themeMode, {
        symbol: activeSymbol,
        time: chartTimeMs === undefined ? undefined : `北京时间 ${formatChartTime(chartTimeMs, activeTimeframe)}`,
        timeframe: TIMEFRAME_DISPLAY_MAP[activeTimeframe],
        source: isCfd ? 'Gate CFD' : 'Bybit',
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toast.success('K 线图已复制到剪贴板');
    } catch (cause) {
      toast.error(
        `复制图表失败: ${cause instanceof Error ? cause.message : '浏览器拒绝了剪贴板操作'}`
      );
    } finally {
      setCopyingChart(false);
    }
  }, [activeSymbol, activeTimeframe, copyingChart, themeMode, visibleCandles, isCfd]);
  const exportChart = useCallback(async () => {
    if (!chartAreaRef.current || exportingChart) return;
    const chartTimeMs = hoveredCandleRef.current?.timestampMs ?? lastPositionTimeMsRef.current ??
      visibleCandles[visibleCandles.length - 1]?.timestampMs;
    setExportingChart(true);
    try {
      const png = await captureChartPng(chartAreaRef.current, themeMode, {
        symbol: activeSymbol,
        time: chartTimeMs === undefined ? undefined : `北京时间 ${formatChartTime(chartTimeMs, activeTimeframe)}`,
        timeframe: TIMEFRAME_DISPLAY_MAP[activeTimeframe],
        source: isCfd ? 'Gate CFD' : 'Bybit 永续',
      });
      const url = URL.createObjectURL(png);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${isCfd ? 'Gate-CFD' : 'Bybit'}-${activeSymbol}-${TIMEFRAME_DISPLAY_MAP[activeTimeframe]}-${Date.now()}.png`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success('图表图片已导出');
    } catch (cause) {
      toast.error(`导出图片失败: ${cause instanceof Error ? cause.message : '图片生成失败'}`);
    } finally {
      setExportingChart(false);
    }
  }, [activeSymbol, activeTimeframe, exportingChart, isCfd, themeMode, visibleCandles]);
  const hasVisibleCandles = visibleCandles.length > 0;
  // Keep the element identity stable across hover / layout renders so the
  // memoized ChartCanvas can skip work while only the crosshair readout changes.
  const chartToolbarActions = useMemo(() => (
    <>
      <button
        type="button"
        className="ui-btn review-copy-chart"
        onClick={copyChart}
        disabled={copyingChart || loading || !hasVisibleCandles}
        title="复制当前 K 线图到剪贴板"
      >
        {copyingChart ? <RefreshCw size={13} className="spin" /> : <Copy size={13} />}
        <span>{copyingChart ? '复制中' : '复制图表'}</span>
      </button>
      <button
        type="button"
        className="ui-btn review-copy-chart review-export-chart"
        onClick={exportChart}
        disabled={exportingChart || loading || !hasVisibleCandles}
        title="下载当前 K 线图为 PNG 图片"
      >
        {exportingChart ? <RefreshCw size={13} className="spin" /> : <Download size={13} />}
        <span>{exportingChart ? '导出中' : '导出图片'}</span>
      </button>
    </>
  ), [copyChart, copyingChart, exportChart, exportingChart, hasVisibleCandles, loading]);
  const chartSessionBands = useMemo(
    () => (daySession ? [] : sessionBands),
    [daySession, sessionBands]
  );
  const cfdPricePrecision = isCfd ? cfdSymbols.find((item) => item.symbol === activeSymbol)?.pricePrecision : undefined;
  const pickerSymbols = useMemo(() => cfdSymbols.some((item) => item.symbol === activeSymbol)
    ? cfdSymbols : [...cfdSymbols, { symbol: activeSymbol, name: activeSymbol, categoryId: -1,
      categoryName: '历史品种', status: 'unavailable', isBase: true }], [activeSymbol, cfdSymbols]);
  const displayedPricePrecision = useMemo(
    () => cfdPricePrecision ?? candlePricePrecision(visibleCandles),
    [visibleCandles, cfdPricePrecision]
  );
  const readoutInfo: ReadoutInfo | null = useMemo(() => {
    if (!displayCandle) return null;
    return computeReadoutInfo(displayCandle, displayedPricePrecision);
  }, [displayCandle, displayedPricePrecision]);

  const activeVideoTitle = videoReplayContext?.title || null;

  return (
    <div ref={workspaceRootRef} aria-busy={archiveBusy} className={`review-workspace${isCfd ? ' review-workspace-cfd' : ''}`}>
      {!isCfd && showSymbolSearch && (
        <PerpetualSymbolSearchDialog
          activeSymbol={activeSymbol}
          savedSymbols={symbols}
          onClose={() => setShowSymbolSearch(false)}
          onSelectSymbol={handleSelectSymbol}
        />
      )}

      {activeVideoTitle && (
        <div className="review-video-banner">
          <Video size={14} color="var(--accent-blue)" />
          <span>正在复盘视频: {activeVideoTitle}</span>
        </div>
      )}
      <div className="review-toolbar">
        <div className="review-toolbar-left">
          {isCfd ? (
            <CfdSymbolPicker
              symbols={pickerSymbols}
              value={activeSymbol}
              onChange={handleSymbolChange}
              loading={catalogLoading}
              warning={catalogWarning}
              onRefresh={() => setCatalogRefresh((value) => value + 1)}
              openSignal={cfdPickerOpenSignal}
            />
          ) : <button
            type="button"
            className="review-symbol-trigger"
            onClick={() => setShowSymbolSearch(true)}
            aria-haspopup="dialog"
            aria-expanded={showSymbolSearch}
            title="搜索永续合约 (Ctrl+K)"
          >
            <Search size={14} />
            <span>{activeSymbol}</span>
            <ChevronDown size={13} />
          </button>}

          <div className="ui-divider-v" />

          <div className="tf-segment" role="group" aria-label="K线周期">
            {REVIEW_TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                className={activeTimeframe === tf ? 'active' : ''}
                disabled={Boolean(daySession && !US_DAY_TIMEFRAMES.includes(tf))}
                title={daySession && !US_DAY_TIMEFRAMES.includes(tf) ? '美股单日复盘支持1m、5m、15m；退出回放后可使用全部周期' : undefined}
                onClick={() => handleTimeframeChange(tf)}
              >
                {TIMEFRAME_DISPLAY_MAP[tf]}
              </button>
            ))}
          </div>

          <div className="ui-divider-v" />

          <RandomReplayControl
            key={`${market}:${activeSymbol}:${activeTimeframe}:${replayDataContextKey}`}
            market={market}
            symbol={activeSymbol}
            timeframe={activeTimeframe}
            disabled={loading}
            prefetchEnabled={!loading && !archiveBusy && !previousDay.loading}
            onBegin={handleBeginRandomReplay}
            onStart={handleStartReplay}
            onStartDay={handleStartDayReplay}
          />
          <FreeReplayPanel
            replayState={replayState}
            visibleCandleTimeMs={tradeSetup ? revealedCandles.at(-1)?.timestampMs : undefined}
            activeSymbol={activeSymbol}
            activeTimeframe={activeTimeframe}
            onStartReplay={handleStartReplay}
            onStartFromCurrentPosition={handleStartReplayFromCurrentPosition}
            onStopReplay={handleStopReplay}
            onNextBar={handleNextBar}
            onPrevBar={handlePrevBar}
            onTogglePlay={handleTogglePlay}
            onSetSpeed={handleSetSpeed}
          />
        </div>

        <div className="review-toolbar-right">
          {archiveControls}
          <details className="review-toolbar-more" onKeyDown={(event) => {
            // Once closed, the summary keeps focus but replay owns the arrows.
            if (!event.currentTarget.open && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) return;
            event.stopPropagation();
            if (event.key === 'Escape') {
              event.preventDefault();
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }
          }}>
            <summary className="ui-btn" title="时间书签、交易时段和图表显示选项">
              更多 <ChevronDown size={13} />
            </summary>
            <div className="review-toolbar-options">
              <ReplayBookmarks market={market} symbol={activeSymbol} timeframe={activeTimeframe}
                timestampMs={loading ? null : replayState.status === 'idle'
                  ? hoveredCandle?.timestampMs ?? lastPositionTimeMsRef.current ?? candles[candles.length - 1]?.timestampMs ?? null
                  : replayState.cursorTimeMs}
                onJump={(bookmark) => handleStartReplay(bookmark.symbol, bookmark.timestampMs, bookmark.timeframe)} />
              <div className="review-toolbar-display-options">
                {isCfd && <button type="button" className={`ui-btn ${showBarCount ? 'ui-btn-active' : ''}`}
                  aria-pressed={showBarCount} disabled={!daySession}
                  onClick={() => setShowBarCount((shown) => !shown)}
                  title="美股单日复盘：纽约09:30起编号，显示2、4、6、8…；切周期后重新计数">
                  Bar count · 偶数
                </button>}
                {!daySession && <>
                <TradingSessionControl value={sessionBands} onChange={setSessionBands} />

                <button
                  type="button"
                  className={`ui-btn ${showWeekendBands ? 'ui-btn-active' : ''}`}
                  onClick={() => setShowWeekendBands((enabled) => !enabled)}
                  title="标注美盘周末（纽约周六 00:00–周一 00:00，自动适配夏令时）"
                  aria-pressed={showWeekendBands}
                >
                  周末时段
                </button>
                </>}

                <button
                  type="button"
                  className={`ui-btn ${isLogScale ? 'ui-btn-active' : ''}`}
                  onClick={() => setIsLogScale(!isLogScale)}
                  aria-pressed={isLogScale}
                >
                  LOG 对数坐标
                </button>
              </div>
            </div>
          </details>
        </div>
      </div>

      <ChartReadoutBar
        symbol={activeSymbol}
        timeframe={activeTimeframe}
        readout={readoutInfo}
        showVolume={!isCfd}
      />

      {tradeSetup && (
        <section className="review-setup-banner" aria-label="交易计划">
          <div className="review-setup-heading">
            <Target size={15} color="var(--accent-blue)" aria-hidden="true" />
            <strong>交易计划 · {tradeSetup.symbol}</strong>
            <span>{isCfd ? 'Gate CFD' : 'Bybit USDT 永续'}</span>
            {tradeSetup.side && <span>{tradeSetup.side === 'long' ? '做多' : '做空'}</span>}
            {tradeSetup.id && <span className="review-setup-id" title={tradeSetup.id}>{tradeSetup.id}</span>}
            <time dateTime={new Date(tradeSetup.entryTimeMs).toISOString()}>
              入场时间 {formatChartTime(tradeSetup.entryTimeMs)}
            </time>
          </div>
          <dl className="review-setup-prices">
            {TRADE_SETUP_LEVELS.map(({ key, label, color }) => {
              const price = tradeSetup.prices[key];
              if (price === undefined && key !== 'entry') return null;
              return (
                <div key={key} className={key === 'entry' ? 'review-setup-entry' : undefined}>
                  <dt><span style={{ backgroundColor: color }} aria-hidden="true" />{key === 'entry' ? '入场价' : label}</dt>
                  <dd>{price ?? '未提供'}</dd>
                </div>
              );
            })}
          </dl>
          <button type="button" className="ui-btn review-setup-locate"
            onClick={handleLocateSetupEntry} disabled={!setupEntryMarker}>
            定位入场
          </button>
        </section>
      )}

      {(tradeSetupWarning || setupEntryWarning) && (
        <div className="review-banner-warning" role="status">
          <AlertCircle size={14} />
          <span>{[tradeSetupWarning, setupEntryWarning].filter(Boolean).join(' ')}</span>
        </div>
      )}

      {offlineWarning && (
        <div className="review-banner-warning">
          <AlertCircle size={14} />
          <span>{offlineWarning}</span>
          <button
            type="button"
            className="review-retry-btn"
            onClick={handleRetryLoad}
            disabled={loading}
          >
            重试
          </button>
        </div>
      )}

      {error && (
        <div className="review-banner-error">
          <AlertCircle size={14} />
          <span>加载失败: {error}</span>
          <button type="button" className="review-retry-btn" onClick={handleRetryLoad}>
            重试
          </button>
        </div>
      )}

      <div ref={chartAreaRef} className="review-chart-area">
        {checkingGap && <div className="review-chart-loading-chip" role="status">正在核验行情缺口…</div>}
        {loading && candles.length === 0 && (
          <div className="review-chart-loading">
            <RefreshCw size={20} className="spin" color="var(--accent-blue)" />
            <span>加载 K 线数据中...</span>
          </div>
        )}
        {daySession && !loading && !error && revealedCandles.length === 0 && (
          <div className="review-chart-loading-chip" role="status">
            纽约 {daySession.date} 09:30 开盘 · 按右方向键或播放，揭示第一根已收盘 K 线
          </div>
        )}
        {daySession && (previousDay.loading || previousDay.warning) && (
          <div className="review-chart-loading-chip" role="status" style={{ top: 58 }}>
            <span>{previousDay.warning || '正在加载前一交易日行情…'}</span>
            {previousDay.warning && <button type="button" className="ui-btn" onClick={previousDay.retry}>重试</button>}
          </div>
        )}
        {!loading && (partialReplay.loading || partialReplay.warning) && (
          <div className="review-chart-loading-chip" role="status">
            {partialReplay.loading && <RefreshCw size={14} className="spin" />}
            <span>{partialReplay.loading ? '正在还原未收盘 K 线...' : partialReplay.warning}</span>
          </div>
        )}

        <ChartCanvas
          key={drawingWorkspace.key}
          toolbarActions={chartToolbarActions}
          candles={visibleCandles}
          pricePrecision={displayedPricePrecision}
          candleCountdownMs={candleCountdownMs}
          symbol={activeSymbol}
          interval={activeTimeframe}
          isLogScale={isLogScale}
          themeMode={themeMode}
          focusTimeMs={chartFocusTimeMs}
          focusAnchorRatio={daySession ? 0.15 : tradeSetup ? 0.6 : undefined}
          focusRevision={focusRevision}
          indicatorScope={market}
          previousDayCandles={daySession ? previousDay.candles : undefined}
          barCountSession={showBarCount ? daySession : undefined}
          fixedPriceRange={dayPriceRange}
          initialVisibleSpan={
            initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN
          }
          systemMarkers={systemMarkers}
          onCrosshairMove={setHoveredCandle}
          onDoubleClickTime={handleDoubleClickTime}
          onViewportAnchorChange={handleViewportAnchorChange}
          onLoadEarlier={daySession ? undefined : handleLoadEarlier}
          isLoadingEarlier={isLoadingEarlier}
          onLoadLater={replayState.status === 'idle' ? handleLoadLater : undefined}
          isLoadingLater={isLoadingLater}
          drawingWorkspace={drawingWorkspace}
          referenceDrawings={setupDrawings}
          entryMarker={setupEntryMarker}
          showVolume={!isCfd}
          sessionBands={chartSessionBands}
          showWeekendBands={!daySession && showWeekendBands}
        />
      </div>
    </div>
  );
}
