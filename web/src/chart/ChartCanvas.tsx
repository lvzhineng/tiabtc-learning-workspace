import type { TradingSession } from '@/chart/trading-sessions';
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  createChart,
  ColorType,
  PriceScaleMode,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type AutoscaleInfo,
  type ISeriesApi,
  type CandlestickData,
  type HistogramData,
  type LogicalRange,
  type SeriesMarker,
  type UTCTimestamp,
  type Time,
} from 'lightweight-charts';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { TIMEFRAME_SECONDS_MAP } from '@/domain/timeframe';
import {
  shouldLoadEarlierByLogicalRange,
  shouldLoadLaterByLogicalRange,
} from './chart-autoload';
import {
  formatChartTickTime,
  formatChartTime,
  coordinateToChartTimestampMs,
  timestampMsToUtcTimestamp,
  utcTimestampToTimestampMs,
} from './chart-time';
import type {
  ActiveToolType,
  DrawingToolState,
} from '@/features/drawings/drawing-types';
import { ChartDrawingOverlay } from '@/features/drawings/ChartDrawingOverlay';
import { UsSessionBandsOverlay } from '@/chart/UsSessionBandsOverlay';
import { CandleCountdownOverlay } from '@/chart/CandleCountdownOverlay';
import { candlePriceFormat, formatPrice } from './chart-price';
import { preserveCandleViewport } from './candle-retention';
import { TradePricePrimitive, type TradePricePoint } from './TradePricePrimitive';
import { EmaIndicators } from './EmaIndicators';
import type { IndicatorScope } from './ema-preferences';
import { BarCountOverlay } from './BarCountOverlay';
import { PreviousDayRangePrimitive } from './PreviousDayRangePrimitive';

