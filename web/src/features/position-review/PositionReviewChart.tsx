import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Copy, Eye, EyeOff, GitCommit, RefreshCw } from 'lucide-react';
import { buildTradeMarkers, type TradeMarkerEvent } from '@/chart/system-marker';
import {
  fetchPositionEarlierCandles,
  fetchPositionLaterCandles,
  fetchPositionReviewCandles,
} from '@/api/position-review-api';
import { ChartCanvas, findNearestCandle } from '@/chart/ChartCanvas';
import { useChartExport } from '@/chart/useChartExport';
import { lowerBoundCandle } from '@/chart/candle-retention';
import { useTradeChartWindow } from '@/chart/useTradeChartWindow';
import { formatPrice, pricePrecision } from '@/chart/chart-price';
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
  toolbarStart,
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
  toolbarStart?: ReactNode;
}) {
  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  const chartRootRef = useRef<HTMLDivElement | null>(null);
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

  const handleContextReset = useCallback(() => {
    setHoveredCandle(null);
  }, []);

  const {
    candles,
    candleVenue,
    contextReady,
    chartLoading,
    isLoadingEarlier,
    isLoadingLater,
    retrying,
    error: chartError,
    warning: chartWarning,
    loadEarlier,
    loadLater,
    retryLoad,
  } = useTradeChartWindow({
    contextKey: chartContextKey,
    timeframe,
    initialVenue: candleScope,
    fetchMain: (signal, retry) =>
      fetchPositionReviewCandles(
        symbol,
        timeframe,
        entryTimeMs,
        closedExitTimeMs ?? Date.now(),
        signal,
        position.venue,
        exnessMarketKey,
        retry
      ),
    fetchEarlier: (beforeMs, signal, retry, activeVenue) =>
      fetchPositionEarlierCandles(
        symbol,
        timeframe,
        beforeMs,
        500,
        signal,
        activeVenue === 'bybit' ? 'bybit' : position.venue,
        exnessMarketKey,
        retry
      ),
    fetchLater: (afterMs, signal, retry, activeVenue) =>
      fetchPositionLaterCandles(
        symbol,
        timeframe,
        afterMs,
        500,
        signal,
        activeVenue === 'bybit' ? 'bybit' : position.venue,
        exnessMarketKey,
        retry
      ),
    validateMainBatch: (batch) => {
      const entryIndex = lowerBoundCandle(batch.candles, entryTimeMs + 1) - 1;
      const entryCandle = batch.candles[entryIndex];
      const entryCovered =
        entryCandle != null &&
        entryTimeMs < entryCandle.timestampMs + timeframeMs(timeframe);
      const missingTradeWindow =
        position.venue === 'exness' && !entryCovered && Boolean(batch.warning);
      // An old cached padding window must not masquerade as this trade's chart.
      return {
        candles: missingTradeWindow ? EMPTY_CANDLES : batch.candles,
        warning: batch.warning,
        error: missingTradeWindow
          ? `尚未取得这笔交易开仓时段的 K 线。${batch.warning}`
          : !batch.candles.length
            ? '未返回该时间范围的 K 线'
            : null,
      };
    },
    enforceConsistentVenue: true,
    blockEdgeAutoRetryOnIssue: (venue) => venue.startsWith('exness:'),
    onContextReset: handleContextReset,
  });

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

  const nativeExness = candleVenue.startsWith('exness:');
  const showVolume = !isCfdPosition(position);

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
  const displayCandle =
    hoveredCandle ??
    (displayedCandles.length
      ? displayedCandles[displayedCandles.length - 1]
      : null);

  const readoutOverlay = useMemo(() => {
    if (!displayCandle) return null;
    const toneClass =
      displayCandle.close >= displayCandle.open ? 'is-up' : 'is-down';
    return (
      <div className="bitlang-candle-readout">
        <span className="bitlang-candle-readout-time">
          {formatChartTime(displayCandle.timestampMs, timeframe)}
        </span>
        <span className="bitlang-candle-readout-item">
          <em className="bitlang-candle-readout-key">开</em>
          <strong className={toneClass}>
            {formatPrice(displayCandle.open, displayedPricePrecision)}
          </strong>
        </span>
        <span className="bitlang-candle-readout-item">
          <em className="bitlang-candle-readout-key">高</em>
          <strong className={toneClass}>
            {formatPrice(displayCandle.high, displayedPricePrecision)}
          </strong>
        </span>
        <span className="bitlang-candle-readout-item">
          <em className="bitlang-candle-readout-key">低</em>
          <strong className={toneClass}>
            {formatPrice(displayCandle.low, displayedPricePrecision)}
          </strong>
        </span>
        <span className="bitlang-candle-readout-item">
          <em className="bitlang-candle-readout-key">收</em>
          <strong className={toneClass}>
            {formatPrice(displayCandle.close, displayedPricePrecision)}
          </strong>
        </span>
        {showVolume && (
          <span className="bitlang-candle-readout-item">
            <em className="bitlang-candle-readout-key">量</em>
            <span>{formatNumber(displayCandle.volume)}</span>
          </span>
        )}
      </div>
    );
  }, [displayCandle, displayedPricePrecision, showVolume, timeframe]);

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
        toolbarStart={toolbarStart}
        toolbarActions={toolbarActions}
        readoutOverlay={readoutOverlay}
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
        showVolume={showVolume}
        sessionBands={sessionBands}
        showWeekendBands={showWeekendBands}
      />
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
