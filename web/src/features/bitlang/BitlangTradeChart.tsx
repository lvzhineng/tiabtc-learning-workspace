import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { buildTradeMarkers, type TradeMarkerEvent } from '@/chart/system-marker';
import {
  fetchBitlangEarlierCandles,
  fetchBitlangLaterCandles,
  fetchBitlangTradeCandles,
} from '@/api/market-api';
import {
  boundedTradeWindowMs,
  candleVenueLabel,
  clipTradeFocusRange,
  sliceCachedCandleWindow,
} from '@/api/candle-window-cache';
import { ChartCanvas } from '@/chart/ChartCanvas';
import { useChartExport } from '@/chart/useChartExport';
import { useReferencePriceOffset } from '@/chart/useReferencePriceOffset';
import { useTradeChartWindow } from '@/chart/useTradeChartWindow';
import { formatPrice, pricePrecision } from '@/chart/chart-price';
import { formatChartTime } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import { useDrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import {
  bybitChartMarket,
  bybitSymbol,
  formatNumber,
  scaleCandlesForDisplay,
  tradeEntryMs,
  tradeExitMs,
} from './bitlang-format';
import type { AnnotatedBitlangTrade, BitlangTrade } from './bitlang-types';

export const BitlangTradeChart = memo(function BitlangTradeChart({
  trade,
  symbolTrades,
  showOtherTrades,
  onToggleOtherTrades,
  timeframe,
  themeMode,
  focusRevision,
  sessionBands,
  showWeekendBands,
  tagNames,
  toolbarStart,
}: {
  trade: AnnotatedBitlangTrade;
  symbolTrades: BitlangTrade[];
  showOtherTrades: boolean;
  onToggleOtherTrades: () => void;
  timeframe: ReviewTimeframe;
  themeMode: 'dark' | 'light';
  focusRevision: number;
  sessionBands: TradingSession[];
  showWeekendBands: boolean;
  tagNames: string[];
  toolbarStart?: ReactNode;
}) {
  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  const chartRootRef = useRef<HTMLDivElement | null>(null);
  const entryTimeMs = tradeEntryMs(trade);
  const exitTimeMs = tradeExitMs(trade);
  const displaySymbol = bybitSymbol(trade.instrument);
  const chartMarket = bybitChartMarket(trade.instrument);
  const { symbol: marketSymbol, priceDivisor } = chartMarket;
  const chartContextKey = `${marketSymbol}:${timeframe}:${entryTimeMs}:${exitTimeMs}:${trade.id}`;
  const aliasLabel = chartMarket.aliased
    ? priceDivisor > 1
      ? `（${marketSymbol} ÷ ${priceDivisor}）`
      : `（${marketSymbol}）`
    : '';

  const handleContextReset = useCallback(() => {
    setHoveredCandle(null);
  }, []);

  const {
    candles,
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
    initialVenue: 'bybit',
    getInitialCache: () => {
      const window = boundedTradeWindowMs(entryTimeMs, exitTimeMs, timeframe);
      const cached = sliceCachedCandleWindow(
        'bitlang',
        marketSymbol,
        timeframe,
        window.fromMs,
        window.toMs
      );
      return cached
        ? {
            candles: cached.candles,
            venue: cached.venue,
            truncated: window.truncated,
          }
        : null;
    },
    fetchMain: (signal) =>
      fetchBitlangTradeCandles(marketSymbol, timeframe, entryTimeMs, exitTimeMs, signal),
    fetchEarlier: (beforeMs, signal) =>
      fetchBitlangEarlierCandles(marketSymbol, timeframe, beforeMs, 500, signal),
    fetchLater: (afterMs, signal) =>
      fetchBitlangLaterCandles(marketSymbol, timeframe, afterMs, 500, signal),
    emptyErrorMessage: 'Bybit 未返回该时间范围的 K 线',
    mainErrorMessage: 'K 线加载失败',
    onContextReset: handleContextReset,
  });

  const drawingWorkspace = useDrawingWorkspace(displaySymbol, timeframe, 'bitlang', {
    tradeId: trade.id,
  });
  const scaledCandles = useMemo(
    () => scaleCandlesForDisplay(candles, priceDivisor),
    [candles, priceDivisor]
  );
  const calibrationSamples = useMemo(() => [
    { timeMs: entryTimeMs, price: trade.entryPrice },
    { timeMs: exitTimeMs, price: trade.exitPrice },
  ], [entryTimeMs, exitTimeMs, trade.entryPrice, trade.exitPrice]);
  const loadMinutes = useCallback(async (start: number, end: number, signal: AbortSignal) =>
    scaleCandlesForDisplay(
      (await fetchBitlangTradeCandles(marketSymbol, '1', start, end, signal)).candles,
      priceDivisor
    ), [marketSymbol, priceDivisor]);
  const { displayedCandles, offsetTitle, offsetLabel } = useReferencePriceOffset(
    scaledCandles, contextReady, 'bitlang', trade.instrument, 'bybit', calibrationSamples, loadMinutes
  );

  const { copyingChart, exportingCard, copyChart, exportCard } = useChartExport(chartRootRef, themeMode, {
    symbol: displaySymbol, timeframe: TIMEFRAME_DISPLAY_MAP[timeframe], source: 'Bybit' + aliasLabel + offsetLabel,
  }, {
    title: `bit浪浪 ${displaySymbol} 第 ${trade.sequence} 笔交易复盘`,
    details: [trade.direction, `开仓 ${formatChartTime(entryTimeMs, timeframe)}`, `平仓 ${formatChartTime(exitTimeMs, timeframe)}`],
    note: trade.note, tags: tagNames, sourceNote: trade.sourceNote,
  });

  const displayedPricePrecision = useMemo(() => {
    function* values() {
      for (const candle of displayedCandles) {
        yield candle.open;
        yield candle.high;
        yield candle.low;
        yield candle.close;
      }
      yield trade.entryPrice;
      yield trade.exitPrice;
    }
    return pricePrecision(values());
  }, [displayedCandles, trade.entryPrice, trade.exitPrice]);
  const [showOtherLabels, setShowOtherLabels] = useState(false);
  const events = useMemo(() => buildBitlangEvents(showOtherTrades ? symbolTrades : [trade]),
    [showOtherTrades, symbolTrades, trade]);
  const { markers, pricePoints } = useMemo(
    () => buildTradeMarkers(
      events,
      new Set([trade.id]), false, timeframe, displayedCandles, displayedPricePrecision, showOtherLabels
    ),
    [events, trade.id, timeframe, displayedCandles, displayedPricePrecision, showOtherLabels]
  );

  const focusRangeMs = useMemo(
    () =>
      contextReady && displayedCandles.length > 0
        ? clipTradeFocusRange(entryTimeMs, exitTimeMs, displayedCandles, timeframe)
        : null,
    [contextReady, displayedCandles, entryTimeMs, exitTimeMs, timeframe]
  );

  const handleViewportAnchorChange = useCallback((_: number, visibleSpan: number) => {
    const zoomed = visibleSpan <= 35;
    setShowOtherLabels((prev) => (prev === zoomed ? prev : zoomed));
  }, []);

  const hasCandles = displayedCandles.length > 0;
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
        <span className="bitlang-candle-readout-item">
          <em className="bitlang-candle-readout-key">量</em>
          <span>{formatNumber(displayCandle.volume)}</span>
        </span>
      </div>
    );
  }, [displayCandle, displayedPricePrecision, timeframe]);

  const toolbarActions = useMemo(
    () => (
      <div className="posrev-chart-controls posrev-chart-overlay-actions">
        {symbolTrades.length > 1 && (
          <button
            type="button"
            className={`posrev-copy-chart ${showOtherTrades ? 'active' : ''}`}
            onClick={onToggleOtherTrades}
            aria-pressed={showOtherTrades}
            title={`${showOtherTrades ? '隐藏' : '显示'} ${displaySymbol} 的其他 ${symbolTrades.length - 1} 笔交易（不受列表筛选影响）`}
          >
            {showOtherTrades ? <Eye size={14} /> : <EyeOff size={14} />}
            <span>{showOtherTrades ? '隐藏其他交易' : '显示其他交易'}</span>
          </button>
        )}
        {chartLoading && hasCandles ? (
          <div className="posrev-venue-badge posrev-refreshing">更新中</div>
        ) : hasCandles ? (
          <div className="posrev-venue-badge" title={offsetTitle}>
            {candleVenueLabel('bybit')}{aliasLabel}{offsetLabel}
          </div>
        ) : null}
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
      aliasLabel,
      chartLoading,
      copyChart,
      copyingChart,
      displaySymbol,
      exportCard,
      exportingCard,
      hasCandles,
      offsetLabel,
      offsetTitle,
      onToggleOtherTrades,
      showOtherTrades,
      symbolTrades.length,
    ]
  );

  return (
    <div ref={chartRootRef} className="bitlang-chart">
      <ChartCanvas
        key={drawingWorkspace.key}
        toolbarStart={toolbarStart}
        toolbarActions={toolbarActions}
        readoutOverlay={readoutOverlay}
        indicatorScope="bitlang"
        candles={displayedCandles}
        symbol={displaySymbol}
        interval={timeframe}
        pricePrecision={displayedPricePrecision}
        viewportContextKey={chartContextKey}
        themeMode={themeMode}
        systemMarkers={markers}
        tradePricePoints={pricePoints}
        onViewportAnchorChange={handleViewportAnchorChange}
        focusRangeMs={focusRangeMs}
        focusRevision={focusRevision}
        onCrosshairMove={setHoveredCandle}
        onLoadEarlier={loadEarlier}
        isLoadingEarlier={isLoadingEarlier}
        onLoadLater={loadLater}
        isLoadingLater={isLoadingLater}
        drawingWorkspace={drawingWorkspace}
        showVolume
        sessionBands={sessionBands}
        showWeekendBands={showWeekendBands}
      />
      {((chartLoading && displayedCandles.length === 0) || chartError) && (
        <div className={`bitlang-chart-status ${chartError ? 'error' : ''}`}>
          {chartLoading && displayedCandles.length === 0 && (
            <RefreshCw size={17} className="spin" />
          )}
          <span>{chartError || `正在加载 ${marketSymbol} K 线...`}</span>
          {chartError && (
            <button type="button" onClick={retryLoad} disabled={retrying}>
              重试
            </button>
          )}
        </div>
      )}
      {chartWarning && !chartError && (
        <div className="bitlang-chart-status warning">{chartWarning}</div>
      )}
    </div>
  );
});

function buildBitlangEvents(trades: BitlangTrade[]): TradeMarkerEvent[] {
  const events: TradeMarkerEvent[] = [];
  for (const trade of trades) {
    const isLong = trade.direction === '多';
    const entry = tradeEntryMs(trade);
    const exit = tradeExitMs(trade);
    if (Number.isFinite(entry)) events.push({
      key: trade.id, timeMs: entry, price: trade.entryPrice, side: isLong ? 'buy' : 'sell',
      label: '开', shortLabel: '开',
    });
    if (Number.isFinite(exit)) events.push({
      key: trade.id, timeMs: exit, price: trade.exitPrice, side: isLong ? 'sell' : 'buy',
      label: '平', shortLabel: '平', color: trade.profit >= 0 ? '#089981' : '#f23645',
    });
  }
  return events.sort((a, b) => a.timeMs - b.timeMs);
}
