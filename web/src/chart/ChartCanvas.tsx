import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChartView, toBar, type LogicalRange } from './chart-view';
import type { SystemMarker } from './system-marker';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { TIMEFRAME_SECONDS_MAP } from '@/domain/timeframe';
import {
  shouldLoadEarlierByLogicalRange,
  shouldLoadLaterByLogicalRange,
} from './chart-autoload';
import { coordinateToChartTimestampMs } from './chart-time';
import type {
  DrawingToolState,
} from '@/features/drawings/drawing-types';
import { TradePlanOverlay, type ChartEntryMarker, type ChartExitMarker } from '@/features/drawings/ChartDrawingOverlay';
import { CandleCountdownOverlay } from '@/chart/CandleCountdownOverlay';
import { candlePriceFormat } from './chart-price';
import { lowerBoundCandle, preserveCandleViewport } from './candle-retention';
import type { ChartPriceLevel, TradePricePoint, ReviewOverlay } from './TradePricePrimitive';
import { createPortal } from 'react-dom';
import { useNativeDrawings } from './native-drawings';
import type { DrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import type { IndicatorScope } from './ema-preferences';
import { previousDayLevels } from './PreviousDayRangePrimitive';
import { QuickDrawingBar } from './QuickDrawingBar';
import type {
  SimChartInteraction,
  SimQuickOrderConfig,
} from '@/features/sim-trading/sim-types';
import { SimPositionOverlay } from './SimPositionOverlay';
import { SimPriceAxisMenu } from './SimPriceAxisMenu';
import { readLocalUiState, storedBoolean, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import '@/styles/chart-canvas.css';

export type { SimChartInteraction, SimQuickOrderConfig };

interface ChartCanvasProps {
  toolbarStart?: React.ReactNode;
  toolbarLeft?: React.ReactNode;
  toolbarActions?: React.ReactNode;
  readoutOverlay?: React.ReactNode;
  candles: Candlestick[];
  symbol: string;
  pricePrecision?: number;
  interval: ReviewTimeframe;
  viewportContextKey?: string;
  isLogScale?: boolean;
  themeMode?: 'dark' | 'light';
  focusTimeMs?: number | null;
  focusRangeMs?: { from: number; to: number } | null;
  focusRevision?: number;
  focusAnchorRatio?: number;
  initialVisibleSpan?: number;
  systemMarkers?: SystemMarker[];
  reviewOverlay?: ReviewOverlay;
  tradePricePoints?: TradePricePoint[];
  simLevels?: ChartPriceLevel[];
  simMarkers?: SystemMarker[];
  simPricePoints?: TradePricePoint[];
  simInteraction?: SimChartInteraction | null;
  onCrosshairMove?: (candle: Candlestick | null) => void;
  onDoubleClickTime?: (timestampMs: number) => void;
  onViewportAnchorChange?: (
    timestampMs: number,
    visibleSpan: number
  ) => void;
  onLoadEarlier?: () => void;
  isLoadingEarlier?: boolean;
  onLoadLater?: () => void;

  isLoadingLater?: boolean;
  drawingWorkspace?: DrawingWorkspace;
  referenceDrawings?: DrawingToolState[];
  entryMarker?: ChartEntryMarker;
  exitMarkers?: ChartExitMarker[];
  showVolume?: boolean;
  /** Reference Asia/Europe/US equity sessions with automatic DST. */
  sessionBands?: TradingSession[];
  /** Warm vertical bands for the weekend in America/New_York. */
  showWeekendBands?: boolean;
  /** Optional connecting line series for position fills trajectory. */
  trajectoryPoints?: { time: number; value: number }[] | null;
  /** Replay-time duration remaining until the current candle closes. */
  candleCountdownMs?: number | null;
  indicatorScope?: IndicatorScope;
  barCountSession?: { fromMs: number; toMs: number };
  /** Known-history bounds only; callers must exclude unrevealed replay bars. */
  fixedPriceRange?: { minValue: number; maxValue: number };
  previousDayCandles?: Candlestick[];
}

function findNearestCandleIndex(
  candles: Candlestick[],
  targetTimeMs: number
): number {
  if (candles.length === 0) return -1;
  let low = 0;
  let high = candles.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle].timestampMs < targetTimeMs) low = middle + 1;
    else high = middle;
  }
  const right = candles[low];
  const left = low > 0 ? candles[low - 1] : null;
  return left &&
    Math.abs(left.timestampMs - targetTimeMs) <=
      Math.abs(right.timestampMs - targetTimeMs)
    ? low - 1
    : low;
}

export function findNearestCandle(
  candles: Candlestick[],
  targetTimeMs: number
): Candlestick | null {
  const index = findNearestCandleIndex(candles, targetTimeMs);
  return index >= 0 ? candles[index] : null;
}

