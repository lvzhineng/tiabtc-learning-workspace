import { TradingSessionControl } from '@/chart/TradingSessionControl';
import { useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from 'react';
import type { ReviewSession, ReviewSessionState } from '@/api/review-session-api';
import type { ReviewArchiveSnapshot, SimNavigationTarget } from './ReviewSessionWorkspace';
import { tradeSetupDrawings, type TradeSetupLink, type TradeLinkChange } from './trade-setup-link';
import { TradePlanBanner, TradePlanInput } from './TradePlanControls';
import { serializeDrawing } from '@/features/drawings/drawing-engine';
import { REVIEW_TIMEFRAMES, TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import type { CfdDataSource } from '@/api/cfd-api';
import type { Candlestick } from '@/domain/candle';
import type { PerpetualSymbolSearchItem } from '@/api/market-api';
import { ChartCanvas } from '@/chart/ChartCanvas';
import { lowerBoundCandle } from '@/chart/candle-retention';
import { CfdSymbolPicker } from './CfdSymbolPicker';
import { candlePricePrecision, formatPrice } from '@/chart/chart-price';
import { computeReadoutInfo, type ReadoutInfo } from '@/chart/candlestick-readout';
import { FreeReplayPanel } from '@/features/replay/FreeReplayPanel';
import { RandomReplayControl } from '@/features/replay/RandomReplayControl';
import { US_DAY_TIMEFRAMES } from '@/features/replay/us-day-replay';
import { ReplayBookmarks } from '@/features/replay/ReplayBookmarks';
import type { VideoReviewContext } from '@/domain/review-context';
import { useDrawingWorkspace } from './useDrawingWorkspace';
import { useReviewLocationPersistence } from './useReviewLocationPersistence';
import { useReviewSymbolCatalog } from './useReviewSymbolCatalog';
import { useReplayController } from './useReplayController';
import { useChartCapture } from './useChartCapture';
import { ChartReadoutBar } from './ChartReadoutBar';
import { PerpetualSymbolSearchDialog } from './PerpetualSymbolSearchDialog';
import { DEFAULT_REVIEW_VISIBLE_SPAN } from './review-ui-state';
import {
  readLocalUiState,
  storedBoolean,
  storedInteger,
  storedString,
  writeLocalUiState,
} from '@/ui/persistence/local-ui-state';
import { useSimTrading } from '@/features/sim-trading/useSimTrading';
import {
  buildSimChartOverlay,
  normalizeSimQuoteSource,
  simMarkKey,
} from '@/features/sim-trading/sim-math';
import type {
  SimChartInteraction,
  SimOrderDraft,
  SimOrderType,
  SimQuoteSource,
  SimSide,
} from '@/features/sim-trading/sim-types';
import {
  SimTradingPanel,
  type SimPrefillRequest,
  type SimSizingMode,
} from '@/features/sim-trading/SimTradingPanel';
import { SimTradingDrawer, type SimDrawerTab, type SimNavigateTarget } from '@/features/sim-trading/SimTradingDrawer';
import { SimSaveRecordModal } from '@/features/sim-trading/SimSaveRecordModal';
import { toast } from '@/ui/feedback/toast';
import {
  AlertCircle,
  ChevronDown,
  Copy,
  Download,
  PanelRightOpen,
  RefreshCw,
  Search,
  Video,
  Wallet,
} from 'lucide-react';
import '@/styles/review-workspace.css';
import '@/styles/sim-trading.css';

const SIM_UI_STORAGE_KEY = 'tiabtc-sim-trading-ui-v1';

interface ChartWorkspaceProps {
  initialVideoContext?: VideoReviewContext | null;
  themeMode?: 'dark' | 'light';
  market?: 'perpetual' | 'cfd';
  initialSession?: ReviewSession | null;
  tradeSetup?: TradeSetupLink | null;
  tradeSetupWarning?: string | null;
  onClearTradeSetup?: () => void;
  onChangeTradeSetup?: (change: TradeLinkChange) => void;
  archiveControls?: ReactNode;
  onArchiveSnapshotChange?: (snapshot: ReviewArchiveSnapshot) => void;
  onBeginArchive?: (state: ReviewSessionState, copyCurrentDrawings?: boolean) => Promise<void>;
  archiveBusy?: boolean;
  simNavTarget?: SimNavigationTarget | null;
  onConsumeSimNavTarget?: () => void;
  onNavigateSimTarget?: (target: SimNavigationTarget) => void;
}

export function ChartWorkspace({
  initialVideoContext,
  themeMode = 'dark',
  market = 'perpetual',
  initialSession = null,
  tradeSetup,
  tradeSetupWarning,
  onClearTradeSetup,
  onChangeTradeSetup,
  archiveControls,
  onArchiveSnapshotChange,
  onBeginArchive,
  archiveBusy = false,
  simNavTarget = null,
  onConsumeSimNavTarget,
  onNavigateSimTarget,
}: ChartWorkspaceProps) {
  const isCfd = market === 'cfd';
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  const minBackstepTimeMsRef = useRef<number | null>(null);
  const settlementFailedRef = useRef(false);
  const simNavSymbolRef = useRef<string | null>(null);

  const [initialSimPrefs] = useState(() => {
    const stored = readLocalUiState(SIM_UI_STORAGE_KEY);
    return {
      simOpen: storedBoolean(stored.simOpen, false),
      rightPanelOpen: storedBoolean(stored.rightPanelOpen, true),
      drawerOpen: storedBoolean(stored.drawerOpen, true),
      drawerTab: storedString(stored.drawerTab, 'positions', [
        'positions',
        'orders',
        'history',
        'stats',
        'records',
      ]) as SimDrawerTab,
      drawerHeight: storedInteger(stored.drawerHeight, 236, 170, 520),
      leverage: storedInteger(stored.leverage, 10, 1, 100),
      hasStoredLeverage: stored.leverage !== undefined,
      orderType: storedString(stored.orderType, 'MARKET', ['MARKET', 'LIMIT', 'STOP']) as SimOrderType,
      sizingMode: storedString(stored.sizingMode, 'margin', ['margin', 'risk']) as SimSizingMode,
      quickMargin:
        typeof stored.quickMargin === 'number' &&
        Number.isFinite(stored.quickMargin) &&
        stored.quickMargin > 0
          ? stored.quickMargin
          : 500,
    };
  });
  const userEditedLeverageRef = useRef(initialSimPrefs.hasStoredLeverage);
  const [simOpen, setSimOpen] = useState(initialSimPrefs.simOpen);
  const [rightPanelOpen, setRightPanelOpen] = useState(initialSimPrefs.rightPanelOpen);
  const [drawerOpen, setDrawerOpen] = useState(initialSimPrefs.drawerOpen);
  const [drawerTab, setDrawerTab] = useState<SimDrawerTab>(initialSimPrefs.drawerTab);
  const [drawerHeight, setDrawerHeight] = useState(initialSimPrefs.drawerHeight);
  const [simLeverage, setSimLeverage] = useState(initialSimPrefs.leverage);
  const [simOrderType, setSimOrderType] = useState<SimOrderType>(initialSimPrefs.orderType);
  const [simSizingMode, setSimSizingMode] = useState<SimSizingMode>(initialSimPrefs.sizingMode);
  const [simQuickMargin, setSimQuickMargin] = useState<number>(initialSimPrefs.quickMargin);
  const prefillRevRef = useRef(0);
  const [prefillRequest, setPrefillRequest] = useState<SimPrefillRequest | null>(null);
  const [showSaveRecordModal, setShowSaveRecordModal] = useState(false);
  const [overlayInspectedRecord, setOverlayInspectedRecord] = useState(true);
  const [simDraft, setSimDraft] = useState<SimOrderDraft | null>(null);

  const handleSimLeverageChange = useCallback((next: number) => {
    userEditedLeverageRef.current = true;
    setSimLeverage(Math.max(1, Math.min(100, Math.round(next))));
  }, []);

  const handleDefaultLeverageSync = useCallback(
    (defaultLeverage: number, reason: 'load' | 'reset' | 'settings') => {
      const clamped = Math.max(1, Math.min(100, Math.round(defaultLeverage)));
      if (reason === 'load' && userEditedLeverageRef.current) return;
      if (reason === 'reset') {
        userEditedLeverageRef.current = false;
      }
      setSimLeverage(clamped);
    },
    []
  );

  useEffect(() => {
    writeLocalUiState(SIM_UI_STORAGE_KEY, {
      simOpen,
      rightPanelOpen,
      drawerOpen,
      drawerTab,
      drawerHeight,
      leverage: simLeverage,
      orderType: simOrderType,
      sizingMode: simSizingMode,
      ...(simQuickMargin > 0 ? { quickMargin: simQuickMargin } : {}),
    });
  }, [
    simOpen,
    rightPanelOpen,
    drawerOpen,
    drawerTab,
    drawerHeight,
    simLeverage,
    simOrderType,
    simSizingMode,
    simQuickMargin,
  ]);

  useEffect(() => {
    workspaceRootRef.current?.toggleAttribute('inert', archiveBusy);
  }, [archiveBusy]);

  const location = useReviewLocationPersistence({
    market, initialSession, initialVideoContext, tradeSetup,
  });
  const {
    initialLocation, restoredFreeReplay, restoredFocusTimeMs,
    preferredCfdSource, setPreferredCfdSource,
    activeSymbol, setActiveSymbol, activeTimeframe, setActiveTimeframe,
    isLogScale, setIsLogScale, sessionBands, setSessionBands,
    showWeekendBands, setShowWeekendBands, showBarCount, setShowBarCount,
    lastPositionTimeMsRef, lastVisibleSpanRef, replayMemoryRef,
    archiveViewport, scheduleStoredReviewLocation, handleViewportAnchorChange,
  } = location;

  const catalog = useReviewSymbolCatalog({ market, activeSymbol, tradeSetup });
  const {
    symbols, cfdSymbols, catalogLoading, catalogWarning, catalogTrusted,
    waitingForSetupCatalog, linkedPerpetualSymbol, cfdPricePrecision,
    pickerSymbols, refreshCatalog, ensureSymbolAdded,
    exnessConfigured,
  } = catalog;
  const missingBatchSymbol = waitingForSetupCatalog && !catalogLoading && Boolean(tradeSetup?.batch);
  const activeCfdMeta = isCfd ? cfdSymbols.find((item) => item.symbol === activeSymbol) : undefined;
  const canUseExness = Boolean(isCfd && exnessConfigured && activeCfdMeta?.exnessSupported);
  const isFxOrMetal = activeCfdMeta?.categoryId === 4 || activeCfdMeta?.categoryId === 1;
  const requestedSource = tradeSetup?.source ?? preferredCfdSource;
  const effectiveCfdSource: CfdDataSource =
    canUseExness && (requestedSource === 'exness' || (requestedSource === 'auto' && isFxOrMetal))
      ? 'exness'
      : 'gate';
  const sourceWarning = !catalogLoading && tradeSetup?.source === 'exness' && !canUseExness
    ? '当前无法使用该品种的 Exness 原生行情，图中为 Gate CFD 参考报价，可能存在点差。' : null;
  const sourceLabel = isCfd ? (effectiveCfdSource === 'exness' ? 'Exness Bid' : 'Gate CFD') : 'Bybit USDT 永续';
  const selectSource = useCallback((source: CfdDataSource) => {
    if (source === effectiveCfdSource) return;
    if (tradeSetup) onChangeTradeSetup?.({ source });
    else setPreferredCfdSource(source);
  }, [effectiveCfdSource, tradeSetup, onChangeTradeSetup, setPreferredCfdSource]);
  const waitingForExnessCatalog = Boolean(isCfd && catalogLoading && !exnessConfigured);
  const activeQuoteSource: SimQuoteSource = isCfd ? effectiveCfdSource : 'bybit';

  const simEnabled = !tradeSetup && !waitingForExnessCatalog;
  const simActive = simEnabled && simOpen;
  const isSimPanelVisible = simActive && rightPanelOpen;
  useEffect(() => {
    if (!isSimPanelVisible) return;
    document.body.setAttribute('data-sim-panel-open', 'true');
    return () => {
      document.body.removeAttribute('data-sim-panel-open');
    };
  }, [isSimPanelVisible]);

  const replay = useReplayController({
    market, activeSymbol, setActiveSymbol, activeTimeframe, setActiveTimeframe,
    initialSession, initialVideoContext, tradeSetup, onClearTradeSetup,
    onBeginArchive, archiveBusy, effectiveCfdSource, restoredFreeReplay,
    waitingForSetupCatalog: waitingForSetupCatalog || waitingForExnessCatalog,
    restoredFocusTimeMs, archiveViewport, isLogScale, sessionBands,
    showWeekendBands, lastPositionTimeMsRef, lastVisibleSpanRef,
    replayMemoryRef, scheduleStoredReviewLocation, minBackstepTimeMsRef, settlementFailedRef,
  });
  const {
    replayState, setReplayState, daySession, setupEntryPending,
    setupEntryMarker, setupEntryWarning, handleLocateSetupEntry,
    fullTrade, visibleExits, exitMarkers, setupRange, exitWarning,
    chartFocusTimeMs, setChartFocusTimeMs, focusRevision, setFocusRevision,
    setTimeframeSwitchAnchorTimeMs, archiveState, replayDataContextKey,
    videoReplayContext, systemMarkers, candles, loading, isLoadingEarlier,
    isLoadingLater, offlineWarning, error, checkingGap, handleLoadEarlier,
    handleLoadLater, handleRetryLoad, previousDay, partialReplay,
    revealedCandles, visibleCandles, dayPriceRange, candleCountdownMs,
    handleStartReplay, handleBeginRandomReplay, handleStartDayReplay,
    handleStartReplayFromCurrentPosition: startFromPosition, handleStopReplay,
    handleDoubleClickTime, handleNextBar, handlePrevBar, handleTogglePlay,
  } = replay;

  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  // Read the latest hovered bar from event handlers without making the copy /
  // export callbacks (and the memoized chart toolbar) change on every move.
  const hoveredCandleRef = useRef<Candlestick | null>(null);
  hoveredCandleRef.current = hoveredCandle;
  const chartAreaRef = useRef<HTMLDivElement | null>(null);
  const [showSymbolSearch, setShowSymbolSearch] = useState(false);
  const [cfdPickerOpenSignal, setCfdPickerOpenSignal] = useState(0);

  const { copyingChart, exportingChart, copyChart, exportChart } = useChartCapture({
    chartAreaRef, hoveredCandleRef, lastPositionTimeMsRef, visibleCandles,
    activeSymbol, activeTimeframe, themeMode, isCfd, effectiveCfdSource,
  });

  const drawingWorkspace = useDrawingWorkspace(
    activeSymbol,
    activeTimeframe,
    initialSession ? 'session' : isCfd ? 'cfd' : 'server',
    initialSession ? { reviewSessionId: initialSession.id } : undefined,
    archiveBusy,
    !waitingForSetupCatalog &&
      (isCfd || linkedPerpetualSymbol !== activeSymbol || !setupEntryPending)
  );
  const {
    drawings, ready: drawingReady, selectedDrawingId, flushDrawingSaves, savingDrawings,
  } = drawingWorkspace;

  const handleStartReplayFromCurrentPosition = useCallback(() => {
    if (!fullTrade) return startFromPosition();
    if (!savingDrawings && !archiveBusy && !loading && candles.length) {
      onChangeTradeSetup?.({ mode: 'replay' });
    }
  }, [fullTrade, startFromPosition, savingDrawings, archiveBusy, loading, candles.length, onChangeTradeSetup]);

  const setupDrawings = useMemo(
    () => (tradeSetup ? tradeSetupDrawings(tradeSetup) : []),
    [tradeSetup]
  );

  useEffect(() => {
    onArchiveSnapshotChange?.({
      state: archiveState,
      drawings: [...drawings, ...setupDrawings].map(serializeDrawing),
      ready: drawingReady && !loading && !setupEntryPending,
      flushDrawings: flushDrawingSaves,
      savingDrawings,
    });
  }, [
    archiveState, drawings, setupDrawings, drawingReady, loading,
    setupEntryPending, flushDrawingSaves, savingDrawings, onArchiveSnapshotChange,
  ]);

  const handleTimeframeChange = useCallback(
    (nextTimeframe: ReviewTimeframe) => {
      if (daySession && !US_DAY_TIMEFRAMES.includes(nextTimeframe)) return;
      if (nextTimeframe === activeTimeframe) return;
      if (tradeSetup) {
        onChangeTradeSetup?.({ interval: nextTimeframe });
        setReplayState((state) => state.status === 'playing' ? { ...state, status: 'paused' } : state);
      }
      const selectedDrawing = drawings.find((drawing) => drawing.id === selectedDrawingId);
      // Anchored text and notes store a screen fraction instead of a date.
      const lastAnchor = selectedDrawing?.points.at(-1)?.timestampMs;
      const drawingAnchorTimeMs = lastAnchor != null && lastAnchor > 1 ? lastAnchor : null;
      const replayAnchorTimeMs = replayState.status === 'idle' ? null : replayState.cursorTimeMs;
      // Keep an explicit review anchor (drawing / replay / double-click focus).
      // Do not use hoveredCandle: crosshair hover would pin mid-history bars to
      // the right edge and shove the live tip off-screen after a timeframe switch.
      const anchorTimeMs =
        (fullTrade ? fullTrade.entryTimeMs : drawingAnchorTimeMs) ??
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
      activeTimeframe, daySession, chartFocusTimeMs, drawings, lastPositionTimeMsRef,
      tradeSetup, fullTrade, onChangeTradeSetup, setReplayState, replayState, scheduleStoredReviewLocation, selectedDrawingId,
      setActiveTimeframe, setChartFocusTimeMs, setTimeframeSwitchAnchorTimeMs,
    ]
  );

  const handleSymbolChange = useCallback(
    (nextSymbol: string, options?: { resetToLatest?: boolean }) => {
      if (nextSymbol === activeSymbol) return;
      onClearTradeSetup?.();
      if (initialSession && onBeginArchive) {
        void onBeginArchive({
          ...archiveState,
          symbol: nextSymbol,
          videoContext: null,
          timestampMs:
            options?.resetToLatest && replayState.status === 'idle'
              ? Date.now()
              : archiveState.timestampMs,
          replay: archiveState.replay
            ? { ...archiveState.replay, startTimeMs: archiveState.replay.cursorTimeMs }
            : null,
          ...(daySession ? { replay: null } : {}),
        });
        return;
      }
      if (isCfd) {
        if (daySession) replayMemoryRef.current = null;
        setReplayState((current) =>
          current.status === 'idle' || current.daySession
            ? { status: 'idle' }
            : {
                ...current,
                status: 'paused',
                context: { mode: 'free', symbol: nextSymbol, anchorTimeMs: current.startTimeMs },
              }
        );
      }
      const resetToLatest = options?.resetToLatest === true && replayState.status === 'idle';
      if (resetToLatest) {
        const latestTimeMs = Date.now();
        setTimeframeSwitchAnchorTimeMs(null);
        setChartFocusTimeMs(null);
        lastPositionTimeMsRef.current = latestTimeMs;
        scheduleStoredReviewLocation(activeTimeframe, latestTimeMs);
        setActiveSymbol(nextSymbol);
        return;
      }
      const replayAnchorTimeMs = replayState.status === 'idle' ? null : replayState.cursorTimeMs;
      const anchorTimeMs =
        replayAnchorTimeMs ?? lastPositionTimeMsRef.current ?? chartFocusTimeMs ?? null;
      setTimeframeSwitchAnchorTimeMs(anchorTimeMs);
      setChartFocusTimeMs(anchorTimeMs);
      lastPositionTimeMsRef.current = anchorTimeMs;
      if (anchorTimeMs !== null) scheduleStoredReviewLocation(activeTimeframe, anchorTimeMs);
      setActiveSymbol(nextSymbol);
    },
    [
      activeSymbol, activeTimeframe, chartFocusTimeMs, lastPositionTimeMsRef,
      replayMemoryRef, replayState, scheduleStoredReviewLocation, setActiveSymbol,
      setChartFocusTimeMs, setReplayState, setTimeframeSwitchAnchorTimeMs,
      isCfd, initialSession, onBeginArchive, onClearTradeSetup, archiveState, daySession,
    ]
  );

  // Drop an orphaned persisted symbol once a fresh directory confirms it is absent.
  useEffect(() => {
    if (catalogLoading || !catalogTrusted || initialSession || symbols.includes(activeSymbol) || missingBatchSymbol) return;
    if (!isCfd) {
      if (activeSymbol !== linkedPerpetualSymbol && activeSymbol !== simNavSymbolRef.current) {
        setActiveSymbol(symbols[0]);
      }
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
    toast.warning(
      tradeSetup
        ? `Gate CFD 品种目录中没有 ${activeSymbol}，已切换到 ${fallback.name}。`
        : `上次选择的品种已失效，已切换到 ${fallback.name}。`
    );
  }, [
    activeSymbol, activeTimeframe, catalogLoading, catalogTrusted, symbols, tradeSetup,
    missingBatchSymbol,
    cfdSymbols, initialSession, isCfd, lastPositionTimeMsRef, linkedPerpetualSymbol,
    onClearTradeSetup, replayMemoryRef, scheduleStoredReviewLocation, setActiveSymbol,
    setChartFocusTimeMs, setReplayState, setTimeframeSwitchAnchorTimeMs,
  ]);

  useEffect(() => {
    setHoveredCandle(null);
  }, [activeSymbol, activeTimeframe, replayDataContextKey]);

  const handleSelectSymbol = useCallback(
    async (item: PerpetualSymbolSearchItem) => {
      const { selectedSymbol, alreadyAdded } = await ensureSymbolAdded(item);
      handleSymbolChange(selectedSymbol, { resetToLatest: !alreadyAdded });
    },
    [ensureSymbolAdded, handleSymbolChange]
  );

  useEffect(() => {
    const handleWorkspaceShortcuts = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (isCfd) setCfdPickerOpenSignal((value) => value + 1);
        else setShowSymbolSearch(true);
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

  const hoveredBar = hoveredCandle
    ? visibleCandles[lowerBoundCandle(visibleCandles, hoveredCandle.timestampMs)]
    : null;
  // Live-mode extensions can append bars days beyond the selected trade.
  const entryBar = fullTrade && setupEntryMarker && !setupEntryMarker.inGap
    ? visibleCandles[lowerBoundCandle(visibleCandles, setupEntryMarker.timestampMs)] : null;
  const displayCandle =
    hoveredBar && hoveredBar.timestampMs === hoveredCandle?.timestampMs
      ? hoveredBar
      : entryBar ?? visibleCandles.at(-1);
  const hasVisibleCandles = visibleCandles.length > 0;
  const bookmarkTimestampMs = loading
    ? null
    : replayState.status === 'idle'
      ? hoveredCandle?.timestampMs ??
        lastPositionTimeMsRef.current ??
        candles[candles.length - 1]?.timestampMs ??
        null
      : replayState.cursorTimeMs;
  const chartSessionBands = useMemo(
    () => (daySession ? [] : sessionBands),
    [daySession, sessionBands]
  );
  const displayedPricePrecision = useMemo(() => {
    if (effectiveCfdSource === 'exness' && visibleCandles.length > 0) {
      return Math.max(cfdPricePrecision ?? 0, candlePricePrecision(visibleCandles));
    }
    return cfdPricePrecision ?? candlePricePrecision(visibleCandles);
  }, [visibleCandles, cfdPricePrecision, effectiveCfdSource]);

  // useCandleWorkspaceData marks a source/context change as loading even
  // before the request effect runs. Never price or settle during that handoff.
  const simRevealedCandles = useMemo(
    () => (loading ? [] : revealedCandles),
    [loading, revealedCandles]
  );

  const sim = useSimTrading({
    market,
    quoteSource: activeQuoteSource,
    symbol: activeSymbol,
    timeframe: activeTimeframe,
    visibleCandles: simRevealedCandles,
    replayActive: replayState.status !== 'idle',
    replayStartMs: replayState.status === 'idle' ? null : replayState.startTimeMs,
    replayCursorMs: replayState.status === 'idle' ? null : replayState.cursorTimeMs,
    enabled: simEnabled,
    panelOpen: simActive,
    pricePrecision: displayedPricePrecision,
    onDefaultLeverageSync: handleDefaultLeverageSync,
  });

  minBackstepTimeMsRef.current = simEnabled && sim.busy && replayState.status !== 'idle'
    ? replayState.cursorTimeMs : sim.minAllowedBackstepTimeMs;
  settlementFailedRef.current = simEnabled && sim.settlementFailed;

  useEffect(() => {
    if (settlementFailedRef.current || showSaveRecordModal) {
      setReplayState((prev) => prev.status === 'playing' ? { ...prev, status: 'paused' } : prev);
    }
  }, [simEnabled, sim.settlementFailed, showSaveRecordModal, setReplayState, replayState.status]);

  const effectiveSimOverlay = useMemo(() => {
    if (!simActive || !sim.state) {
      return { levels: [], markers: [], pricePoints: [] };
    }
    if (sim.inspectedRecord && !overlayInspectedRecord) {
      const symbolCandles = simRevealedCandles.filter((bar) => bar.symbol === activeSymbol);
      return buildSimChartOverlay({
        market,
        quoteSource: activeQuoteSource,
        symbol: activeSymbol,
        candles: symbolCandles,
        timeframe: activeTimeframe,
        openPositions: sim.state.openPositions,
        closedPositions: sim.state.closedPositions,
        pendingOrders: sim.state.pendingOrders,
        currentCursorMs: replayState.status === 'idle' ? null : replayState.cursorTimeMs,
        inspectTrades: null,
        pricePrecision: displayedPricePrecision,
      });
    }
    return sim.overlay;
  }, [
    simActive,
    sim.state,
    sim.inspectedRecord,
    sim.overlay,
    overlayInspectedRecord,
    market,
    activeQuoteSource,
    activeSymbol,
    simRevealedCandles,
    activeTimeframe,
    replayState,
    displayedPricePrecision,
  ]);

  const handleInteractiveUpdateTpSl = useCallback(
    async (
      positionId: string,
      patch: { tpPrice?: number | null; slPrice?: number | null }
    ) => {
      await sim.modifyPosition(positionId, patch);
    },
    [sim.modifyPosition]
  );

  const handleInteractiveClosePosition = useCallback(
    async (positionId: string) => {
      await sim.closePosition(positionId, { ratio: 1 });
    },
    [sim.closePosition]
  );

  const handleInteractiveUpdateOrder = useCallback(
    async (
      orderId: string,
      patch: { limitPrice?: number; tpPrice?: number | null; slPrice?: number | null }
    ) => {
      await sim.modifyOrder(orderId, patch);
    },
    [sim.modifyOrder]
  );

  const handleInteractiveCancelOrder = useCallback(
    async (orderId: string) => {
      await sim.cancelOrder(orderId);
    },
    [sim.cancelOrder]
  );

  useEffect(() => {
    setPrefillRequest(null);
  }, [market, activeQuoteSource, activeSymbol]);

  useEffect(() => {
    if (replayState.status === 'idle') {
      setPrefillRequest(null);
    }
  }, [replayState.status]);

  const handleConsumePrefill = useCallback(() => {
    setPrefillRequest(null);
  }, []);

  const handleQuickPlaceOrder = useCallback(
    async (input: {
      side: SimSide;
      orderType: SimOrderType;
      price: number;
    }) => {
      if (replayState.status === 'idle' || sim.currentMarkPrice == null) {
        toast.info('请先进入自由回放后再快捷下单');
        return;
      }
      if (!Number.isFinite(simQuickMargin) || simQuickMargin <= 0) {
        toast.error('请先在右侧面板设置有效的下单保证金');
        setRightPanelOpen(true);
        return;
      }
      const targetPrice =
        input.orderType === 'MARKET' ? sim.currentMarkPrice : input.price;
      await sim.placeOrder({
        side: input.side,
        orderType: input.orderType,
        leverage: simLeverage,
        margin: simQuickMargin,
        ...(input.orderType === 'MARKET'
          ? { price: targetPrice }
          : { limitPrice: targetPrice }),
        ...(input.orderType === 'STOP'
          ? { markPrice: sim.currentMarkPrice }
          : {}),
      });
      const priceStr = formatPrice(targetPrice, displayedPricePrecision);
      const actionLabel =
        input.orderType === 'MARKET'
          ? input.side === 'LONG'
            ? '已市价做多'
            : '已市价做空'
          : input.orderType === 'STOP'
            ? input.side === 'LONG'
              ? '已挂买入突破'
              : '已挂卖出突破'
            : input.side === 'LONG'
              ? '已挂买入限价'
              : '已挂卖出限价';
      toast.success(`${actionLabel} ${activeSymbol} @ ${priceStr}`);
    },
    [
      replayState.status,
      sim.currentMarkPrice,
      sim.placeOrder,
      simQuickMargin,
      simLeverage,
      displayedPricePrecision,
      activeSymbol,
    ]
  );

  const handlePrefillOrder = useCallback(
    (input: {
      side: SimSide;
      orderType: 'LIMIT' | 'STOP';
      price: number;
    }) => {
      setSimOrderType(input.orderType);
      setRightPanelOpen(true);
      prefillRevRef.current += 1;
      setPrefillRequest({
        side: input.side,
        orderType: input.orderType,
        price: input.price,
        rev: prefillRevRef.current,
      });
    },
    []
  );

  const simChartInteraction = useMemo<SimChartInteraction | null>(() => {
    if (
      !simActive ||
      !sim.state ||
      (sim.inspectedRecord != null && overlayInspectedRecord)
    ) {
      return null;
    }
    const maxVisibleTimeMs =
      replayState.status !== 'idle' ? replayState.cursorTimeMs : Infinity;
    const matchesScope = (item: {
      market: 'perpetual' | 'cfd';
      quoteSource?: SimQuoteSource;
      symbol: string;
    }) =>
      item.market === market &&
      item.symbol === activeSymbol &&
      normalizeSimQuoteSource(item.market, item.quoteSource) === activeQuoteSource;

    const positions = sim.state.openPositions
      .filter((pos) => matchesScope(pos) && pos.openedAtMs <= maxVisibleTimeMs)
      .map((pos) => ({
        id: pos.id,
        side: pos.side,
        leverage: pos.leverage,
        entryPrice: pos.entryPrice,
        quantity: pos.quantity,
        margin: pos.margin,
        tpPrice: pos.tpPrice,
        slPrice: pos.slPrice,
        liqPrice: pos.liqPrice,
        openFee: pos.openFee,
        riskAmount: pos.riskAmount,
        openedAtMs: pos.openedAtMs,
        realizedPnl: pos.realizedPnl,
      }));

    const orders = sim.state.pendingOrders
      .filter((ord) => matchesScope(ord) && ord.createdAtMs <= maxVisibleTimeMs)
      .map((ord) => ({
        id: ord.id,
        side: ord.side,
        orderType: (ord.orderType === 'STOP' ? 'STOP' : 'LIMIT') as 'LIMIT' | 'STOP',
        leverage: ord.leverage,
        limitPrice: ord.limitPrice,
        quantity: ord.quantity,
        margin: ord.margin,
        tpPrice: ord.tpPrice,
        slPrice: ord.slPrice,
        createdAtMs: ord.createdAtMs,
      }));

    const scopeMarkKey = simMarkKey(market, activeSymbol, activeQuoteSource);
    const effectiveMarkPrice =
      sim.currentMarkPrice ?? sim.markPricesByKey[scopeMarkKey] ?? null;

    return {
      positions,
      orders,
      draft: replayState.status !== 'idle' && rightPanelOpen ? simDraft : null,
      markPrice: effectiveMarkPrice,
      feeTaker: sim.state.account.feeTaker,
      pricePrecision: displayedPricePrecision,
      busy: sim.busy,
      quickOrder: {
        replayActive: replayState.status !== 'idle',
        leverage: simLeverage,
        margin: simQuickMargin,
        availableBalance:
          sim.metrics?.availableBalance ?? sim.state.account.balance,
        sizingMode: simSizingMode,
        feeMaker: sim.state.account.feeMaker,
        onStartReplay: handleStartReplayFromCurrentPosition,
        onQuickPlaceOrder: handleQuickPlaceOrder,
        onPrefillOrder: handlePrefillOrder,
      },
      onUpdatePositionTpSl: handleInteractiveUpdateTpSl,
      onClosePosition: handleInteractiveClosePosition,
      onUpdateOrder: handleInteractiveUpdateOrder,
      onCancelOrder: handleInteractiveCancelOrder,
    };
  }, [
    simActive,
    sim.state,
    sim.metrics,
    sim.inspectedRecord,
    sim.currentMarkPrice,
    sim.markPricesByKey,
    sim.busy,
    overlayInspectedRecord,
    replayState,
    market,
    activeSymbol,
    activeQuoteSource,
    rightPanelOpen,
    simDraft,
    simLeverage,
    simQuickMargin,
    simSizingMode,
    displayedPricePrecision,
    handleStartReplayFromCurrentPosition,
    handleQuickPlaceOrder,
    handlePrefillOrder,
    handleInteractiveUpdateTpSl,
    handleInteractiveClosePosition,
    handleInteractiveUpdateOrder,
    handleInteractiveCancelOrder,
  ]);

  const handleInspectSimRecord = useCallback(
    async (recordId: string) => {
      setOverlayInspectedRecord(true);
      await sim.inspectRecord(recordId);
    },
    [sim.inspectRecord]
  );

  const applySimNavigationTarget = useCallback(
    (target: SimNavigateTarget) => {
      if (target.market !== market) {
        onNavigateSimTarget?.(target);
        return;
      }
      if (isCfd && (target.quoteSource === 'exness' || target.quoteSource === 'gate')) {
        setPreferredCfdSource(target.quoteSource);
      }
      const nextEffectiveCfdSource: CfdDataSource =
        target.quoteSource === 'exness' && canUseExness ? 'exness' : 'gate';
      const sourceChanged = Boolean(
        isCfd &&
          (target.quoteSource === 'exness' || target.quoteSource === 'gate') &&
          nextEffectiveCfdSource !== activeQuoteSource
      );
      setSimOpen(true);
      setDrawerOpen(true);
      if (target.inspectRecordId) {
        setDrawerTab('records');
        void handleInspectSimRecord(target.inspectRecordId);
      }
      simNavSymbolRef.current = target.symbol;
      const targetTime =
        target.timeMs != null && Number.isFinite(target.timeMs) ? target.timeMs : null;
      const needExitReplay =
        replayState.status !== 'idle' &&
        targetTime != null &&
        targetTime > replayState.cursorTimeMs;

      if (needExitReplay) {
        replayMemoryRef.current = null;
        setReplayState({ status: 'idle' });
      }

      if (target.symbol !== activeSymbol || sourceChanged) {
        if (targetTime != null) {
          setTimeframeSwitchAnchorTimeMs(targetTime);
          setChartFocusTimeMs(targetTime);
          lastPositionTimeMsRef.current = targetTime;
        }
        if (target.symbol !== activeSymbol) {
          setActiveSymbol(target.symbol);
        }
        setFocusRevision((rev) => rev + 1);
        return;
      }

      if (targetTime != null) {
        const outOfLoadedRange =
          candles.length === 0 ||
          targetTime < candles[0].timestampMs ||
          targetTime > candles[candles.length - 1].timestampMs;
        if (outOfLoadedRange && (replayState.status === 'idle' || needExitReplay)) {
          setTimeframeSwitchAnchorTimeMs(targetTime);
          setChartFocusTimeMs(targetTime);
          lastPositionTimeMsRef.current = targetTime;
          setFocusRevision((rev) => rev + 1);
          if (!needExitReplay) {
            handleRetryLoad();
          }
          return;
        }
        setChartFocusTimeMs(targetTime);
        setFocusRevision((rev) => rev + 1);
      }
    },
    [
      market,
      isCfd,
      canUseExness,
      activeQuoteSource,
      setPreferredCfdSource,
      onNavigateSimTarget,
      replayState,
      activeSymbol,
      candles,
      replayMemoryRef,
      setReplayState,
      setTimeframeSwitchAnchorTimeMs,
      setChartFocusTimeMs,
      lastPositionTimeMsRef,
      setActiveSymbol,
      setFocusRevision,
      handleRetryLoad,
      handleInspectSimRecord,
    ]
  );

  useEffect(() => {
    if (!simNavTarget || simNavTarget.market !== market) return;
    if (isCfd) {
      setPreferredCfdSource(
        simNavTarget.quoteSource === 'exness' ? 'exness' : 'gate'
      );
    }
    applySimNavigationTarget(simNavTarget);
    onConsumeSimNavTarget?.();
  }, [simNavTarget, market, isCfd, setPreferredCfdSource, applySimNavigationTarget, onConsumeSimNavTarget]);

  const handleToggleSimToolbar = useCallback(() => {
    if (!simOpen) {
      setSimOpen(true);
      setRightPanelOpen(true);
    } else if (!rightPanelOpen) {
      setRightPanelOpen(true);
    } else {
      setPrefillRequest(null);
      setSimOpen(false);
      if (sim.hasActiveExposure) {
        toast.info('模拟面板已折叠，已有持仓/挂单仍会随回放自动撮合');
      }
    }
  }, [simOpen, rightPanelOpen, sim.hasActiveExposure]);

  const readoutInfo: ReadoutInfo | null = useMemo(
    () => (displayCandle ? computeReadoutInfo(displayCandle, displayedPricePrecision) : null),
    [displayCandle, displayedPricePrecision]
  );

  const chartToolbarStart = useMemo(() => (
    <>
      {isCfd ? (
        <>
          <CfdSymbolPicker
            symbols={pickerSymbols}
            value={activeSymbol}
            onChange={handleSymbolChange}
            loading={catalogLoading}
            warning={catalogWarning}
            onRefresh={refreshCatalog}
            openSignal={cfdPickerOpenSignal}
          />
          {canUseExness ? (
            <div className="tf-segment review-cfd-source-switch" role="group" aria-label="全球市场行情源">
              <button
                type="button"
                className={effectiveCfdSource === 'exness' ? 'active' : ''}
                onClick={() => selectSource('exness')}
                title="使用已连接 Exness 账户的原生 Bid K 线（与实盘点差/影线一致）"
              >
                Exness<span className="review-cfd-source-extra"> Bid</span>
              </button>
              <button
                type="button"
                className={effectiveCfdSource === 'gate' ? 'active' : ''}
                onClick={() => selectSource('gate')}
                title="切换到 Gate CFD 公共行情"
              >
                Gate<span className="review-cfd-source-extra"> CFD</span>
              </button>
            </div>
          ) : (
            <span
              className="review-source-badge"
              title={exnessConfigured ? 'Exness 暂未提供该品种，使用 Gate CFD 公共行情' : '当前使用 Gate CFD 公共行情'}
            >
              Gate CFD
            </span>
          )}
        </>
      ) : (
        <button
          type="button"
          className="review-symbol-trigger"
          onClick={() => setShowSymbolSearch(true)}
          aria-haspopup="dialog"
          aria-expanded={showSymbolSearch}
          title="搜索永续合约 (Ctrl+K)"
        >
          <Search size={13} />
          <span>{activeSymbol}</span>
          <ChevronDown size={12} />
        </button>
      )}

      <div className="tcw-toolbar-sep" />

      <div className="tf-segment review-tv-tf" role="group" aria-label="K线周期">
        {REVIEW_TIMEFRAMES.map((tf) => (
          <button
            key={tf}
            type="button"
            className={activeTimeframe === tf ? 'active' : ''}
            disabled={Boolean(daySession && !US_DAY_TIMEFRAMES.includes(tf))}
            title={
              daySession && !US_DAY_TIMEFRAMES.includes(tf)
                ? '美股单日复盘支持1m、5m、15m；退出回放后可使用全部周期'
                : undefined
            }
            onClick={() => handleTimeframeChange(tf)}
          >
            {TIMEFRAME_DISPLAY_MAP[tf]}
          </button>
        ))}
      </div>
    </>
  ), [
    activeSymbol, activeTimeframe, catalogLoading, catalogWarning, cfdPickerOpenSignal,
    daySession, handleSymbolChange, handleTimeframeChange, isCfd, pickerSymbols,
    refreshCatalog, showSymbolSearch,
    canUseExness, exnessConfigured, selectSource, effectiveCfdSource,
  ]);

  const chartToolbarLeft = useMemo(() => (
    <>
      <div className="tcw-toolbar-sep" />
      <RandomReplayControl
        key={`${market}:${activeSymbol}:${activeTimeframe}:${replayDataContextKey}`}
        market={market}
        symbol={activeSymbol}
        timeframe={activeTimeframe}
        disabled={loading}
        onBegin={handleBeginRandomReplay}
        onStart={handleStartReplay}
        onStartDay={handleStartDayReplay}
      />
      <FreeReplayPanel
        compact={isSimPanelVisible}
        replayState={replayState}
        visibleCandleTimeMs={tradeSetup ? revealedCandles.at(-1)?.timestampMs : undefined}
        activeTimeframe={activeTimeframe}
        onStartFromCurrentPosition={handleStartReplayFromCurrentPosition}
        onStopReplay={handleStopReplay}
        onNextBar={handleNextBar}
        onPrevBar={handlePrevBar}
        onTogglePlay={handleTogglePlay}
      />
    </>
  ), [
    activeSymbol, activeTimeframe, handleBeginRandomReplay, handleNextBar, handlePrevBar,
    handleStartDayReplay, handleStartReplay, handleStartReplayFromCurrentPosition,
    handleStopReplay, handleTogglePlay, loading, market, replayDataContextKey,
    replayState, revealedCandles, tradeSetup, isSimPanelVisible,
  ]);

  // Keep the element identity stable across hover / layout renders so the
  // memoized ChartCanvas can skip work while only the crosshair readout changes.
  const simEquityRounded = sim.metrics ? Math.round(sim.metrics.equity) : null;
  const simPnlSign = sim.metrics
    ? sim.metrics.totalPnl > 0
      ? 1
      : sim.metrics.totalPnl < 0
        ? -1
        : 0
    : 0;

  const chartToolbarActions = useMemo(() => (
    <>
      {simEnabled && (
        <button
          type="button"
          className={`sim-toolbar-toggle${simActive ? ' is-active' : ''}`}
          onClick={handleToggleSimToolbar}
          aria-pressed={simActive}
          title={
            simActive
              ? rightPanelOpen
                ? '收起模拟交易工作台'
                : '展开模拟交易下单面板'
              : '开启 10,000 USDT 模拟交易（永续与全球市场共用账户，按行情源隔离撮合）'
          }
        >
          <Wallet size={13} />
          <span className={simActive && simEquityRounded != null ? 'sim-toolbar-label' : undefined}>
            模拟交易
          </span>
          {simActive && simEquityRounded != null && (
            <span
              className={`sim-toolbar-equity-badge${
                simPnlSign > 0 ? ' is-pos' : simPnlSign < 0 ? ' is-neg' : ''
              }`}
            >
              {simEquityRounded.toLocaleString('zh-CN')} U
            </span>
          )}
        </button>
      )}
      {archiveControls}
      <button
        type="button"
        className="ui-btn tv-toolbar-icon-btn review-copy-chart"
        onClick={copyChart}
        disabled={copyingChart || loading || !hasVisibleCandles}
        title="复制当前 K 线图到剪贴板"
        aria-label="复制图表"
      >
        {copyingChart ? <RefreshCw size={14} className="spin" /> : <Copy size={14} />}
      </button>
      <button
        type="button"
        className="ui-btn tv-toolbar-icon-btn review-copy-chart review-export-chart"
        onClick={exportChart}
        disabled={exportingChart || loading || !hasVisibleCandles}
        title="下载当前 K 线图为 PNG 图片"
        aria-label="导出图片"
      >
        {exportingChart ? <RefreshCw size={14} className="spin" /> : <Download size={14} />}
      </button>
      <details
        className="review-toolbar-more"
        onKeyDown={(event) => {
          // Once closed, the summary keeps focus but replay owns the arrows.
          if (!event.currentTarget.open && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) return;
          event.stopPropagation();
          if (event.key === 'Escape') {
            event.preventDefault();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }
        }}
      >
        <summary className="ui-btn tv-toolbar-btn" title="时间书签、交易时段和图表显示选项">
          更多 <ChevronDown size={12} />
        </summary>
        <div className="review-toolbar-options">
          <TradePlanInput tab={isCfd ? 'cfd' : 'review'} />
          <ReplayBookmarks
            market={market}
            symbol={activeSymbol}
            timeframe={activeTimeframe}
            timestampMs={bookmarkTimestampMs}
            onJump={(bookmark) => handleStartReplay(bookmark.symbol, bookmark.timestampMs, bookmark.timeframe)}
          />
          <div className="review-toolbar-display-options">
            {isCfd && (
              <button
                type="button"
                className={`ui-btn ${showBarCount ? 'ui-btn-active' : ''}`}
                aria-pressed={showBarCount}
                disabled={!daySession}
                onClick={() => setShowBarCount((shown) => !shown)}
                title="美股单日复盘：纽约09:30起编号，显示2、4、6、8…；切周期后重新计数"
              >
                Bar count · 偶数
              </button>
            )}
            {!daySession && (
              <>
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
              </>
            )}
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
    </>
  ), [
    activeSymbol, activeTimeframe, archiveControls, bookmarkTimestampMs, copyChart,
    copyingChart, daySession, exportChart, exportingChart, handleStartReplay,
    hasVisibleCandles, isCfd, isLogScale, loading, market, sessionBands,
    setIsLogScale, setSessionBands, setShowBarCount, setShowWeekendBands,
    showBarCount, showWeekendBands, simEnabled, simActive, rightPanelOpen,
    handleToggleSimToolbar, simEquityRounded, simPnlSign,
  ]);

  const chartReadoutOverlay = useMemo(
    () => (
      <ChartReadoutBar
        symbol={activeSymbol}
        timeframe={activeTimeframe}
        readout={readoutInfo}
        showVolume={!isCfd}
      />
    ),
    [activeSymbol, activeTimeframe, readoutInfo, isCfd]
  );

  const activeVideoTitle = videoReplayContext?.title || null;

  return (
    <div
      ref={workspaceRootRef}
      aria-busy={archiveBusy}
      className={`review-workspace${isCfd ? ' review-workspace-cfd' : ''}${isSimPanelVisible ? ' is-sim-panel-open' : ''}`}
    >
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

      {tradeSetup && <TradePlanBanner setup={tradeSetup} source={sourceLabel}
        exits={visibleExits} canLocate={Boolean(setupEntryMarker)} range={Boolean(setupRange)}
        onLocate={handleLocateSetupEntry} onChange={onChangeTradeSetup} onClose={onClearTradeSetup}
        busy={savingDrawings || archiveBusy} />}

      {(tradeSetupWarning || setupEntryWarning || sourceWarning || exitWarning) && (
        <div className="review-banner-warning" role="status">
          <AlertCircle size={14} />
          <span>{[tradeSetupWarning, setupEntryWarning, sourceWarning, exitWarning].filter(Boolean).join(' ')}</span>
        </div>
      )}

      {offlineWarning && (
        <div className="review-banner-warning">
          <AlertCircle size={14} />
          <span>{offlineWarning}</span>
          <button type="button" className="review-retry-btn" onClick={handleRetryLoad} disabled={loading}>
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

      {simEnabled && (sim.settlementFailed || (simActive && !sim.state && sim.error)) && (
        <div className="review-banner-error" role="alert">
          <AlertCircle size={14} />
          <span>{sim.settlementFailed ? '模拟结算未完成' : '模拟账户加载失败'} · {sim.error}</span>
          <button type="button" className="review-retry-btn" disabled={sim.loading}
            onClick={() => sim.settlementFailed ? sim.retrySettlement() : void sim.refresh()}>
            重试
          </button>
        </div>
      )}
      <div className="review-workspace-body">
        <div className="review-main-column">
          <div ref={chartAreaRef} className="review-chart-area">
            {(checkingGap || sim.checkingIntrabar) && (
              <div className="review-chart-loading-chip" role="status">
                {sim.checkingIntrabar ? '正在用小周期行情核对止盈止损顺序…' : '正在核验行情缺口…'}
              </div>
            )}
            {missingBatchSymbol && <div className="review-chart-loading" role="status">
              全球市场目录中没有 {activeSymbol}，请选择其他交易或检查品种代码。
            </div>}
            {!missingBatchSymbol && loading && candles.length === 0 && (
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
                {previousDay.warning && (
                  <button type="button" className="ui-btn" onClick={previousDay.retry}>
                    重试
                  </button>
                )}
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
              toolbarStart={chartToolbarStart}
              toolbarLeft={chartToolbarLeft}
              toolbarActions={chartToolbarActions}
              readoutOverlay={chartReadoutOverlay}
              candles={visibleCandles}
              pricePrecision={displayedPricePrecision}
              candleCountdownMs={candleCountdownMs}
              symbol={activeSymbol}
              interval={activeTimeframe}
              viewportContextKey={isCfd ? activeQuoteSource : undefined}
              isLogScale={isLogScale}
              themeMode={themeMode}
              focusTimeMs={chartFocusTimeMs}
              focusRangeMs={setupRange}
              focusAnchorRatio={daySession ? 0.15 : tradeSetup ? 0.6 : undefined}
              focusRevision={focusRevision}
              indicatorScope={market}
              previousDayCandles={daySession ? previousDay.candles : undefined}
              barCountSession={showBarCount ? daySession : undefined}
              fixedPriceRange={dayPriceRange}
              initialVisibleSpan={initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN}
              systemMarkers={systemMarkers}
              simLevels={simActive ? effectiveSimOverlay.levels : undefined}
              simMarkers={simActive ? effectiveSimOverlay.markers : undefined}
              simPricePoints={simActive ? effectiveSimOverlay.pricePoints : undefined}
              simInteraction={simChartInteraction}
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
              exitMarkers={exitMarkers}
              showVolume={!isCfd}
              sessionBands={chartSessionBands}
              showWeekendBands={!daySession && showWeekendBands}
            />

            {simActive && !rightPanelOpen && (
              <button
                type="button"
                className="sim-panel-float-expand"
                onClick={() => setRightPanelOpen(true)}
                title="展开模拟交易下单面板"
                aria-label="展开模拟交易下单面板"
              >
                <PanelRightOpen size={14} />
                <span>下单</span>
              </button>
            )}
          </div>

          {simActive && (
            <SimTradingDrawer
              equityIndex={sim.equityIndex}
              currentMarket={market}
              currentQuoteSource={activeQuoteSource}
              currentSymbol={activeSymbol}
              currentPricePrecision={displayedPricePrecision}
              currentMarkPrice={sim.currentMarkPrice}
              replayCursorMs={replayState.status === 'idle' ? null : replayState.cursorTimeMs}
              state={sim.state}
              metrics={sim.metrics}
              markPricesByKey={sim.markPricesByKey}
              busy={sim.busy}
              mutating={sim.mutating}
              activeTab={drawerTab}
              onActiveTabChange={setDrawerTab}
              drawerOpen={drawerOpen}
              drawerHeight={drawerHeight}
              onToggleOpen={() => setDrawerOpen((prev) => !prev)}
              onDrawerHeightChange={setDrawerHeight}
              onNavigateTarget={applySimNavigationTarget}
              onClosePosition={sim.closePosition}
              onCloseAllPositions={() => sim.closeAllPositions()}
              onModifyPosition={sim.modifyPosition}
              onModifyOrder={sim.modifyOrder}
              onCancelOrder={sim.cancelOrder}
              onOpenSaveModal={() => setShowSaveRecordModal(true)}
              inspectedRecord={sim.inspectedRecord}
              loadingRecord={sim.loadingRecord}
              overlayInspectedRecord={overlayInspectedRecord}
              onToggleOverlayInspectedRecord={() =>
                setOverlayInspectedRecord((prev) => !prev)
              }
              onEnableOverlayInspectedRecord={() => setOverlayInspectedRecord(true)}
              onInspectRecord={handleInspectSimRecord}
              onClearInspectedRecord={sim.clearInspectedRecord}
              onUpdateRecord={sim.updateRecord}
              onDeleteRecord={sim.deleteRecord}
            />
          )}
        </div>

        {simActive && rightPanelOpen && (
          <SimTradingPanel
            market={market}
            quoteSource={activeQuoteSource}
            symbol={activeSymbol}
            pricePrecision={displayedPricePrecision}
            replayActive={replayState.status !== 'idle'}
            onStartReplayFromCurrentPosition={handleStartReplayFromCurrentPosition}
            state={sim.state}
            metrics={sim.metrics}
            currentMarkPrice={sim.currentMarkPrice}
            loading={sim.loading}
            busy={sim.busy}
            mutating={sim.mutating}
            leverage={simLeverage}
            onLeverageChange={handleSimLeverageChange}
            orderType={simOrderType}
            onOrderTypeChange={setSimOrderType}
            sizingMode={simSizingMode}
            onSizingModeChange={setSimSizingMode}
            initialMargin={simQuickMargin}
            onQuickMarginChange={setSimQuickMargin}
            prefillRequest={prefillRequest}
            onConsumePrefill={handleConsumePrefill}
            onPlaceOrder={sim.placeOrder}
            onResetAccount={sim.resetAccount}
            onUpdateSettings={sim.updateSettings}
            onCollapse={() => {
              setPrefillRequest(null);
              setRightPanelOpen(false);
            }}
            onDraftChange={setSimDraft}
          />
        )}
      </div>

      {simActive && sim.state && sim.metrics && (
        <SimSaveRecordModal
          isOpen={showSaveRecordModal}
          onClose={() => setShowSaveRecordModal(false)}
          symbol={activeSymbol}
          state={sim.state}
          metrics={sim.metrics}
          busy={sim.busy}
          onSave={async (payload) => {
            const res = await sim.saveRecord(payload);
            toast.success(
              payload.saveMode === 'archive_reset'
                ? `已保存「${res.record.title}」并重置账户为 10,000 U`
                : `已保存阶段快照「${res.record.title}」`
            );
          }}
        />
      )}
    </div>
  );
}
