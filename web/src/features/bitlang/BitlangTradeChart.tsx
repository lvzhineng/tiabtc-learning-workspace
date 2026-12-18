import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { mergeCandleWindow } from '@/chart/candle-retention';
import { formatPrice, pricePrecision } from '@/chart/chart-price';
import {
  createCandleEdgeLoadGuard,
  recordEarlierCandleLoad,
  recordLaterCandleLoad,
  resetCandleEdgeLoadGuard,
  shouldAttemptEarlierCandleLoad,
  shouldAttemptLaterCandleLoad,
} from '@/chart/candle-edge-load-guard';
import { formatChartTime } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import { useDrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import {
  bybitSymbol,
  formatNumber,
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
}) {
  const [hoveredCandle, setHoveredCandle] = useState<Candlestick | null>(null);
  const [loading, setLoading] = useState(true);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [isLoadingLater, setIsLoadingLater] = useState(false);
  const [loadedContextKey, setLoadedContextKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const chartRootRef = useRef<HTMLDivElement | null>(null);
  const failedEdgeRef = useRef<'main' | 'earlier' | 'later' | null>(null);
  const earlierRequestRef = useRef<AbortController | null>(null);
  const laterRequestRef = useRef<AbortController | null>(null);
  const edgeLoadGuardRef = useRef(createCandleEdgeLoadGuard());
  const contextKeyRef = useRef('');
  const entryTimeMs = tradeEntryMs(trade);
  const exitTimeMs = tradeExitMs(trade);
  const symbol = bybitSymbol(trade.instrument);
  const chartContextKey = `${symbol}:${timeframe}:${entryTimeMs}:${exitTimeMs}:${trade.id}`;
  const [candles, setCandles] = useState<Candlestick[]>(() => {
    const window = boundedTradeWindowMs(entryTimeMs, exitTimeMs, timeframe);
    const cached = sliceCachedCandleWindow(
      'bitlang',
      symbol,
      timeframe,
      window.fromMs,
      window.toMs
    );
    return cached?.candles ?? [];
  });
  const drawingWorkspace = useDrawingWorkspace(symbol, timeframe, 'bitlang', {
    tradeId: trade.id,
  });
  const contextReady = loadedContextKey === chartContextKey;
  const calibrationSamples = useMemo(() => [
    { timeMs: entryTimeMs, price: trade.entryPrice },
    { timeMs: exitTimeMs, price: trade.exitPrice },
  ], [entryTimeMs, exitTimeMs, trade.entryPrice, trade.exitPrice]);
  const loadMinutes = useCallback(async (start: number, end: number, signal: AbortSignal) =>
    (await fetchBitlangTradeCandles(symbol, '1', start, end, signal)).candles, [symbol]);
  const { displayedCandles, offsetTitle, offsetLabel } = useReferencePriceOffset(
    candles, contextReady, 'bitlang', trade.instrument, 'bybit', calibrationSamples, loadMinutes
  );

  const { copyingChart, exportingCard, copyChart, exportCard } = useChartExport(chartRootRef, themeMode, {
    symbol, timeframe: TIMEFRAME_DISPLAY_MAP[timeframe], source: 'Bybit' + offsetLabel,
  }, {
    title: `bit浪浪 ${symbol} 第 ${trade.sequence} 笔交易复盘`,
    details: [trade.direction, `开仓 ${formatChartTime(entryTimeMs, timeframe)}`, `平仓 ${formatChartTime(exitTimeMs, timeframe)}`],
    note: trade.note, tags: tagNames, sourceNote: trade.sourceNote,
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

    const window = boundedTradeWindowMs(entryTimeMs, exitTimeMs, timeframe);
    const cached = sliceCachedCandleWindow(
      'bitlang',
      symbol,
      timeframe,
      window.fromMs,
      window.toMs
    );
    if (cached?.candles.length) {
      setCandles(cached.candles);
      setLoadedContextKey(chartContextKey);
      setLoading(false);
    } else {
      setCandles([]);
      setLoadedContextKey('');
      setLoading(true);
    }

    fetchBitlangTradeCandles(
      symbol,
      timeframe,
      entryTimeMs,
      exitTimeMs,
      controller.signal
    )
      .then((batch) => {
        if (
          controller.signal.aborted ||
          contextKeyRef.current !== chartContextKey
        ) {
          return;
        }
        setCandles(batch.candles);
        setLoadedContextKey(chartContextKey);
        setWarning(batch.warning);
        setError(!batch.candles.length ? 'Bybit 未返回该时间范围的 K 线' : null);
      })
      .catch((cause) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === chartContextKey
        ) {
          failedEdgeRef.current = 'main';
          setError(cause instanceof Error ? cause.message : 'K 线加载失败');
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
  }, [chartContextKey, entryTimeMs, exitTimeMs, reloadToken, symbol, timeframe]);

  const loadEarlier = useCallback(() => {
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
    earlierRequestRef.current = controller;
    setIsLoadingEarlier(true);
    void fetchBitlangEarlierCandles(
      symbol,
      timeframe,
      earliestTimestamp,
      500,
      controller.signal
    )
      .then((batch) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === requestContextKey
        ) {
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
          setError(
            cause instanceof Error ? cause.message : '加载更早 K 线失败'
          );
        }
      })
      .finally(() => {
        if (earlierRequestRef.current === controller) {
          earlierRequestRef.current = null;
          setIsLoadingEarlier(false);
        }
      });
  }, [candles, isLoadingEarlier, loading, symbol, timeframe]);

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
    laterRequestRef.current = controller;
    setIsLoadingLater(true);
    void fetchBitlangLaterCandles(
      symbol,
      timeframe,
      latestTimestamp,
      500,
      controller.signal
    )
      .then((batch) => {
        if (
          !controller.signal.aborted &&
          contextKeyRef.current === requestContextKey
        ) {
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
          setError(
            cause instanceof Error ? cause.message : '加载更晚 K 线失败'
          );
        }
      })
      .finally(() => {
        if (laterRequestRef.current === controller) {
          laterRequestRef.current = null;
          setIsLoadingLater(false);
        }
      });
  }, [candles, isLoadingLater, loading, symbol, timeframe]);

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
  const toolbarActions = useMemo(
    () => (
      <div className="posrev-chart-controls posrev-chart-overlay-actions">
        {symbolTrades.length > 1 && (
          <button
            type="button"
            className={`posrev-copy-chart ${showOtherTrades ? 'active' : ''}`}
            onClick={onToggleOtherTrades}
            aria-pressed={showOtherTrades}
            title={`${showOtherTrades ? '隐藏' : '显示'} ${symbol} 的其他 ${symbolTrades.length - 1} 笔交易（不受列表筛选影响）`}
          >
            {showOtherTrades ? <Eye size={14} /> : <EyeOff size={14} />}
            <span>{showOtherTrades ? '隐藏其他交易' : '显示其他交易'}</span>
          </button>
        )}
        {hasCandles && !chartLoading && (
          <div className="posrev-venue-badge" title={offsetTitle}>{candleVenueLabel('bybit')}{offsetLabel}</div>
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
      chartLoading,
      copyChart,
      copyingChart,
      exportCard,
      exportingCard,
      hasCandles,
      offsetLabel,
      offsetTitle,
      onToggleOtherTrades,
      showOtherTrades,
      symbol,
      symbolTrades.length,
    ]
  );

  return (
    <div ref={chartRootRef} className="bitlang-chart">
      <ChartCanvas
        key={drawingWorkspace.key}
        toolbarActions={toolbarActions}
        indicatorScope="bitlang"
        candles={displayedCandles}
        symbol={symbol}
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
      {hoveredCandle && (
        <div className="bitlang-candle-readout">
          <span>{formatChartTime(hoveredCandle.timestampMs, timeframe)}</span>
          <span>开 {formatPrice(hoveredCandle.open, displayedPricePrecision)}</span>
          <span>高 {formatPrice(hoveredCandle.high, displayedPricePrecision)}</span>
          <span>低 {formatPrice(hoveredCandle.low, displayedPricePrecision)}</span>
          <span>收 {formatPrice(hoveredCandle.close, displayedPricePrecision)}</span>
          <span>量 {formatNumber(hoveredCandle.volume)}</span>
        </div>
      )}
      {((chartLoading && displayedCandles.length === 0) || chartError) && (
        <div className={`bitlang-chart-status ${chartError ? 'error' : ''}`}>
          {chartLoading && displayedCandles.length === 0 && (
            <RefreshCw size={17} className="spin" />
          )}
          <span>{chartError || `正在加载 ${symbol} K 线...`}</span>
          {chartError && (
            <button type="button" onClick={retryLoad}>
              重试
            </button>
          )}
        </div>
      )}
      {chartWarning && !chartError && (
        <div className="bitlang-chart-status warning">{chartWarning}</div>
      )}
      {chartLoading && displayedCandles.length > 0 && (
        <div className="bitlang-venue-badge bitlang-refreshing">更新中</div>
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