interface ChartCanvasProps {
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
  systemMarkers?: SeriesMarker<UTCTimestamp>[];
  tradePricePoints?: TradePricePoint[];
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
  drawings?: DrawingToolState[];
  referenceDrawings?: DrawingToolState[];
  activeDrawingTool?: ActiveToolType;
  selectedDrawingId?: string | null;
  magnetEnabled?: boolean;
  drawingVideoId?: string;
  onSelectDrawing?: (id: string | null) => void;
  onSaveDrawing?: (drawing: DrawingToolState) => void | Promise<void>;
  onDeleteDrawing?: (id: string) => void;
  onToggleLockDrawing?: (id: string) => void;
  onDrawingComplete?: () => void;
  showVolume?: boolean;
  /** Reference Asia/Europe/US equity sessions with automatic DST. */
  sessionBands?: TradingSession[];
  /** Warm vertical bands for the weekend in America/New_York. */
  showWeekendBands?: boolean;
  /** Optional connecting line series for position fills trajectory. */
  trajectoryPoints?: { time: UTCTimestamp; value: number }[] | null;
  /** Replay-time duration remaining until the current candle closes. */
  candleCountdownMs?: number | null;
  indicatorScope?: IndicatorScope;
  emaReady?: boolean;
  emaLoading?: boolean;
  emaWarning?: string | null;
  emaWarmupCandles?: Candlestick[];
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
const PRICE_SCALE_MIN_WIDTH = 96;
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

function chartThemeColors(themeMode: 'dark' | 'light') {
  const isLight = themeMode === 'light';
  return {
    background: isLight ? '#ffffff' : '#0c0f14',
    text: isLight ? '#475569' : '#8b92a8',
    grid: isLight ? '#e4e9f2' : '#1c2230',
    border: isLight ? '#d5dbe8' : '#2a3142',
    crosshair: '#8b92a8',
  };
}

export const ChartCanvas = memo(function ChartCanvas({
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
  systemMarkers = [],
  tradePricePoints,
  onCrosshairMove,
  onDoubleClickTime,
  onViewportAnchorChange,
  onLoadEarlier,
  isLoadingEarlier = false,
  onLoadLater,
  isLoadingLater = false,
  drawings = [],
  referenceDrawings,
  activeDrawingTool = 'select',
  selectedDrawingId = null,
  magnetEnabled = false,
  drawingVideoId = '__global__',
  onSelectDrawing = () => {},
  onSaveDrawing = () => {},
  onDeleteDrawing,
  onToggleLockDrawing,
  onDrawingComplete = () => {},
  showVolume = false,
  sessionBands = [],
  showWeekendBands = false,
  trajectoryPoints = null,
  candleCountdownMs = null,
  indicatorScope = 'perpetual',
  emaReady = true,
  emaLoading = false,
  emaWarning,
  emaWarmupCandles,
  barCountSession,
  fixedPriceRange,
  previousDayCandles,
}: ChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const fixedPriceRangeRef = useRef(fixedPriceRange);
  fixedPriceRangeRef.current = fixedPriceRange;
  const referencePrices = referenceDrawings?.map((drawing) => drawing.points[0].price) ?? [];
  const referenceMin = referencePrices.length ? Math.min(...referencePrices) : undefined;
  const referenceMax = referencePrices.length ? Math.max(...referencePrices) : undefined;
  const referencePriceRangeRef = useRef({ min: referenceMin, max: referenceMax });
  referencePriceRangeRef.current = { min: referenceMin, max: referenceMax };
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const trajectorySeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const tradePricePrimitiveRef = useRef<TradePricePrimitive | null>(null);
  const previousDayRangeRef = useRef<PreviousDayRangePrimitive | null>(null);
  const prevBarsCountRef = useRef<number>(0);
  const prevFirstTimestampRef = useRef<number | null>(null);
  const prevLastTimestampRef = useRef<number | null>(null);
  const prevCandlesRef = useRef<Candlestick[]>([]);
  const prevSeriesKeyRef = useRef<string>('');
  const pendingViewportResetRef = useRef(false);
  const rangeBeforeDataUpdateRef = useRef<LogicalRange | null>(null);
  const pendingVisibleRangeRef = useRef<LogicalRange | null>(null);
  const visibleRangeFrameRef = useRef<number | null>(null);
  const lastVisibleSpanRef = useRef(clampVisibleSpan(initialVisibleSpan));
  const suppressVisibleRangeEventsRef = useRef(false);
  const suppressBoundaryLoadEventsRef = useRef(false);
  const isFetchingEarlierRef = useRef<boolean>(isLoadingEarlier);
  const isFetchingLaterRef = useRef<boolean>(isLoadingLater);
  const candlesRef = useRef<Candlestick[]>(candles);
  const onCrosshairMoveRef = useRef(onCrosshairMove);
  const onLoadEarlierRef = useRef(onLoadEarlier);
  const onLoadLaterRef = useRef(onLoadLater);
  const onSelectDrawingRef = useRef(onSelectDrawing);
  const onDoubleClickTimeRef = useRef(onDoubleClickTime);
  const onViewportAnchorChangeRef = useRef(onViewportAnchorChange);
  const activeDrawingToolRef = useRef(activeDrawingTool);
  const selectedDrawingIdRef = useRef(selectedDrawingId);
  const intervalRef = useRef(interval);
  const lastAppliedFocusKeyRef = useRef<string | null>(null);
  const lastNotifiedViewportAnchorRef = useRef<number | null>(null);
  const lastNotifiedViewportSpanRef = useRef<number | null>(null);
  const focusTimeMsRef = useRef(focusTimeMs);
  const focusRangeMsRef = useRef(focusRangeMs);
  const [chartReady, setChartReady] = useState(false);

  const setProgrammaticVisibleLogicalRange = (
    chart: IChartApi,
    logicalRange: { from: number; to: number }
  ) => {
    // LWC applies this range on its next animation frame. A cached candle
    // response can render sooner; retain the requested range as the viewport
    // until then instead of reading the old coordinates back from the chart.
    pendingVisibleRangeRef.current = logicalRange as LogicalRange;
    if (visibleRangeFrameRef.current !== null) window.cancelAnimationFrame(visibleRangeFrameRef.current);
    suppressBoundaryLoadEventsRef.current = true;
    try {
      chart.timeScale().setVisibleLogicalRange(logicalRange as LogicalRange);
    } finally {
      suppressBoundaryLoadEventsRef.current = false;
    }
    visibleRangeFrameRef.current = window.requestAnimationFrame(() => {
      pendingVisibleRangeRef.current = null;
      visibleRangeFrameRef.current = null;
    });
  };

  useEffect(() => {
    isFetchingEarlierRef.current = isLoadingEarlier;
  }, [isLoadingEarlier]);

  focusTimeMsRef.current = focusTimeMs;
  focusRangeMsRef.current = focusRangeMs;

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
    onSelectDrawingRef.current = onSelectDrawing;
  }, [onSelectDrawing]);

