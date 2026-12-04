import type { TradingSession } from '@/chart/trading-sessions';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Eye, EyeOff, GitCommit, RefreshCw } from 'lucide-react';
import type { SeriesMarker, UTCTimestamp } from 'lightweight-charts';
import {
  fetchPositionEarlierCandles,
  fetchPositionLaterCandles,
  fetchPositionReviewCandles,
} from '@/api/position-review-api';
import { ChartCanvas, findNearestCandle } from '@/chart/ChartCanvas';
import type { TradePricePoint } from '@/chart/TradePricePrimitive';
import { useChartExport } from '@/chart/useChartExport';
import { lowerBoundCandle, mergeCandleWindow } from '@/chart/candle-retention';
import { formatPrice, pricePrecision } from '@/chart/chart-price';
import {
  createCandleEdgeLoadGuard,
  recordEarlierCandleLoad,
  recordLaterCandleLoad,
  resetCandleEdgeLoadGuard,
  shouldAttemptEarlierCandleLoad,
  shouldAttemptLaterCandleLoad,
} from '@/chart/candle-edge-load-guard';
import {
  formatChartTime,
  timestampMsToUtcTimestamp,
  timeframeMs,
} from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import {
  candleVenueLabel,
  clipTradeFocusRange,
  positionCandleCacheVenue,
} from '@/api/candle-window-cache';
import { DraggableDrawingToolbar } from '@/features/drawings/DraggableDrawingToolbar';
import { DrawingObjectTreePanel } from '@/features/drawings/DrawingObjectTreePanel';
import { useDrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import { useReferencePriceOffset } from '@/chart/useReferencePriceOffset';
import { FILL_KIND_LABEL, formatNumber } from './position-review-format';
import type { PositionReviewRow } from './position-review-groups';
import type { ReviewPosition } from './position-review-types';
import { positionKey, venueLabel, isCfdPosition } from './position-review-types';

const EMPTY_CANDLES: Candlestick[] = [];

export function PositionReviewChart({
  position,
  row,
  positions,
  timeframe,
  themeMode,
  focusRevision,
  sessionBands,
  showWeekendBands,
  showOtherPositions,
  onToggleOtherPositions,
  tagNames,
  exnessMarketKey,
}: {
  position: ReviewPosition;
  row: PositionReviewRow;
  positions: ReviewPosition[];
  timeframe: ReviewTimeframe;
  themeMode: 'dark' | 'light';
  focusRevision: number;
  sessionBands: TradingSession[];
  showWeekendBands: boolean;
  showOtherPositions: boolean;
  onToggleOtherPositions: () => void;
  tagNames: string[];
  exnessMarketKey?: string | null;
}) {
  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  const [loading, setLoading] = useState(true);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [isLoadingLater, setIsLoadingLater] = useState(false);
  const [loadedContextKey, setLoadedContextKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [candleVenue, setCandleVenue] = useState(() =>
    positionCandleCacheVenue(position.chartSymbol, position.venue, exnessMarketKey)
  );
  const [reloadToken, setReloadToken] = useState(0);
  const chartRootRef = useRef<HTMLDivElement | null>(null);
  const failedEdgeRef = useRef<'main' | 'earlier' | 'later' | null>(null);
  const earlierRequestRef = useRef<AbortController | null>(null);
  const laterRequestRef = useRef<AbortController | null>(null);
  const edgeLoadGuardRef = useRef(createCandleEdgeLoadGuard());
  const contextKeyRef = useRef('');
  const { entryTimeMs, exitTimeMs: closedExitTimeMs, members, key: rowKey } = row;
  const grouped = members.length > 1;
  const symbol = position.chartSymbol;
  const displaySymbol = position.venue === 'exness' ? position.unifiedSymbol : symbol;
  const candleScope = positionCandleCacheVenue(symbol, position.venue, exnessMarketKey);
  const chartContextKey = `${symbol}:${timeframe}:${entryTimeMs}:${closedExitTimeMs ?? 'open'}:${rowKey}:${candleScope}`;
  const [labelViewport, setLabelViewport] = useState({ contextKey: '', zoomed: false });
  const showOtherMarkerLabels =
    labelViewport.contextKey === chartContextKey && labelViewport.zoomed;
  const selectedKeys = useMemo(() => new Set(members.map(positionKey)), [members]);
  const sameVenueSymbolPositions = useMemo(
    () => positions.filter((item) =>
      item.chartSymbol === symbol && item.venue === position.venue
      && (position.venue !== 'exness' || item.unifiedSymbol === displaySymbol)
    ),
    [displaySymbol, positions, position.venue, symbol]
  );
  const otherPositions = useMemo(
    () => sameVenueSymbolPositions.filter((item) => !selectedKeys.has(positionKey(item))),
    [sameVenueSymbolPositions, selectedKeys]
  );
  const markerEvents = useMemo(
    () => buildPositionEvents(showOtherPositions ? [...members, ...otherPositions] : members),
    [members, otherPositions, showOtherPositions]
  );
  const [candles, setCandles] = useState<Candlestick[]>(EMPTY_CANDLES);
  const contextReady = loadedContextKey === chartContextKey;
  const calibrationSamples = useMemo(() => members.flatMap(member =>
    member.venue === 'exness'
      ? (member.fills ?? []).map(({ timeMs, price }) => ({ timeMs, price }))
      : member.calibrationSamples ?? []
  ), [members]);
  const windowVenue = candleVenue === 'bybit' ? 'bybit' : position.venue;
  const loadMinutes = useCallback(async (start: number, end: number, signal: AbortSignal) => {
    const batch = await fetchPositionReviewCandles(symbol, '1', start, end, signal, windowVenue, exnessMarketKey);
    return batch.candleVenue === candleVenue ? batch.candles : EMPTY_CANDLES;
  }, [symbol, windowVenue, exnessMarketKey, candleVenue]);
  const { displayedCandles, offsetTitle, offsetLabel } = useReferencePriceOffset(
    candles, contextReady, position.venue, displaySymbol, candleVenue, calibrationSamples, loadMinutes
  );
  const sourceLabel = candleVenueLabel(candleVenue) + offsetLabel;
  const {
    ready: drawingReady,
    activeTool,
    setActiveTool,
    magnetEnabled,
    toggleMagnet,
    drawings,
    allDrawings,
    hideAllDrawings,
    toggleHideAllDrawings,
    hiddenDrawingIds,
    toggleHideDrawing,
    deleteDrawingById,
    toggleLockDrawing,
    isObjectTreeOpen,
    toggleObjectTree,
    selectedDrawingId,
    setSelectedDrawingId,
    saveDrawingState,
    deleteSelectedDrawing,
    clearAllDrawings,
    toggleLockSelected,
    undo,
    redo,
  } = useDrawingWorkspace(symbol, timeframe, 'position', {
    venue: position.venue,
    positionId: position.positionId,
  });
  const selectedDrawing = drawings.find(
    (drawing) => drawing.id === selectedDrawingId
  );

  const { copyingChart, exportingCard, copyChart, exportCard } = useChartExport(chartRootRef, themeMode, {
    symbol: displaySymbol, timeframe: TIMEFRAME_DISPLAY_MAP[timeframe],
    source: sourceLabel.replace('K 线来源 ', ''),
  }, {
    title: `${venueLabel(position.venue)} ${displaySymbol} 仓位复盘`,
    details: [grouped ? `${members.length} 笔合并` : '', position.side === 'long' ? '多' : '空', `开仓 ${formatChartTime(entryTimeMs, timeframe)}`,
      closedExitTimeMs ? `平仓 ${formatChartTime(closedExitTimeMs, timeframe)}` : '持仓中'].filter(Boolean),
    note: position.note, tags: tagNames,
  });

  useEffect(() => {
    earlierRequestRef.current?.abort();
    laterRequestRef.current?.abort();
    earlierRequestRef.current = null;
    laterRequestRef.current = null;
    const controller = new AbortController();
    contextKeyRef.current = chartContextKey;
    setHoveredCandle(null);
    setIsLoadingEarlier(false);
    setIsLoadingLater(false);
    setError(null);
    setWarning(null);
    failedEdgeRef.current = null;
    resetCandleEdgeLoadGuard(edgeLoadGuardRef.current);

    const exitForFetch = closedExitTimeMs ?? Date.now();
    // The API owns cache lookup and returns cached windows without a network request.
    setCandles(EMPTY_CANDLES);
    setCandleVenue(candleScope);
    setLoadedContextKey('');
    setLoading(true);

    fetchPositionReviewCandles(
      symbol,
      timeframe,
      entryTimeMs,
      exitForFetch,
      controller.signal,
      position.venue,
      exnessMarketKey
    )
      .then((batch) => {
        if (controller.signal.aborted || contextKeyRef.current !== chartContextKey) {
          return;
        }
        const entryIndex = lowerBoundCandle(batch.candles, entryTimeMs + 1) - 1;
        const entryCandle = batch.candles[entryIndex];
        const entryCovered = entryCandle != null
          && entryTimeMs < entryCandle.timestampMs + timeframeMs(timeframe);
        const missingTradeWindow = position.venue === 'exness' && !entryCovered && Boolean(batch.warning);
        // An old cached padding window must not masquerade as this trade's chart.
        setCandles(missingTradeWindow ? EMPTY_CANDLES : batch.candles);
        setCandleVenue(batch.candleVenue);
        setWarning(batch.warning);
        setError(missingTradeWindow ? `尚未取得这笔交易开仓时段的 K 线。${batch.warning}`
          : !batch.candles.length ? '未返回该时间范围的 K 线' : null);
        if (missingTradeWindow) failedEdgeRef.current = 'main';
        setLoadedContextKey(chartContextKey);
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === chartContextKey
        ) {
          failedEdgeRef.current = 'main';
          setError(cause instanceof Error ? cause.message : '加载 K 线失败');
          setLoadedContextKey(chartContextKey);
        }
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === chartContextKey
        ) {
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
      earlierRequestRef.current?.abort();
      laterRequestRef.current?.abort();
    };
  }, [
    chartContextKey,
    candleScope,
    exnessMarketKey,
    closedExitTimeMs,
    entryTimeMs,
    position.venue,
    reloadToken,
    symbol,
    timeframe,
  ]);

  const loadEarlier = useCallback(() => {
    if (loading || isLoadingEarlier || candles.length === 0 || earlierRequestRef.current) {
      return;
    }
    const earliestTimestamp = candles[0].timestampMs;
    if (!shouldAttemptEarlierCandleLoad(edgeLoadGuardRef.current, earliestTimestamp)) {
      return;
    }
    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    earlierRequestRef.current = controller;
    setIsLoadingEarlier(true);
    void fetchPositionEarlierCandles(
      symbol,
      timeframe,
      earliestTimestamp,
      500,
      controller.signal,
      windowVenue,
      exnessMarketKey
    )
      .then((batch) => {
        if (!controller.signal.aborted && contextKeyRef.current === requestContextKey) {
          if (batch.candles.length && batch.candleVenue !== candleVenue) {
            recordEarlierCandleLoad(edgeLoadGuardRef.current, earliestTimestamp, [], false);
            setWarning('延展区间的行情来源已切换，仅展示当前来源的 K 线');
            return;
          }
          recordEarlierCandleLoad(
            edgeLoadGuardRef.current,
            earliestTimestamp,
            batch.candles,
            Boolean(batch.warning)
          );
          setCandles((current) => mergeCandleWindow(current, batch.candles, 'before'));
          if (batch.warning) setWarning(batch.warning);
          setError(null);
          failedEdgeRef.current = null;
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          failedEdgeRef.current = 'earlier';
          setError(cause instanceof Error ? cause.message : '加载更早 K 线失败');
        }
      })
      .finally(() => {
        if (earlierRequestRef.current === controller) {
          earlierRequestRef.current = null;
          setIsLoadingEarlier(false);
        }
      });
  }, [candles, candleVenue, exnessMarketKey, isLoadingEarlier, loading, windowVenue, symbol, timeframe]);

  const loadLater = useCallback(() => {
    if (loading || isLoadingLater || candles.length === 0 || laterRequestRef.current) {
      return;
    }
    const latestTimestamp = candles[candles.length - 1].timestampMs;
    if (!shouldAttemptLaterCandleLoad(edgeLoadGuardRef.current, latestTimestamp)) {
      return;
    }
    const controller = new AbortController();
    const requestContextKey = contextKeyRef.current;
    laterRequestRef.current = controller;
    setIsLoadingLater(true);
    void fetchPositionLaterCandles(
      symbol,
      timeframe,
      latestTimestamp,
      500,
      controller.signal,
      windowVenue,
      exnessMarketKey
    )
      .then((batch) => {
        if (!controller.signal.aborted && contextKeyRef.current === requestContextKey) {
          if (batch.candles.length && batch.candleVenue !== candleVenue) {
            recordLaterCandleLoad(edgeLoadGuardRef.current, latestTimestamp, timeframe, [], false);
            setWarning('延展区间的行情来源已切换，仅展示当前来源的 K 线');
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
          if (batch.warning) setWarning(batch.warning);
          setError(null);
          failedEdgeRef.current = null;
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          failedEdgeRef.current = 'later';
          setError(cause instanceof Error ? cause.message : '加载更晚 K 线失败');
        }
      })
      .finally(() => {
        if (laterRequestRef.current === controller) {
          laterRequestRef.current = null;
          setIsLoadingLater(false);
        }
      });
  }, [candles, candleVenue, exnessMarketKey, isLoadingLater, loading, windowVenue, symbol, timeframe]);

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

  const handleDrawingComplete = useCallback(() => {
    setActiveTool('select');
  }, [setActiveTool]);

  const chartLoading = loading || !contextReady;
  const chartError = contextReady ? error : null;
  const chartWarning = contextReady ? warning : null;
  const displayedPricePrecision = useMemo(() => {
    function* values() {
      for (const candle of displayedCandles) {
        yield candle.open;
        yield candle.high;
        yield candle.low;
        yield candle.close;
      }
      for (const member of members) {
        yield member.entryPrice;
        yield member.exitPrice;
        for (const fill of member.fills ?? []) yield fill.price;
      }
    }
    return pricePrecision(values());
  }, [displayedCandles, members]);
  const { markers, pricePoints } = useMemo(
    () =>
      buildPositionMarkers(markerEvents, selectedKeys, row.openCount > 0,
        timeframe, displayedCandles, displayedPricePrecision, showOtherMarkerLabels),
    [displayedCandles, displayedPricePrecision, markerEvents,
      row.openCount, selectedKeys, showOtherMarkerLabels, timeframe]
  );
  const [showTrajectory, setShowTrajectory] = useState(false);

  const trajectoryPoints = useMemo(() => {
    if (!showTrajectory || !displayedCandles.length) return null;
    const fills = position.fills || [];
    if (fills.length < 2) return null;

    const sorted = [...fills].sort((a, b) => a.timeMs - b.timeMs);
    const points: { time: UTCTimestamp; value: number }[] = [];
    const seenTimes = new Set<number>();

    for (const fill of sorted) {
      if (fill.price == null) continue;
      const nearest = findNearestCandle(displayedCandles, fill.timeMs);
      if (!nearest) continue;
      const t = Math.floor(nearest.timestampMs / 1000) as UTCTimestamp;
      if (seenTimes.has(t)) {
        points[points.length - 1] = { time: t, value: fill.price };
      } else {
        seenTimes.add(t);
        points.push({ time: t, value: fill.price });
      }
    }
    return points.length >= 2 ? points : null;
  }, [displayedCandles, position.fills, showTrajectory]);

  const focusExitMs =
    closedExitTimeMs ??
    (displayedCandles.length
      ? displayedCandles[displayedCandles.length - 1].timestampMs
      : entryTimeMs);
  const focusRangeMs = useMemo(
    () => contextReady && displayedCandles.length > 0
      ? clipTradeFocusRange(entryTimeMs, focusExitMs, displayedCandles, timeframe)
      : null,
    [contextReady, displayedCandles, entryTimeMs, focusExitMs, timeframe]
  );

  return (
    <div ref={chartRootRef} className="bitlang-chart">
      <DraggableDrawingToolbar
        disabled={!drawingReady}
        activeTool={activeTool}
        magnetEnabled={magnetEnabled}
        selectedDrawingId={selectedDrawingId}
        selectedLocked={Boolean(selectedDrawing?.locked)}
        hideAllDrawings={hideAllDrawings}
        isObjectTreeOpen={isObjectTreeOpen}
        onSelectTool={setActiveTool}
        onToggleMagnet={toggleMagnet}
        onToggleHideAllDrawings={toggleHideAllDrawings}
        onToggleObjectTree={toggleObjectTree}
        onUndo={undo}
        onRedo={redo}
        onToggleLock={toggleLockSelected}
        onDeleteSelected={deleteSelectedDrawing}
        onClearAll={clearAllDrawings}
        clearAllTitle="清空当前仓位所有画线"
      />
      {isObjectTreeOpen && (
        <DrawingObjectTreePanel
          drawings={allDrawings}
          selectedDrawingId={selectedDrawingId}
          hiddenDrawingIds={hiddenDrawingIds}
          onSelectDrawing={setSelectedDrawingId}
          onToggleHideDrawing={toggleHideDrawing}
          onToggleLockDrawing={toggleLockDrawing}
          onDeleteDrawing={deleteDrawingById}
          onClearAllDrawings={clearAllDrawings}
          onClose={toggleObjectTree}
        />
      )}
      <div className="posrev-chart-controls posrev-chart-overlay-actions">
        {otherPositions.length > 0 && (
          <button
            type="button"
            className={`posrev-copy-chart ${showOtherPositions ? 'active' : ''}`}
            onClick={onToggleOtherPositions}
            aria-pressed={showOtherPositions}
            title={showOtherPositions ? '隐藏同交易所、同交易对其他仓位的成交记录' : '显示同交易所、同交易对其他仓位的成交记录'}
          >
            {showOtherPositions ? <Eye size={14} /> : <EyeOff size={14} />}
            <span>{showOtherPositions ? '隐藏其他仓位' : '显示其他仓位'}</span>
          </button>
        )}
        {chartLoading && displayedCandles.length > 0 ? (
          <div className="posrev-venue-badge posrev-refreshing">更新中</div>
        ) : displayedCandles.length > 0 ? (
          <div
            title={offsetTitle}
            className={`posrev-venue-badge ${
              candleVenue === 'bitget' || candleVenue === 'gate' ? 'fallback' : ''
            }`}
          >
            {sourceLabel}
          </div>
        ) : null}
        {position.fills && position.fills.length >= 2 && (
          <button
            type="button"
            className={`posrev-copy-chart posrev-trajectory-btn ${showTrajectory ? 'active' : ''}`}
            onClick={() => setShowTrajectory((v) => !v)}
            title={grouped ? '显示或隐藏当前单笔仓位的调仓轨迹' : '显示/隐藏分批调仓折线轨迹'}
          >
            <GitCommit size={14} />
            <span>{showTrajectory ? '隐藏轨迹' : grouped ? '单笔轨迹' : '调仓轨迹'}</span>
          </button>
        )}
        <button
          type="button"
          className="posrev-copy-chart"
          onClick={copyChart}
          disabled={copyingChart || displayedCandles.length === 0}
          title="复制 K 线图到剪贴板"
        >
          {copyingChart ? <RefreshCw size={14} className="spin" /> : <Copy size={14} />}
          <span>{copyingChart ? '复制中' : '复制图表'}</span>
        </button>
        <button type="button" className="posrev-copy-chart posrev-export-card" onClick={() => void exportCard()}
          disabled={exportingCard || copyingChart || displayedCandles.length === 0}>
          {exportingCard ? '导出中…' : '导出复盘卡片'}
        </button>
      </div>
      <ChartCanvas
        indicatorScope="position"
        key={isCfdPosition(position) ? 'cfd' : 'perpetual'}
        candles={displayedCandles}
        symbol={symbol}
        interval={timeframe}
        viewportContextKey={chartContextKey}
        themeMode={themeMode}
        systemMarkers={markers}
        tradePricePoints={pricePoints}
        trajectoryPoints={trajectoryPoints}
        focusRangeMs={focusRangeMs}
        focusRevision={focusRevision}
        onViewportAnchorChange={(_, visibleSpan) => {
          const zoomed = visibleSpan <= 35;
          setLabelViewport((current) =>
            current.contextKey === chartContextKey && current.zoomed === zoomed
              ? current
              : { contextKey: chartContextKey, zoomed }
          );
        }}
        onCrosshairMove={setHoveredCandle}
        onLoadEarlier={loadEarlier}
        isLoadingEarlier={isLoadingEarlier}
        onLoadLater={loadLater}
        isLoadingLater={isLoadingLater}
        drawings={drawings}
        activeDrawingTool={drawingReady ? activeTool : 'select'}
        selectedDrawingId={selectedDrawingId}
        magnetEnabled={magnetEnabled}
        drawingVideoId={position.positionId}
        onSelectDrawing={setSelectedDrawingId}
        onSaveDrawing={saveDrawingState}
        onDeleteDrawing={deleteDrawingById}
        onToggleLockDrawing={toggleLockDrawing}
        onDrawingComplete={handleDrawingComplete}
        showVolume={!isCfdPosition(position)}
        sessionBands={sessionBands}
        showWeekendBands={showWeekendBands}
      />
      {hoveredCandle && (
        <div className="bitlang-candle-readout">
          <span>{formatChartTime(hoveredCandle.timestampMs, timeframe)}</span>
          <span>开 {formatPrice(hoveredCandle.open, displayedPricePrecision)}</span>
          <span>高 {formatPrice(hoveredCandle.high, displayedPricePrecision)}</span>
          <span>低 {formatPrice(hoveredCandle.low, displayedPricePrecision)}</span>
          <span>收 {formatPrice(hoveredCandle.close, displayedPricePrecision)}</span>
          {!isCfdPosition(position) && <span>量 {formatNumber(hoveredCandle.volume)}</span>}
        </div>
      )}
      {((chartLoading && displayedCandles.length === 0) || chartError) && (
        <div className={`bitlang-chart-status ${chartError ? 'error' : ''}`}>
          {chartLoading && displayedCandles.length === 0 && (
            <RefreshCw size={17} className="spin" />
          )}
          <span>{chartError || `正在加载 ${displaySymbol} K 线...`}</span>
          {chartError && (
            <button type="button" onClick={retryLoad}>
              重试
            </button>
          )}
        </div>
      )}
      {chartWarning && !chartError && (
        <div className="bitlang-chart-status warning">
          <span>{chartWarning}</span>
          {position.venue === 'exness' && candleVenue.startsWith('exness:') && (
            <button type="button" onClick={retryLoad}>
              重试
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface PositionMarkerEvent {
  timeMs: number;
  price: number | null;
  label: string;
  shortLabel: string;
  side: 'buy' | 'sell';
  key: string;
}

function buildPositionEvents(positions: ReviewPosition[]): PositionMarkerEvent[] {
  const events: PositionMarkerEvent[] = [];
  for (const position of positions) {
    const key = positionKey(position);
    const direction = position.side === 'long' ? '多' : '空';
    const push = (timeMs: number, price: number | null, label: string, side: 'buy' | 'sell') => {
      if (Number.isFinite(timeMs)) events.push({
        timeMs, price, label: `${label}${direction}`, shortLabel: label, side, key,
      });
    };
    let hasOpen = false;
    let hasClose = false;
    for (const fill of position.fills ?? []) {
      hasOpen ||= fill.kind === 'open';
      hasClose ||= fill.kind === 'close';
      push(fill.timeMs, fill.price, FILL_KIND_LABEL[fill.kind], fill.side);
    }
    if (!hasOpen) {
      push(position.entryTimeMs, position.entryPrice, '开', position.side === 'long' ? 'buy' : 'sell');
    }
    if (position.exitTimeMs && !hasClose) {
      push(position.exitTimeMs, position.exitPrice, '平', position.side === 'long' ? 'sell' : 'buy');
    }
  }
  return events.sort((left, right) => left.timeMs - right.timeMs);
}

function buildPositionMarkers(
  events: PositionMarkerEvent[],
  selectedKeys: ReadonlySet<string>,
  selectedOpen: boolean,
  timeframe: ReviewTimeframe,
  candles: Candlestick[],
  displayedPricePrecision: number,
  showOtherMarkerLabels: boolean
): { markers: SeriesMarker<UTCTimestamp>[]; pricePoints: TradePricePoint[] } {
  if (!candles.length) return { markers: [], pricePoints: [] };
  const interval = timeframeMs(timeframe);
  const markerTime = (eventTimeMs: number) => {
    if (!Number.isFinite(eventTimeMs)) return null;
    // Only attach events to their actual candle; unloaded ranges and gaps stay empty.
    let low = 0;
    let high = candles.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (candles[middle].timestampMs <= eventTimeMs) low = middle + 1;
      else high = middle;
    }
    const candle = candles[low - 1];
    if (!candle || eventTimeMs >= candle.timestampMs + interval) return null;
    return timestampMsToUtcTimestamp(candle.timestampMs);
  };
  const markers: SeriesMarker<UTCTimestamp>[] = [];
  const pricePoints: TradePricePoint[] = [];
  const groupedMarkers = new Map<string, { marker: SeriesMarker<UTCTimestamp>; count: number }>();
  // Search the sorted event index once; only visit events inside the loaded window.
  let low = 0;
  let high = events.length;
  const fromMs = candles[0].timestampMs;
  const toMs = candles[candles.length - 1].timestampMs + interval;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (events[middle].timeMs < fromMs) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < events.length && events[index].timeMs < toMs; index += 1) {
    const event = events[index];
    const time = markerTime(event.timeMs);
    if (time == null) continue;
    const selected = selectedKeys.has(event.key);
    const isBuy = event.side === 'buy';
    if (event.price != null && Number.isFinite(event.price) && event.price > 0) {
      pricePoints.push({
        time, price: event.price, selected,
        color: isBuy ? '#089981' : '#f23645',
      });
    }
    const marker: SeriesMarker<UTCTimestamp> = {
      time,
      position: isBuy ? 'belowBar' : 'aboveBar',
      color: isBuy ? '#089981' : '#f23645',
      shape: isBuy ? 'arrowUp' : 'arrowDown',
      size: selected ? 1.5 : 1,
      text: selected
        ? `${event.label} ${formatPrice(event.price, displayedPricePrecision)}`
        : showOtherMarkerLabels ? event.shortLabel : '',
    };
    if (selectedKeys.size > 1 && selected) {
      const groupKey = `${time}:${event.side}:${event.label}`;
      const existing = groupedMarkers.get(groupKey);
      if (existing) {
        existing.count += 1;
        existing.marker.text = `${event.label} ×${existing.count}`;
        continue;
      }
      groupedMarkers.set(groupKey, { marker, count: 1 });
    }
    markers.push(marker);
  }
  if (selectedOpen && markerTime(Date.now()) != null) {
    markers.push({
      time: timestampMsToUtcTimestamp(candles[candles.length - 1].timestampMs),
      position: 'aboveBar',
      color: '#60a5fa',
      shape: 'circle',
      text: '现在',
    });
  }
  // Event-to-candle mapping preserves time order; the last-candle marker is appended.
  return { markers, pricePoints };
}