function candlesEqual(
  left: Candlestick | undefined,
  right: Candlestick | undefined
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.timestampMs === right.timestampMs &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}
/** Place the focus bar near 80% of the viewport, leaving ~20% room on the right. */
const FOCUS_VIEWPORT_RATIO = 0.8;
const EDGE_LOAD_DEBOUNCE_MS = 100;
const CROSSHAIR_NOTIFY_INTERVAL_MS = 32;
const MAX_INCREMENTAL_APPEND_BARS = 8;

function clampVisibleSpan(span: number): number {
  if (!Number.isFinite(span) || span < 10) return 120;
  return Math.min(200, Math.max(30, span));
}

function logicalRangeForFocus(
  focusIndex: number,
  visibleSpan: number,
  anchorRatio = FOCUS_VIEWPORT_RATIO
): { from: number; to: number } {
  const span = clampVisibleSpan(visibleSpan);
  const ratio = Math.min(0.95, Math.max(0.05, anchorRatio));
  return {
    from: focusIndex - span * ratio,
    to: focusIndex + span * (1 - ratio),
  };
}

export const ChartCanvas = memo(function ChartCanvas({
  toolbarStart,
  toolbarLeft,
  toolbarActions,
  readoutOverlay,
  candles,
  symbol,
  pricePrecision,
  interval,
  viewportContextKey = '',
  isLogScale = false,
  themeMode = 'dark',
  focusTimeMs = null,
  focusRangeMs = null,
  focusRevision = 0,
  focusAnchorRatio = FOCUS_VIEWPORT_RATIO,
  initialVisibleSpan = 120,
  systemMarkers,
  reviewOverlay,
  tradePricePoints,
  simLevels,
  simMarkers,
  simPricePoints,
  simInteraction,
  onCrosshairMove,
  onDoubleClickTime,
  onViewportAnchorChange,
  onLoadEarlier,
  isLoadingEarlier = false,
  onLoadLater,
  isLoadingLater = false,
  drawingWorkspace,
  referenceDrawings,
  entryMarker,
  exitMarkers,
  showVolume = false,
  sessionBands = [],
  showWeekendBands = false,
  trajectoryPoints = null,
  candleCountdownMs = null,
  indicatorScope = 'perpetual',
  barCountSession,
  fixedPriceRange,
  previousDayCandles,
}: ChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ChartView | null>(null);
  const referencePrices = referenceDrawings?.map((drawing) => drawing.points[0].price) ?? [];
  for (const exit of exitMarkers ?? []) referencePrices.push(exit.price);
  const referenceMin = referencePrices.length ? Math.min(...referencePrices) : undefined;
  const referenceMax = referencePrices.length ? Math.max(...referencePrices) : undefined;
  const prevBarsCountRef = useRef<number>(0);
  const prevFirstTimestampRef = useRef<number | null>(null);
  const prevLastTimestampRef = useRef<number | null>(null);
  const prevCandlesRef = useRef<Candlestick[]>([]);
  const prevSeriesKeyRef = useRef<string>('');
  const prevFocusRevisionRef = useRef(focusRevision);
  const pendingViewportResetRef = useRef(false);
  const switchViewRef = useRef<{ time: number; ratio: number; span: number } | null>(null);
  const rangeBeforeDataUpdateRef = useRef<LogicalRange | null>(null);
  const lastVisibleSpanRef = useRef(clampVisibleSpan(initialVisibleSpan));
  const isFetchingEarlierRef = useRef<boolean>(isLoadingEarlier);
  const isFetchingLaterRef = useRef<boolean>(isLoadingLater);
  const candlesRef = useRef<Candlestick[]>(candles);
  const onCrosshairMoveRef = useRef(onCrosshairMove);
  const onLoadEarlierRef = useRef(onLoadEarlier);
  const onLoadLaterRef = useRef(onLoadLater);
  const onDoubleClickTimeRef = useRef(onDoubleClickTime);
  const onViewportAnchorChangeRef = useRef(onViewportAnchorChange);
  const simInteractionRef = useRef(simInteraction);
  const priceAxisMenuSeqRef = useRef(0);
  const intervalRef = useRef(interval);
  const lastAppliedFocusKeyRef = useRef<string | null>(null);
  const lastNotifiedViewportAnchorRef = useRef<number | null>(null);
  const lastNotifiedViewportSpanRef = useRef<number | null>(null);
  const focusTimeMsRef = useRef(focusTimeMs);
  const focusRangeMsRef = useRef(focusRangeMs);
  const [chartReady, setChartReady] = useState(false);
  const [priceAxisMenu, setPriceAxisMenu] = useState<{
    price: number;
    anchorX: number;
    anchorY: number;
    rev: number;
  } | null>(null);
  const [quickBarShown, setQuickBarShown] = useState<boolean>(() =>
    storedBoolean(readLocalUiState('tiabtc-drawing-quickbar-v1').shown, true)
  );
  const quickBarBtnRef = useRef<{ setActive: (on: boolean) => void; remove: () => void } | null>(null);
  useNativeDrawings(chartReady ? chartRef.current?.engine : undefined, drawingWorkspace, symbol, interval);
  useEffect(() => {
    if (!chartReady || !chartRef.current) return;
    const enabled = drawingWorkspace?.ready ?? true;
    chartRef.current.widget.setFeatures({ sidebar: enabled, 'menu.chart.drawings': enabled });
    chartRef.current.engine.setFeatures({ drawings: enabled });
  }, [chartReady, drawingWorkspace?.ready]);

  useEffect(() => {
    isFetchingEarlierRef.current = isLoadingEarlier;
  }, [isLoadingEarlier]);

  focusTimeMsRef.current = focusTimeMs;
  focusRangeMsRef.current = focusRangeMs;
  simInteractionRef.current = simInteraction;

  const hasQuickOrder = Boolean(simInteraction?.quickOrder);
  const handleClosePriceAxisMenu = useCallback(() => {
    setPriceAxisMenu(null);
  }, []);

  useEffect(() => {
    if (!chartReady || !chartRef.current) return;
    chartRef.current.setPriceAxisAddButton(hasQuickOrder);
    if (!hasQuickOrder) {
      setPriceAxisMenu(null);
    }
  }, [chartReady, hasQuickOrder]);

  useEffect(() => {
    setPriceAxisMenu(null);
  }, [symbol, interval, viewportContextKey]);

  useEffect(() => {
    isFetchingLaterRef.current = isLoadingLater;
  }, [isLoadingLater]);

  useEffect(() => {
    candlesRef.current = candles;
  }, [candles]);

  useEffect(() => {
    onCrosshairMoveRef.current = onCrosshairMove;
  }, [onCrosshairMove]);

  useEffect(() => {
    onLoadEarlierRef.current = onLoadEarlier;
  }, [onLoadEarlier]);

  useEffect(() => {
    onLoadLaterRef.current = onLoadLater;
  }, [onLoadLater]);

  useEffect(() => {
    onDoubleClickTimeRef.current = onDoubleClickTime;
  }, [onDoubleClickTime]);

  useEffect(() => {
    onViewportAnchorChangeRef.current = onViewportAnchorChange;
  }, [onViewportAnchorChange]);

  useEffect(() => {
    intervalRef.current = interval;
  }, [interval]);

  // Chart initialization & lifecycle
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = new ChartView(container, symbol, intervalRef.current, themeMode, indicatorScope, showVolume);
    const plot = chart.plot;
    chartRef.current = chart;
    prevSeriesKeyRef.current = '';
    const quickBarToggle = chart.widget.addSidebarButton({
      id: 'quick-drawings',
      label: '快捷画图工具栏',
      icon: 'star',
      toggle: true,
      onClick: () => {
        setQuickBarShown((current) => {
          const next = !current;
          const prev = readLocalUiState('tiabtc-drawing-quickbar-v1');
          writeLocalUiState('tiabtc-drawing-quickbar-v1', { ...prev, shown: next });
          return next;
        });
      },
    });
    quickBarBtnRef.current = quickBarToggle;
    setChartReady(true);

    let pendingCrosshairCandle: Candlestick | null = null;
    let crosshairNotifyTimer: number | null = null;
    let lastNotifiedCrosshairTimeMs: number | null | undefined = undefined;
    const scheduleCrosshairNotification = (candle: Candlestick | null) => {
      pendingCrosshairCandle = candle;
      if (crosshairNotifyTimer !== null) return;
      crosshairNotifyTimer = window.setTimeout(() => {
        crosshairNotifyTimer = null;
        const nextCandle = pendingCrosshairCandle;
        const nextTimeMs = nextCandle?.timestampMs ?? null;
        if (nextTimeMs === lastNotifiedCrosshairTimeMs) return;
        lastNotifiedCrosshairTimeMs = nextTimeMs;
        onCrosshairMoveRef.current?.(nextCandle);
      }, CROSSHAIR_NOTIFY_INTERVAL_MS);
    };

    chart.engine.on('crosshairMove', ({ payload }) => {
      const time = payload.bar?.time;
      const found = time == null ? null : findNearestCandle(candlesRef.current, time);
      scheduleCrosshairNotification(found?.timestampMs === time ? found : null);
    });
    chart.engine.on('crosshairLeave', () => scheduleCrosshairNotification(null));
    chart.engine.on('priceAxisAdd', ({ payload }) => {
      const interaction = simInteractionRef.current;
      if (!interaction?.quickOrder) return;
      const rawPrice = chart.coordinateToPrice(payload.y);
      const basePrice =
        rawPrice !== null && Number.isFinite(rawPrice) && rawPrice > 0
          ? rawPrice
          : payload.price;
      if (!Number.isFinite(basePrice) || basePrice <= 0) return;
      priceAxisMenuSeqRef.current += 1;
      setPriceAxisMenu({
        price: basePrice,
        anchorX: payload.x,
        anchorY: payload.y,
        rev: priceAxisMenuSeqRef.current,
      });
    });

    let pendingBoundaryRange: LogicalRange | null = null;
    let boundaryLoadTimer: number | null = null;
    const flushBoundaryLoad = () => {
      boundaryLoadTimer = null;
      const logicalRange = pendingBoundaryRange;
      pendingBoundaryRange = null;
      if (
        onLoadEarlierRef.current &&
        !isFetchingEarlierRef.current &&
        shouldLoadEarlierByLogicalRange(logicalRange, 40)
      ) {
        onLoadEarlierRef.current();
      }
      if (
        onLoadLaterRef.current &&
        !isFetchingLaterRef.current &&
        shouldLoadLaterByLogicalRange(
          logicalRange,
          candlesRef.current.length,
          40
        )
      ) {
        onLoadLaterRef.current();
      }
    };
    const scheduleBoundaryLoad = (logicalRange: LogicalRange | null) => {
      pendingBoundaryRange = logicalRange;
      if (boundaryLoadTimer !== null) {
        window.clearTimeout(boundaryLoadTimer);
      }
      boundaryLoadTimer = window.setTimeout(
        flushBoundaryLoad,
        EDGE_LOAD_DEBOUNCE_MS
      );
    };

    // Persist the anchor immediately, but wait until pan/zoom settles before
    // starting an edge request so network/data work does not compete with drag.
    chart.onNavigate = (logicalRange, programmed) => {
      if (logicalRange) {
        const visibleSpan = logicalRange.to - logicalRange.from;
        const currentCandles = candlesRef.current;
        if (
          Number.isFinite(visibleSpan) &&
          visibleSpan > 0 &&
          currentCandles.length > 0
        ) {
          const normalizedVisibleSpan = clampVisibleSpan(visibleSpan);
          lastVisibleSpanRef.current = normalizedVisibleSpan;
          const anchorIndex = Math.min(
            currentCandles.length - 1,
            Math.max(
              0,
              Math.round(
                logicalRange.from + visibleSpan * FOCUS_VIEWPORT_RATIO
              )
            )
          );
          const anchorTimeMs = currentCandles[anchorIndex]?.timestampMs;
          if (
            anchorTimeMs !== undefined &&
            (anchorTimeMs !== lastNotifiedViewportAnchorRef.current ||
              normalizedVisibleSpan !== lastNotifiedViewportSpanRef.current)
          ) {
            lastNotifiedViewportAnchorRef.current = anchorTimeMs;
            lastNotifiedViewportSpanRef.current = normalizedVisibleSpan;
            onViewportAnchorChangeRef.current?.(
              anchorTimeMs,
              normalizedVisibleSpan
            );
          }
        }
      }
      if (!programmed) scheduleBoundaryLoad(logicalRange);
    };
    const handleDoubleClick = (event: MouseEvent) => {
      if (chart.engine.getDrawingTool() || chart.engine.getSelectedDrawingId() ||
          (event.target instanceof Element && event.target.closest('button,input,textarea,select,[contenteditable],.tcw-indicator-legend,.tcw-ind-legend,.chart-readout-bar,.free-replay-floating,.quick-drawing-bar,.sim-overlay-interactive,.sim-price-axis-menu'))) return;
      const containerBounds = plot.getBoundingClientRect();
      const y = event.clientY - containerBounds.top;
      if (y < 0 || y >= chart.paneSize().height) return;
      const chartCoordinateX = event.clientX - containerBounds.left;
      // The price scale is rendered inside the chart container, but it is not
      // a time-axis surface.  In particular, its double-click auto-scale
      // gesture must not be interpreted as a double-click on the right-side
      // whitespace used for replay positioning.
      const rightEdgeLimit = simInteractionRef.current?.quickOrder
        ? Math.max(0, chart.width() - 20)
        : chart.width();
      if (chartCoordinateX < 0 || chartCoordinateX >= rightEdgeLimit) {
        return;
      }

      const targetTimeMs = coordinateToChartTimestampMs(
        chart,
        chartCoordinateX,
        candlesRef.current[candlesRef.current.length - 1]?.timestampMs,
        intervalRef.current
      );
      if (targetTimeMs === null) return;

      const nearestCandle = findNearestCandle(
        candlesRef.current,
        targetTimeMs
      );
      if (nearestCandle) {
        event.preventDefault();
        event.stopPropagation();
        onDoubleClickTimeRef.current?.(targetTimeMs);
      }
    };
    // Run before TradeCanvas handles its own double-click gesture so
    // the clicked timestamp is resolved against the user's current viewport.
    plot.addEventListener('dblclick', handleDoubleClick, true);

    // Consume only the right-click that cancels a pending drawing. Clearing
    // the native tool drops its unfinished anchors without touching history.
    const cancelPendingDrawing = (event: MouseEvent) => {
      if (event.button !== 2 || !chart.engine.getDrawingTool()) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable]')) return;
      event.preventDefault();
      event.stopPropagation();
      chart.engine.setDrawingTool(null);
      chart.engine.requestRender();
    };
    plot.addEventListener('contextmenu', cancelPendingDrawing, true);

    // ResizeObserver
    const resizeObserver = new ResizeObserver((entries) => {
      if (!entries.length || !entries[0].contentRect) return;
      const { width, height } = entries[0].contentRect;
      if (width <= 0 || height <= 0) return;
      chart.engine.resize();
    });
    resizeObserver.observe(plot);

    return () => {
      plot.removeEventListener('dblclick', handleDoubleClick, true);
      plot.removeEventListener('contextmenu', cancelPendingDrawing, true);
      if (boundaryLoadTimer !== null) window.clearTimeout(boundaryLoadTimer);
      if (crosshairNotifyTimer !== null) window.clearTimeout(crosshairNotifyTimer);
      resizeObserver.disconnect();
      quickBarBtnRef.current?.remove();
      quickBarBtnRef.current = null;
      setChartReady(false);
      chart.destroy();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    quickBarBtnRef.current?.setActive(quickBarShown);
  }, [chartReady, quickBarShown]);

  useEffect(() => { chartRef.current?.setTheme(themeMode); }, [themeMode]);
  useEffect(() => { chartRef.current?.widget.setSettings({ logScale: isLogScale, scaleMode: isLogScale ? 'logarithmic' : 'regular' }); }, [isLogScale]);
  useEffect(() => { chartRef.current?.widget.setSettings({ volumeVisible: showVolume }); }, [showVolume]);
  useEffect(() => {
    chartRef.current?.setBounds(fixedPriceRange?.minValue ?? referenceMin, fixedPriceRange?.maxValue ?? referenceMax);
  }, [fixedPriceRange?.minValue, fixedPriceRange?.maxValue, referenceMin, referenceMax]);

  useLayoutEffect(() => {
    rangeBeforeDataUpdateRef.current = chartRef.current?.getVisibleLogicalRange() ?? null;
  }, [candles, focusRevision, focusAnchorRatio, interval, symbol, viewportContextKey]);

  useEffect(() => {
    if (pricePrecision !== undefined || candles.length)
      chartRef.current?.engine.setPriceFormat(candlePriceFormat(candles, pricePrecision).formatter);
  }, [pricePrecision, pricePrecision === undefined ? candles : null]);

  // The workspace owns replay. TradeCanvas sees only revealed bars, including
  // the current partial bar, so native indicators cannot inspect future prices.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const seriesKey = `${symbol}:${interval}:${viewportContextKey}`;
    const isSeriesContextChange = prevSeriesKeyRef.current !== seriesKey;
    const focusRevisionChanged = focusRevision !== prevFocusRevisionRef.current;
    prevFocusRevisionRef.current = focusRevision;
    if (focusRevisionChanged) {
      switchViewRef.current = null;
    }
    if (isSeriesContextChange) {
      const previous = prevCandlesRef.current;
      const range = rangeBeforeDataUpdateRef.current;
      const target = focusTimeMsRef.current;
      const sameSymbol = prevSeriesKeyRef.current.startsWith(symbol + ':');
      if (!sameSymbol || focusRevisionChanged || focusRangeMsRef.current || target === null) switchViewRef.current = null;
      else if (range && previous.length && range.to > range.from) {
        const span = range.to - range.from;
        let index = findNearestCandleIndex(previous, target);
        // When inspecting history away from the replay tip, keep the chart
        // centre in place without changing the actual replay cursor.
        if (index < range.from || index > range.to) {
          index = Math.max(0, Math.min(previous.length - 1, Math.round(range.from + span / 2)));
        }
        // The replay cursor marks an exclusive close. On a finer timeframe
        // retain the last revealed instant rather than the older bar's open.
        const time = index === previous.length - 1
          ? Math.max(previous[index].timestampMs, target - 1) : previous[index].timestampMs;
        switchViewRef.current = { time, ratio: (index - range.from) / span, span };
      }
      chart.setContext(symbol, interval);
      prevSeriesKeyRef.current = seriesKey;
      lastAppliedFocusKeyRef.current = null;
      prevBarsCountRef.current = 0;
      prevFirstTimestampRef.current = null;
      prevLastTimestampRef.current = null;
      prevCandlesRef.current = [];
      lastNotifiedViewportAnchorRef.current = null;
      lastNotifiedViewportSpanRef.current = null;
      // Remember that the next non-empty setData must set a viewport. The first
      // render after a symbol/interval switch often arrives with candles=[], which
      // would otherwise consume isSeriesContextChange and leave the chart on the left.
      pendingViewportResetRef.current = true;
    }

    const rememberVisibleSpan = () => {
      const range = rangeBeforeDataUpdateRef.current;
      if (!range) return;
      const span = range.to - range.from;
      if (Number.isFinite(span) && span >= 10) {
        lastVisibleSpanRef.current = clampVisibleSpan(span);
      }
    };

    const applyRightAlignedViewport = (barCount: number) => {
      // Live tip: keep the newest bar at the same ~80% anchor as replay focus.
      chart.setVisibleLogicalRange(
        logicalRangeForFocus(barCount - 1, lastVisibleSpanRef.current)
      );
    };

    const applyFocusTimeViewport = (targetTimeMs: number) => {
      const previous = switchViewRef.current;
      switchViewRef.current = null;
      const step = TIMEFRAME_SECONDS_MAP[interval] * 1000;
      const nextOpen = candles[candles.length - 1].timestampMs + step;
      if (previous && previous.time >= candles[0].timestampMs &&
          previous.time < nextOpen + step &&
          previous.ratio >= 0 && previous.ratio <= 1) {
        // Use the containing bar, not a later open when switching to a
        // coarser timeframe. Keep the actual zoom, even past storage limits.
        // A lower-timeframe request may still be reconstructing the partial
        // bar. Reserve its slot without ever rendering its future OHLC.
        const index = previous.time >= nextOpen ? candles.length : lowerBoundCandle(candles, previous.time + 1) - 1;
        const from = index - previous.span * previous.ratio;
        chart.setVisibleLogicalRange({ from, to: from + previous.span });
        return;
      }
      const focusIndex = Math.max(0, findNearestCandleIndex(candles, targetTimeMs));
      // Keep the configured anchor even when future candles are masked.
      chart.setVisibleLogicalRange(
        logicalRangeForFocus(focusIndex, lastVisibleSpanRef.current, focusAnchorRatio)
      );
    };

    rememberVisibleSpan();

    if (!candles || candles.length === 0) {
      chart.engine.setData([]);
      prevBarsCountRef.current = 0;
      prevFirstTimestampRef.current = null;
      prevLastTimestampRef.current = null;
      prevCandlesRef.current = [];
      return;
    }

    const firstCandle = candles[0];
    const lastCandle = candles[candles.length - 1];
    const previousCandles = prevCandlesRef.current;
    const canAppendIncrementally =
      prevBarsCountRef.current > 0 &&
      candles.length > prevBarsCountRef.current &&
      firstCandle.timestampMs === prevFirstTimestampRef.current &&
      candles[prevBarsCountRef.current - 1]?.timestampMs ===
        prevLastTimestampRef.current &&
      previousCandles.length === prevBarsCountRef.current &&
      previousCandles[0] === candles[0] &&
      previousCandles[previousCandles.length - 1] ===
        candles[previousCandles.length - 1];

    const appendedCount = candles.length - prevBarsCountRef.current;
    if (
      canAppendIncrementally &&
      appendedCount <= MAX_INCREMENTAL_APPEND_BARS
    ) {
      const visibleRangeBeforeAppend = rangeBeforeDataUpdateRef.current;
      chart.engine.appendBars(candles.slice(prevBarsCountRef.current).map(toBar));
      if (visibleRangeBeforeAppend) {
        chart.setVisibleLogicalRange(visibleRangeBeforeAppend);
      }
      prevBarsCountRef.current = candles.length;
      prevLastTimestampRef.current = lastCandle.timestampMs;
      prevCandlesRef.current = candles;
      return;
    }

    if (
      candles.length === prevBarsCountRef.current &&
      firstCandle.timestampMs === prevFirstTimestampRef.current &&
      lastCandle.timestampMs === prevLastTimestampRef.current
    ) {
      if (previousCandles === candles) return;
      const historicalBarsUnchanged = previousCandles.every((previous, index) =>
        index === candles.length - 1 || previous === candles[index] || candlesEqual(previous, candles[index]));
      if (historicalBarsUnchanged) {
        const previousLastCandle = previousCandles[previousCandles.length - 1];
        if (!previousLastCandle || !candlesEqual(previousLastCandle, lastCandle)) {
          chart.engine.updateLastBar(toBar(lastCandle));
        }
        prevCandlesRef.current = candles;
        return;
      }
    }

    // Full replacement is reserved for prepend, rewind, context switches,
    // and data sets that are not a simple forward append.
    const prevLogicalRange = rangeBeforeDataUpdateRef.current;
    const firstTimestamp = firstCandle.timestampMs;
    const rewind = candles.length < previousCandles.length &&
      candles.every((bar, index) => bar === previousCandles[index]);
    const priorBars = rewind ? chart.engine.getData() : null;
    chart.engine.setData(priorBars?.length === previousCandles.length
      ? priorBars.slice(0, candles.length) : candles.map(toBar));

    const shouldResetViewport =
      pendingViewportResetRef.current || prevBarsCountRef.current === 0;
    const pendingFocusTimeMs = focusTimeMsRef.current;
    const pendingFocusRangeMs = focusRangeMsRef.current;

    if (shouldResetViewport) {
      pendingViewportResetRef.current = false;
      if (pendingFocusRangeMs) {
        // Range focus is applied by the dedicated focus effect once data covers
        // the trade window; avoid a conflicting right-align flash here.
      } else if (pendingFocusTimeMs !== null) {
        applyFocusTimeViewport(pendingFocusTimeMs);
        lastAppliedFocusKeyRef.current = `${symbol}:${interval}:${pendingFocusTimeMs}:::${focusRevision}:${focusAnchorRatio}`;
      } else {
        applyRightAlignedViewport(candles.length);
      }
    } else if (prevLogicalRange) {
      chart.setVisibleLogicalRange(
        preserveCandleViewport(previousCandles, candles, prevLogicalRange));
    }

    prevBarsCountRef.current = candles.length;
    prevFirstTimestampRef.current = firstTimestamp;
    prevLastTimestampRef.current = lastCandle.timestampMs;
    prevCandlesRef.current = candles;
  }, [candles, focusRevision, focusAnchorRatio, interval, symbol, viewportContextKey]);

  // Keep the replay cut-in candle visible after future candles are masked.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (focusTimeMs === null && focusRangeMs === null) {
      lastAppliedFocusKeyRef.current = null;
      return;
    }
    if (candles.length === 0) {
      return;
    }

    const focusKey = `${symbol}:${interval}:${focusTimeMs ?? ''}:${
      focusRangeMs?.from ?? ''
    }:${focusRangeMs?.to ?? ''}:${focusRevision}:${focusAnchorRatio}`;
    if (lastAppliedFocusKeyRef.current === focusKey) return;

    if (focusRangeMs) {
      const rangeFrom = Math.min(focusRangeMs.from, focusRangeMs.to);
      const rangeTo = Math.max(focusRangeMs.from, focusRangeMs.to);
      const intervalMs = TIMEFRAME_SECONDS_MAP[interval] * 1000;
      const firstTimestamp = candles[0].timestampMs;
      const lastTimestamp =
        candles[candles.length - 1].timestampMs + intervalMs;

      // A trade switch can render once with the previous trade's candles.
      // Wait for the new data range instead of marking that stale focus as done.
      if (rangeFrom < firstTimestamp || rangeTo > lastTimestamp) {
        return;
      }

      const candleIndexAt = (timestampMs: number) => {
        let low = 0;
        let high = candles.length - 1;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (candles[middle].timestampMs <= timestampMs) low = middle;
          else high = middle - 1;
        }
        return low;
      };
      const resolvedFrom = candleIndexAt(rangeFrom);
      const resolvedTo = candleIndexAt(rangeTo);
      const tradeSpan = Math.max(1, resolvedTo - resolvedFrom + 1);
      const padding = Math.max(12, Math.round(tradeSpan * 0.2));
      const visibleSpan = tradeSpan + padding * 2;
      const tradeCenter = (resolvedFrom + resolvedTo) / 2;
      const frame = window.requestAnimationFrame(() => {
        chart.setVisibleLogicalRange({
          from: tradeCenter - visibleSpan / 2,
          to: tradeCenter + visibleSpan / 2,
        });
        lastAppliedFocusKeyRef.current = focusKey;
      });
      return () => window.cancelAnimationFrame(frame);
    }

    const resolvedFocusTimeMs = focusTimeMs ?? candles[0].timestampMs;
    const focusIndex = Math.max(
      0,
      findNearestCandleIndex(candles, resolvedFocusTimeMs)
    );

    const currentRange = chart.getVisibleLogicalRange();
    if (currentRange) {
      const span = currentRange.to - currentRange.from;
      if (Number.isFinite(span) && span >= 10) {
        lastVisibleSpanRef.current = clampVisibleSpan(span);
      }
    }
    const frame = window.requestAnimationFrame(() => {
      chart.setVisibleLogicalRange(
        logicalRangeForFocus(focusIndex, lastVisibleSpanRef.current, focusAnchorRatio)
      );
      lastAppliedFocusKeyRef.current = focusKey;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    candles,
    focusRangeMs,
    focusRevision,
    focusAnchorRatio,
    focusTimeMs,
    interval,
    symbol,
  ]);

  useEffect(() => {
    const markers = new Map<number, SystemMarker[]>();
    for (const marker of systemMarkers ?? []) {
      const group = markers.get(marker.time) ?? [];
      group.push(marker);
      markers.set(marker.time, group);
    }
    for (const marker of simMarkers ?? []) {
      const group = markers.get(marker.time) ?? [];
      group.push(marker);
      markers.set(marker.time, group);
    }
    const basePoints = tradePricePoints ?? [];
    const extraPoints = simPricePoints ?? [];
    const points =
      extraPoints.length === 0
        ? basePoints
        : basePoints.length === 0
          ? [...extraPoints].sort((a, b) => a.time - b.time)
          : [...basePoints, ...extraPoints].sort((a, b) => a.time - b.time);
    const baseLevels = previousDayLevels(previousDayCandles ?? []);
    const levels = simLevels?.length ? [...baseLevels, ...simLevels] : baseLevels;
    chartRef.current?.setAnnotations({
      markers,
      points,
      trajectory: trajectoryPoints,
      levels,
      reviewOverlay,
    });
  }, [
    chartReady,
    systemMarkers,
    simMarkers,
    tradePricePoints,
    simPricePoints,
    trajectoryPoints,
    previousDayCandles,
    simLevels,
    reviewOverlay,
  ]);

  useEffect(() => {
    chartRef.current?.setSessionBands(
      sessionBands.length > 0 || showWeekendBands
        ? { interval, themeMode, sessionBands, showWeekendBands }
        : null
    );
  }, [chartReady, interval, themeMode, sessionBands, showWeekendBands]);

  useEffect(() => {
    chartRef.current?.setBarCount(
      barCountSession
        ? {
            interval,
            sessionStartMs: barCountSession.fromMs,
            sessionEndMs: barCountSession.toMs,
            every: 2,
            themeMode,
          }
        : null
    );
  }, [chartReady, barCountSession, interval, themeMode]);

  return (
    <div
      className="chart-canvas-stack"
      data-indicator-scope={indicatorScope}
      data-chart-engine="tradecanvas"
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
      }}
    >
      <div
        className="chart-canvas-price-pane"
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
        }}
      >
        <div
          ref={containerRef}
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            isolation: 'isolate',
          }}
        />
        {chartReady && chartRef.current?.toolbarStart && toolbarStart &&
          createPortal(toolbarStart, chartRef.current.toolbarStart)}
        {chartReady && chartRef.current?.toolbarLeft && toolbarLeft &&
          createPortal(toolbarLeft, chartRef.current.toolbarLeft)}
        {chartReady && chartRef.current?.actions && toolbarActions &&
          createPortal(toolbarActions, chartRef.current.actions)}
        {chartReady && chartRef.current && createPortal(<>
          {readoutOverlay}
          <QuickDrawingBar
            chart={chartRef.current.engine}
            host={chartRef.current.plot}
            visible={quickBarShown && (drawingWorkspace?.ready ?? true)}
          />
          {candleCountdownMs !== null &&
            candleCountdownMs > 0 &&
            candles.length > 0 && (
              <CandleCountdownOverlay
                chart={chartRef.current}
                candle={candles[candles.length - 1]}
                remainingMs={candleCountdownMs}
                themeMode={themeMode}
              />
            )}
          {(referenceDrawings?.length || entryMarker || exitMarkers?.length) ? (
            <TradePlanOverlay chart={chartRef.current} levels={referenceDrawings} entry={entryMarker} exits={exitMarkers} />
          ) : null}
          {simInteraction ? (
            <SimPositionOverlay
              chart={chartRef.current}
              interaction={simInteraction}
              themeMode={themeMode}
            />
          ) : null}
          {priceAxisMenu && simInteraction?.quickOrder ? (
            <SimPriceAxisMenu
              key={priceAxisMenu.rev}
              chart={chartRef.current}
              price={priceAxisMenu.price}
              anchorX={priceAxisMenu.anchorX}
              anchorY={priceAxisMenu.anchorY}
              interaction={simInteraction}
              themeMode={themeMode}
              onClose={handleClosePriceAxisMenu}
            />
          ) : null}
        </>, chartRef.current.plot)}
      </div>
    </div>
  );
});
