import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Eye, EyeOff, GitCommit, RefreshCw } from 'lucide-react';
import { buildTradeMarkers, type TradeMarkerEvent } from '@/chart/system-marker';
import {
  fetchPositionEarlierCandles,
  fetchPositionLaterCandles,
  fetchPositionReviewCandles,
} from '@/api/position-review-api';
import { ChartCanvas, findNearestCandle } from '@/chart/ChartCanvas';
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
  timeframeMs,
} from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import {
  candleVenueLabel,
  clipTradeFocusRange,
  positionCandleCacheVenue,
} from '@/api/candle-window-cache';
import { useDrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import { useReferencePriceOffset } from '@/chart/useReferencePriceOffset';
import { FILL_KIND_LABEL, formatNumber } from './position-review-format';
import type { PositionReviewRow } from './position-review-groups';
import type { ReviewPosition } from './position-review-types';
import { positionKey, venueLabel, isCfdPosition } from './position-review-types';

const EMPTY_CANDLES: Candlestick[] = [];

type EdgeIssue = { anchorMs: number; message: string; failed: boolean };

export const PositionReviewChart = memo(function PositionReviewChart({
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
  const [earlierIssue, setEarlierIssue] = useState<EdgeIssue | null>(null);
  const [laterIssue, setLaterIssue] = useState<EdgeIssue | null>(null);
  const [candleVenue, setCandleVenue] = useState(() =>
    positionCandleCacheVenue(position.chartSymbol, position.venue, exnessMarketKey)
  );
  const [reloadToken, setReloadToken] = useState(0);
  const chartRootRef = useRef<HTMLDivElement | null>(null);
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
  const drawingWorkspace = useDrawingWorkspace(symbol, timeframe, 'position', {
    venue: position.venue,
    positionId: position.positionId,
  });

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
    const retry = reloadToken > 0 && contextKeyRef.current === chartContextKey;
    contextKeyRef.current = chartContextKey;
    setHoveredCandle(null);
    setIsLoadingEarlier(false);
    setIsLoadingLater(false);
    setError(null);
    setWarning(null);
    resetCandleEdgeLoadGuard(edgeLoadGuardRef.current);

    const exitForFetch = closedExitTimeMs ?? Date.now();
    setEarlierIssue(null);
    setLaterIssue(null);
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
      exnessMarketKey,
      retry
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
        setLoadedContextKey(chartContextKey);
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === chartContextKey
        ) {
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

  const nativeExness = candleVenue.startsWith('exness:');
  const loadEarlier = useCallback((retryBefore?: number) => {
    if (loading || isLoadingEarlier || candles.length === 0 || earlierRequestRef.current) {
      return;
    }
    const earliestTimestamp = retryBefore ?? candles[0].timestampMs;
    if (retryBefore === undefined && ((nativeExness && earlierIssue) ||
      !shouldAttemptEarlierCandleLoad(edgeLoadGuardRef.current, earliestTimestamp))) {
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
      exnessMarketKey,
      retryBefore !== undefined
    )
      .then((batch) => {
        if (!controller.signal.aborted && contextKeyRef.current === requestContextKey) {
          if (batch.candles.length && batch.candleVenue !== candleVenue) {
            recordEarlierCandleLoad(edgeLoadGuardRef.current, earliestTimestamp, [], false);
            setEarlierIssue({ anchorMs: earliestTimestamp, message: '延展区间的行情来源已切换，仅展示当前来源的 K 线', failed: false });
            return;
          }
          recordEarlierCandleLoad(
            edgeLoadGuardRef.current,
            earliestTimestamp,
            batch.candles,
            Boolean(batch.warning)
          );
          setCandles((current) => mergeCandleWindow(current, batch.candles, 'before'));
          setEarlierIssue((current) => batch.warning
            ? { anchorMs: earliestTimestamp, message: batch.warning, failed: false }
            : current?.anchorMs === earliestTimestamp ? null : current);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted && contextKeyRef.current === chartContextKey) {
          setEarlierIssue({ anchorMs: earliestTimestamp,
            message: cause instanceof Error ? cause.message : '加载更早 K 线失败', failed: true });
        }
      })
      .finally(() => {
        if (earlierRequestRef.current === controller) {
          earlierRequestRef.current = null;
          setIsLoadingEarlier(false);
        }
      });
  }, [candles, candleVenue, chartContextKey, earlierIssue, exnessMarketKey, isLoadingEarlier, loading, nativeExness, windowVenue, symbol, timeframe]);

  const loadLater = useCallback((retryAfter?: number) => {
    if (loading || isLoadingLater || candles.length === 0 || laterRequestRef.current) {
      return;
    }
    const latestTimestamp = retryAfter ?? candles[candles.length - 1].timestampMs;
    if (retryAfter === undefined && ((nativeExness && laterIssue) ||
      !shouldAttemptLaterCandleLoad(edgeLoadGuardRef.current, latestTimestamp))) {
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
      exnessMarketKey,
      retryAfter !== undefined
    )
      .then((batch) => {
        if (!controller.signal.aborted && contextKeyRef.current === requestContextKey) {
          if (batch.candles.length && batch.candleVenue !== candleVenue) {
            recordLaterCandleLoad(edgeLoadGuardRef.current, latestTimestamp, timeframe, [], false);
            setLaterIssue({ anchorMs: latestTimestamp, message: '延展区间的行情来源已切换，仅展示当前来源的 K 线', failed: false });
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
          setLaterIssue((current) => batch.warning
            ? { anchorMs: latestTimestamp, message: batch.warning, failed: false }
            : current?.anchorMs === latestTimestamp ? null : current);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted && contextKeyRef.current === chartContextKey) {
          setLaterIssue({ anchorMs: latestTimestamp,
            message: cause instanceof Error ? cause.message : '加载更晚 K 线失败', failed: true });
        }
      })
      .finally(() => {
        if (laterRequestRef.current === controller) {
          laterRequestRef.current = null;
          setIsLoadingLater(false);
        }
      });
  }, [candles, candleVenue, chartContextKey, laterIssue, exnessMarketKey, isLoadingLater, loading, nativeExness, windowVenue, symbol, timeframe]);

  const retryEarlier = earlierIssue && (earlierIssue.failed || !laterIssue?.failed);
  const edgeIssue = retryEarlier ? earlierIssue : laterIssue;
  const retryLoad = () => {
    if (error || !edgeIssue) {
      setReloadToken((value) => value + 1);
    } else if (retryEarlier) {
      loadEarlier(edgeIssue.anchorMs);
    } else {
      loadLater(edgeIssue.anchorMs);
    }
  };


  const chartLoading = loading || !contextReady;
  const chartError = contextReady ? error ?? (edgeIssue?.failed ? edgeIssue.message : null) : null;
  const chartWarning = contextReady ? edgeIssue?.message ?? warning : null;
  const retrying = loading || isLoadingEarlier || isLoadingLater;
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
      buildTradeMarkers(markerEvents, selectedKeys, row.openCount > 0,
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
    const points: { time: number; value: number }[] = [];
    const seenTimes = new Set<number>();

    for (const fill of sorted) {
      if (fill.price == null) continue;
      const nearest = findNearestCandle(displayedCandles, fill.timeMs);
      if (!nearest) continue;
      const t = nearest.timestampMs;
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

  const handleViewportAnchorChange = useCallback(
    (_: number, visibleSpan: number) => {
      const zoomed = visibleSpan <= 35;
      setLabelViewport((current) =>
        current.contextKey === chartContextKey && current.zoomed === zoomed
          ? current
          : { contextKey: chartContextKey, zoomed }
      );
    },
    [chartContextKey]
  );

  const hasCandles = displayedCandles.length > 0;
  const hasTrajectory = Boolean(position.fills && position.fills.length >= 2);
  const toolbarActions = useMemo(
    () => (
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
        {chartLoading && hasCandles ? (
          <div className="posrev-venue-badge posrev-refreshing">更新中</div>
        ) : hasCandles ? (
          <div
            title={offsetTitle}
            className={`posrev-venue-badge ${
              candleVenue === 'bitget' || candleVenue === 'gate' ? 'fallback' : ''
            }`}
          >
            {sourceLabel}
          </div>
        ) : null}
        {hasTrajectory && (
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
          disabled={copyingChart || !hasCandles}
          title="复制 K 线图到剪贴板"
        >
          {copyingChart ? <RefreshCw size={14} className="spin" /> : <Copy size={14} />}
          <span>{copyingChart ? '复制中' : '复制图表'}</span>
        </button>
        <button type="button" className="posrev-copy-chart posrev-export-card" onClick={() => void exportCard()}
          disabled={exportingCard || copyingChart || !hasCandles}>
          {exportingCard ? '导出中…' : '导出复盘卡片'}
        </button>
      </div>
    ),
    [
      candleVenue,
      chartLoading,
      copyChart,
      copyingChart,
      exportCard,
      exportingCard,
      grouped,
      hasCandles,
      hasTrajectory,
      offsetTitle,
      onToggleOtherPositions,
      otherPositions.length,
      showOtherPositions,
      showTrajectory,
      sourceLabel,
    ]
  );

  return (
    <div ref={chartRootRef} className="bitlang-chart">
      <ChartCanvas
        key={drawingWorkspace.key}
        toolbarActions={toolbarActions}
        indicatorScope="position"
        candles={displayedCandles}
        symbol={symbol}
        interval={timeframe}
        pricePrecision={displayedPricePrecision}
        viewportContextKey={chartContextKey}
        themeMode={themeMode}
        systemMarkers={markers}
        tradePricePoints={pricePoints}
        trajectoryPoints={trajectoryPoints}
        focusRangeMs={focusRangeMs}
        focusRevision={focusRevision}
        onViewportAnchorChange={handleViewportAnchorChange}
        onCrosshairMove={setHoveredCandle}
        onLoadEarlier={loadEarlier}
        isLoadingEarlier={isLoadingEarlier}
        onLoadLater={loadLater}
        isLoadingLater={isLoadingLater}
        drawingWorkspace={drawingWorkspace}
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
            <button type="button" onClick={retryLoad} disabled={retrying}>
              重试
            </button>
          )}
        </div>
      )}
      {chartWarning && !chartError && (
        <div className="bitlang-chart-status warning">
          <span>{chartWarning}</span>
          {nativeExness && (
            <button type="button" onClick={retryLoad} disabled={retrying}>
              重试
            </button>
          )}
        </div>
      )}
    </div>
  );
});

function buildPositionEvents(positions: ReviewPosition[]): TradeMarkerEvent[] {
  const events: TradeMarkerEvent[] = [];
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