  useEffect(() => {
    onDoubleClickTimeRef.current = onDoubleClickTime;
  }, [onDoubleClickTime]);

  useEffect(() => {
    onViewportAnchorChangeRef.current = onViewportAnchorChange;
  }, [onViewportAnchorChange]);

  useEffect(() => {
    activeDrawingToolRef.current = activeDrawingTool;
    selectedDrawingIdRef.current = selectedDrawingId;
  }, [activeDrawingTool, selectedDrawingId]);

  useEffect(() => {
    intervalRef.current = interval;
  }, [interval]);

  // Chart initialization & lifecycle
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const theme = chartThemeColors(themeMode);
    const chart = createChart(container, {
      width: container.clientWidth,
      height: container.clientHeight,
      layout: {
        background: {
          type: ColorType.Solid,
          color: theme.background,
        },
        textColor: theme.text,
      },
      localization: {
        locale: 'zh-CN',
        timeFormatter: (time: Time) =>
          formatChartTime(
            utcTimestampToTimestampMs(time),
            intervalRef.current
          ),
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: theme.crosshair,
          width: 1,
          style: 3, // dashed
        },
        horzLine: {
          color: theme.crosshair,
          width: 1,
          style: 3,
        },
      },
      rightPriceScale: {
        borderColor: theme.border,
        mode: isLogScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
        autoScale: true,
        minimumWidth: PRICE_SCALE_MIN_WIDTH,
      },
      timeScale: {
        borderColor: theme.border,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time) =>
          formatChartTickTime(
            utcTimestampToTimestampMs(time),
            intervalRef.current
          ),
        // Padding is controlled by logicalRangeForFocus (~20% right of the
        // focus/live tip). A fixed rightOffset would push the 80% anchor left.
        rightOffset: 0,
        barSpacing: 6,
        shiftVisibleRangeOnNewBar: false,
      },
      kineticScroll: {
        mouse: false,
        touch: false,
      },
    });

    const series = chart.addCandlestickSeries({
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        if (fixedPriceRangeRef.current) return { priceRange: fixedPriceRangeRef.current };
        const info = base();
        const { min, max } = referencePriceRangeRef.current;
        if (!info?.priceRange || min === undefined || max === undefined) return info;
        return { ...info, priceRange: {
          minValue: Math.min(info.priceRange.minValue, min),
          maxValue: Math.max(info.priceRange.maxValue, max),
        } };
      },
      upColor: '#089981',
      downColor: '#f23645',
      borderUpColor: '#089981',
      borderDownColor: '#f23645',
      wickUpColor: '#089981',
      wickDownColor: '#f23645',
      priceFormat: {
        type: 'custom',
        minMove: 1e-8,
        formatter: (price: number) => formatPrice(price),
      },
    });
    const volumeSeries = showVolume
      ? chart.addHistogramSeries({
          priceFormat: { type: 'volume' },
          priceScaleId: 'volume',
          priceLineVisible: false,
          lastValueVisible: false,
        })
      : null;

    if (volumeSeries) {
      series.priceScale().applyOptions({
        scaleMargins: { top: 0.08, bottom: 0.25 },
      });
      chart.priceScale('volume').applyOptions({
        scaleMargins: { top: 0.78, bottom: 0 },
      });
    }

    const trajectorySeries = chart.addLineSeries({
      color: '#3b82f6',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: true,
      priceFormat: {
        type: 'custom',
        minMove: 1e-8,
        formatter: (price: number) => formatPrice(price),
      },
    });

    chartRef.current = chart;
    seriesRef.current = series;
    volumeSeriesRef.current = volumeSeries;
    trajectorySeriesRef.current = trajectorySeries;
    const tradePricePrimitive = new TradePricePrimitive();
    series.attachPrimitive(tradePricePrimitive);
    tradePricePrimitiveRef.current = tradePricePrimitive;
    const previousDayRange = new PreviousDayRangePrimitive();
    series.attachPrimitive(previousDayRange);
    previousDayRangeRef.current = previousDayRange;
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

    // Crosshair listener
    chart.subscribeCrosshairMove((param) => {
      const timeVal = param?.time;
      if (
        !param ||
        !timeVal ||
        param.point === undefined ||
        param.point.x < 0 ||
        param.point.x > container.clientWidth ||
        param.point.y < 0 ||
        param.point.y > container.clientHeight
      ) {
        scheduleCrosshairNotification(null);
        return;
      }

      const timeMs = typeof timeVal === 'number' ? timeVal * 1000 : 0;
      const found = findNearestCandle(candlesRef.current, timeMs);
      scheduleCrosshairNotification(
        found && Math.abs(found.timestampMs - timeMs) < 1000 ? found : null
      );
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
    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      if (suppressVisibleRangeEventsRef.current) return;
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
      if (!suppressBoundaryLoadEventsRef.current) {
        scheduleBoundaryLoad(logicalRange);
      }
    });
    chart.subscribeClick(() => onSelectDrawingRef.current(null));

    const handleDoubleClick = (event: MouseEvent) => {
      if (
        activeDrawingToolRef.current !== 'select' ||
        selectedDrawingIdRef.current
      ) {
        return;
      }

      const containerBounds = container.getBoundingClientRect();
      const chartCoordinateX = event.clientX - containerBounds.left;
      // The price scale is rendered inside the chart container, but it is not
      // a time-axis surface.  In particular, its double-click auto-scale
      // gesture must not be interpreted as a double-click on the right-side
      // whitespace used for replay positioning.
      if (chartCoordinateX < 0 || chartCoordinateX >= chart.timeScale().width()) {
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
    // Run before Lightweight Charts handles its own double-click gesture so
    // the clicked timestamp is resolved against the user's current viewport.
    container.addEventListener('dblclick', handleDoubleClick, true);

    // ResizeObserver
    const resizeObserver = new ResizeObserver((entries) => {
      if (!entries.length || !entries[0].contentRect) return;
      const { width, height } = entries[0].contentRect;
      if (width <= 0 || height <= 0) return;
      chart.applyOptions({ width, height });
    });
    resizeObserver.observe(container);

    return () => {
      container.removeEventListener('dblclick', handleDoubleClick, true);
      if (boundaryLoadTimer !== null) window.clearTimeout(boundaryLoadTimer);
      if (crosshairNotifyTimer !== null) window.clearTimeout(crosshairNotifyTimer);
      if (visibleRangeFrameRef.current !== null) window.cancelAnimationFrame(visibleRangeFrameRef.current);
      visibleRangeFrameRef.current = null;
      pendingVisibleRangeRef.current = null;
      resizeObserver.disconnect();
      setChartReady(false);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      volumeSeriesRef.current = null;
      trajectorySeriesRef.current = null;
      tradePricePrimitiveRef.current = null;
      previousDayRangeRef.current = null;
    };
  }, []); // Run once on mount

  useEffect(() => {
    const series = trajectorySeriesRef.current;
    if (!series) return;
    if (trajectoryPoints && trajectoryPoints.length >= 2) {
      series.setData(trajectoryPoints);
      series.applyOptions({ visible: true });
    } else {
      series.setData([]);
      series.applyOptions({ visible: false });
    }
  }, [trajectoryPoints]);

  // Theme update without rebuilding the chart or losing the viewport.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const theme = chartThemeColors(themeMode);
    chart.applyOptions({
      layout: {
        background: {
          type: ColorType.Solid,
          color: theme.background,
        },
        textColor: theme.text,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      rightPriceScale: {
        borderColor: theme.border,
      },
      timeScale: {
        borderColor: theme.border,
      },
    });
  }, [themeMode]);

  // Price scale mode update
  useEffect(() => {
    if (chartRef.current) {
      chartRef.current.priceScale('right').applyOptions({
        mode: isLogScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
      });
    }
  }, [isLogScale]);

  useEffect(() => {
    // Refresh the provider when a new session arrives. Do not turn autoScale
    // back on during playback, so manual price-axis adjustments remain intact.
    seriesRef.current?.applyOptions({});
  }, [fixedPriceRange?.minValue, fixedPriceRange?.maxValue, referenceMin, referenceMax]);

  // Child EMA effects can prepend timestamps before this component's passive
  // data effect. Capture the old candle viewport before either series changes,
  // so the prepend offset is applied exactly once and first-load zoom is stable.
  useLayoutEffect(() => {
    rangeBeforeDataUpdateRef.current = pendingVisibleRangeRef.current ?? chartRef.current?.timeScale().getVisibleLogicalRange() ?? null;
  }, [candles, focusRevision, focusAnchorRatio, interval, symbol, viewportContextKey]);

  // Directory metadata can arrive after candles. Updating precision must not
  // rebuild data or restore a viewport captured before the user panned.
  useEffect(() => {
    if (candles.length) seriesRef.current?.applyOptions({ priceFormat: candlePriceFormat(candles, pricePrecision) });
  }, [candles, pricePrecision, themeMode, showVolume]);

  // Data update
  useEffect(() => {
    const series = seriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;

    const seriesKey = `${symbol}:${interval}:${viewportContextKey}`;
    const isSeriesContextChange = prevSeriesKeyRef.current !== seriesKey;
    if (isSeriesContextChange) {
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
      // would otherwise consume isSeriesContextChange and leave LWC on the left.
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
      setProgrammaticVisibleLogicalRange(
        chart,
        logicalRangeForFocus(barCount - 1, lastVisibleSpanRef.current)
      );
    };

    const applyFocusTimeViewport = (
      _barCount: number,
      targetTimeMs: number
    ) => {
      const focusIndex = Math.max(
        0,
        findNearestCandleIndex(candles, targetTimeMs)
      );
      // Keep the configured anchor even when future candles are masked.
      setProgrammaticVisibleLogicalRange(
        chart,
        logicalRangeForFocus(focusIndex, lastVisibleSpanRef.current, focusAnchorRatio)
      );
      return focusIndex;
    };

    rememberVisibleSpan();

    if (!candles || candles.length === 0) {
      suppressVisibleRangeEventsRef.current = true;
      try {
        series.setData([]);
        volumeSeries?.setData([]);
      } finally {
        suppressVisibleRangeEventsRef.current = false;
      }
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
      for (
        let index = prevBarsCountRef.current;
        index < candles.length;
        index += 1
      ) {
        const candle = candles[index];
        series.update({
          time: timestampMsToUtcTimestamp(candle.timestampMs),
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
        });
        volumeSeries?.update({
          time: timestampMsToUtcTimestamp(candle.timestampMs),
          value: candle.volume,
          color:
            candle.close >= candle.open
              ? 'rgba(8, 153, 129, 0.42)'
              : 'rgba(242, 54, 69, 0.42)',
          });
      }
      if (visibleRangeBeforeAppend) {
        setProgrammaticVisibleLogicalRange(chart, visibleRangeBeforeAppend);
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
      const historicalBarsUnchanged = previousCandles
        .slice(0, -1)
        .every((previous, index) => candlesEqual(previous, candles[index]));
      if (historicalBarsUnchanged) {
        const previousLastCandle = previousCandles[previousCandles.length - 1];
        if (!previousLastCandle || !candlesEqual(previousLastCandle, lastCandle)) {
          series.update({
            time: timestampMsToUtcTimestamp(lastCandle.timestampMs),
            open: lastCandle.open,
            high: lastCandle.high,
            low: lastCandle.low,
            close: lastCandle.close,
          });
          volumeSeries?.update({
            time: timestampMsToUtcTimestamp(lastCandle.timestampMs),
            value: lastCandle.volume,
            color:
              lastCandle.close >= lastCandle.open
                ? 'rgba(8, 153, 129, 0.42)'
                : 'rgba(242, 54, 69, 0.42)',
          });
        }
        prevCandlesRef.current = candles;
        return;
      }
    }

    // Full replacement is reserved for prepend, rewind, context switches,
    // and data sets that are not a simple forward append.
    const sortedData: CandlestickData[] = [];
    const volumeData: HistogramData[] = [];
    for (const c of candles) {
      sortedData.push({
        time: timestampMsToUtcTimestamp(c.timestampMs),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      });
      volumeData.push({
        time: timestampMsToUtcTimestamp(c.timestampMs),
        value: c.volume,
        color:
          c.close >= c.open
            ? 'rgba(8, 153, 129, 0.42)'
            : 'rgba(242, 54, 69, 0.42)',
      });
    }

    const prevLogicalRange = rangeBeforeDataUpdateRef.current;
    const firstTimestamp = firstCandle.timestampMs;

    // Lightweight Charts briefly exposes an auto-fitted range during setData.
    // It is not a user viewport change and must not trigger edge loading or
    // overwrite the persisted review location.
    suppressVisibleRangeEventsRef.current = true;
    try {
      series.setData(sortedData);
      volumeSeries?.setData(volumeData);
    } finally {
      suppressVisibleRangeEventsRef.current = false;
    }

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
        applyFocusTimeViewport(sortedData.length, pendingFocusTimeMs);
        lastAppliedFocusKeyRef.current = `${symbol}:${interval}:${pendingFocusTimeMs}:::${focusRevision}:${focusAnchorRatio}`;
      } else {
        applyRightAlignedViewport(sortedData.length);
      }
    } else if (prevLogicalRange) {
      setProgrammaticVisibleLogicalRange(chart,
        preserveCandleViewport(previousCandles, candles, prevLogicalRange));
    }

    prevBarsCountRef.current = sortedData.length;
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
        setProgrammaticVisibleLogicalRange(chart, {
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

    const currentRange = pendingVisibleRangeRef.current ?? chart.timeScale().getVisibleLogicalRange();
    if (currentRange) {
      const span = currentRange.to - currentRange.from;
      if (Number.isFinite(span) && span >= 10) {
        lastVisibleSpanRef.current = clampVisibleSpan(span);
      }
    }
    const frame = window.requestAnimationFrame(() => {
      setProgrammaticVisibleLogicalRange(
        chart,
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

  // System Markers Update
  useEffect(() => {
    tradePricePrimitiveRef.current?.setPoints(tradePricePoints ?? []);
  }, [tradePricePoints, chartReady]);

  useEffect(() => {
    previousDayRangeRef.current?.setCandles(previousDayCandles ?? []);
  }, [previousDayCandles, chartReady]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    series.setMarkers(systemMarkers);
  }, [systemMarkers]);

  return (
    <div
      className="chart-canvas-stack"
      data-indicator-scope={indicatorScope}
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
            position: 'absolute',
            inset: 0,
          }}
        />
        {chartReady &&
          chartRef.current &&
          (sessionBands.length > 0 || showWeekendBands) && (
            <UsSessionBandsOverlay
              chart={chartRef.current}
              candles={candles}
              interval={interval}
              themeMode={themeMode}
              sessionBands={sessionBands}
              showWeekendBands={showWeekendBands}
            />
          )}
        {chartReady &&
          chartRef.current &&
          seriesRef.current &&
          candleCountdownMs !== null &&
          candleCountdownMs > 0 &&
          candles.length > 0 && (
            <CandleCountdownOverlay
              chart={chartRef.current}
              series={seriesRef.current}
              candle={candles[candles.length - 1]}
              remainingMs={candleCountdownMs}
              themeMode={themeMode}
            />
          )}
        {chartReady && chartRef.current && (
          <EmaIndicators key={indicatorScope} chart={chartRef.current} chartOwner={chartRef} candles={candles}
            scope={indicatorScope} pricePrecision={pricePrecision} ready={emaReady}
            loading={emaLoading} warning={emaWarning} warmupCandles={emaWarmupCandles}
            excludeFromAutoscale={Boolean(fixedPriceRange)}
            contextKey={`${symbol}:${interval}:${viewportContextKey}`} />
        )}
        {chartReady && chartRef.current && seriesRef.current && barCountSession && (
          <BarCountOverlay chart={chartRef.current} series={seriesRef.current} candles={candles}
            interval={interval} sessionStartMs={barCountSession.fromMs} sessionEndMs={barCountSession.toMs}
            every={2} themeMode={themeMode} isLogScale={isLogScale} />
        )}
        {chartReady && chartRef.current && seriesRef.current && (
          <ChartDrawingOverlay
            key={`${drawingVideoId}:${symbol}:${interval}`}
            chart={chartRef.current}
            series={seriesRef.current}
            candles={candles}
            drawings={drawings}
            referenceDrawings={referenceDrawings}
            activeTool={activeDrawingTool}
            selectedDrawingId={selectedDrawingId}
            magnetEnabled={magnetEnabled}
            videoId={drawingVideoId}
            symbol={symbol}
            interval={interval}
            onSelectDrawing={onSelectDrawing}
            onSaveDrawing={onSaveDrawing}
            onDeleteDrawing={onDeleteDrawing}
            onToggleLockDrawing={onToggleLockDrawing}
            onDrawingComplete={onDrawingComplete}
          />
        )}
      </div>
    </div>
  );
});
