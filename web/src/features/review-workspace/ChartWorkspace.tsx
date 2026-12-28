import { TradingSessionControl } from '@/chart/TradingSessionControl';
import { useEffect, useState, useCallback, useMemo, useRef, type ReactNode } from 'react';
import type { ReviewSession, ReviewSessionState } from '@/api/review-session-api';
import type { ReviewArchiveSnapshot } from './ReviewSessionWorkspace';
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
import { candlePricePrecision } from '@/chart/chart-price';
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
import { toast } from '@/ui/feedback/toast';
import {
  AlertCircle,
  ChevronDown,
  Copy,
  Download,
  RefreshCw,
  Search,
  Video,
} from 'lucide-react';
import '@/styles/review-workspace.css';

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
}: ChartWorkspaceProps) {
  const isCfd = market === 'cfd';
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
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

  const replay = useReplayController({
    market, activeSymbol, setActiveSymbol, activeTimeframe, setActiveTimeframe,
    initialSession, initialVideoContext, tradeSetup, onClearTradeSetup,
    onBeginArchive, archiveBusy, effectiveCfdSource, restoredFreeReplay,
    waitingForSetupCatalog: waitingForSetupCatalog || waitingForExnessCatalog,
    restoredFocusTimeMs, archiveViewport, isLogScale, sessionBands,
    showWeekendBands, lastPositionTimeMsRef, lastVisibleSpanRef,
    replayMemoryRef, scheduleStoredReviewLocation,
  });
  const {
    replayState, setReplayState, daySession, setupEntryPending,
    setupEntryMarker, setupEntryWarning, handleLocateSetupEntry,
    fullTrade, visibleExits, exitMarkers, setupRange, exitWarning,
    chartFocusTimeMs, setChartFocusTimeMs, focusRevision,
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
            <div className="tf-segment" role="group" aria-label="全球市场行情源">
              <button
                type="button"
                className={effectiveCfdSource === 'exness' ? 'active' : ''}
                onClick={() => selectSource('exness')}
                title="使用已连接 Exness 账户的原生 Bid K 线（与实盘点差/影线一致）"
              >
                Exness Bid
              </button>
              <button
                type="button"
                className={effectiveCfdSource === 'gate' ? 'active' : ''}
                onClick={() => selectSource('gate')}
                title="切换到 Gate CFD 公共行情"
              >
                Gate CFD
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
    replayState, revealedCandles, tradeSetup,
  ]);

  // Keep the element identity stable across hover / layout renders so the
  // memoized ChartCanvas can skip work while only the crosshair readout changes.
  const chartToolbarActions = useMemo(() => (
    <>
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
    showBarCount, showWeekendBands,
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
      className={`review-workspace${isCfd ? ' review-workspace-cfd' : ''}`}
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

      <div ref={chartAreaRef} className="review-chart-area">
        {checkingGap && (
          <div className="review-chart-loading-chip" role="status">
            正在核验行情缺口…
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
      </div>
    </div>
  );
}
