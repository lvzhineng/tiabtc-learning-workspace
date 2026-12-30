import {
  GRAPHITE_DARK_THEME, GRAPHITE_LIGHT_THEME,
  type Chart, type Theme, overlayScale, type FrameScale, type OHLCBar, type OverlayRenderContext,
} from '@tradecanvas/chart';
import { barIndexToTime, type PanHandler } from '@tradecanvas/core';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { formatChartTickTime, formatChartTime } from './chart-time';
import { drawTradePrices, type ChartAnnotations } from './TradePricePrimitive';
import { SessionBandsRenderer, type SessionBandsConfig } from './session-bands-renderer';
import { drawBarCounts, type BarCountConfig } from './bar-count-renderer';
import { ChartWidget } from '@tradecanvas/chart/widget';
import { zh } from '@tradecanvas/chart/widget/locales';
import { reviewBounds, restoreIndicators } from './review-indicators';
import { DaySpanDateAndPriceRangeTool, DaySpanDateRangeTool } from './range-duration-tools';
import { CustomFibRetracementTool } from './fib-retracement-tool';
import type { IndicatorScope } from './ema-preferences';

export type LogicalRange = { from: number; to: number };
type ViewListener = (range: LogicalRange | null) => void;
const timeframes = { '1': '1m', '5': '5m', '15': '15m', '60': '1h', '240': '4h', D: '1d', W: '1w' } as const;

/** TradingView-inspired dark and light palettes: deep slate canvas in dark mode,
 * crisp white canvas in light mode, classic teal/coral candles and soft gridlines. */
const TV_UP = '#089981';
const TV_DOWN = '#f23645';

const chartThemes: Record<'dark' | 'light', Theme> = {
  dark: {
    ...GRAPHITE_DARK_THEME,
    background: '#131722',
    grid: 'rgba(42, 46, 57, 0.45)',
    crosshair: '#758696',
    axisLine: '#2a2e39',
    axisLabel: '#9598a1',
    axisLabelBackground: '#2a2e39',
    text: '#d1d4dc',
    textSecondary: '#787b86',
    candleUp: TV_UP,
    candleDown: TV_DOWN,
    candleUpWick: TV_UP,
    candleDownWick: TV_DOWN,
    volumeUp: TV_UP,
    volumeDown: TV_DOWN,
  },
  light: {
    ...GRAPHITE_LIGHT_THEME,
    background: '#ffffff',
    grid: '#f0f3fa',
    crosshair: '#9598a1',
    axisLine: '#e0e3eb',
    axisLabel: '#787b86',
    axisLabelBackground: '#131722',
    text: '#131722',
    textSecondary: '#5d606b',
    candleUp: TV_UP,
    candleDown: TV_DOWN,
    candleUpWick: TV_UP,
    candleDownWick: TV_DOWN,
    volumeUp: TV_UP,
    volumeDown: TV_DOWN,
  },
};

export function toBar({ timestampMs, open, high, low, close, volume }: Candlestick): OHLCBar {
  return { time: timestampMs, open, high, low, close, volume };
}

function matchVolumeColors(chart: Chart) {
  const sync = () => {
    const type: string = chart.getChartType();
    const series = type === 'heikinAshi' || type === 'hollowCandle' || type === 'bar' ? type : 'candlestick';
    const up = chart.getStyleValue(`series.${series}.upColor`);
    const down = chart.getStyleValue(`series.${series}.downColor`);
    if (typeof up !== 'string' || typeof down !== 'string') return;
    const current = chart.getOverrides();
    if (current['volume.upColor'] === up && current['volume.downColor'] === down) return;
    chart.applyOverrides({ 'volume.upColor': up, 'volume.downColor': down });
  };
  sync();
  chart.on('styleChange', sync);
  chart.on('themeChange', sync);
  chart.on('chartTypeChange', sync);
}

function disablePanMomentum(chart: Chart) {
  // TradeCanvas 3.13 has no inertia option. Keep its mouse/touch release
  // handling, then cancel the first animation frame on this chart only.
  const { interactionManager } = chart as unknown as { interactionManager?: { panHandler?: PanHandler } };
  const pan = interactionManager?.panHandler;
  if (!pan?.cancelMomentum || !pan.onPointerUp) return;
  const release = pan.onPointerUp.bind(pan);
  pan.onPointerUp = () => {
    release();
    pan.cancelMomentum();
  };
}

/** One TradeCanvas instance. The overlay frame supplies the exact same geometry
 * as the candles, including fractional scroll offsets and log-scale prices. */
export class ChartView {
  readonly widget: ChartWidget;
  readonly engine: Chart;
  readonly plot: HTMLElement;
  readonly toolbarStart: HTMLElement | null;
  readonly toolbarLeft: HTMLElement | null;
  readonly actions: HTMLElement | null;
  private readonly stopIndicators: () => void;
  private frame?: FrameScale;
  private range: LogicalRange | null = null;
  private pendingRange: LogicalRange | null = null;
  private listeners = new Set<ViewListener>();
  private lastGeometry = '';
  private interval: ReviewTimeframe;
  private annotations?: ChartAnnotations;
  private readonly sessionBandsRenderer = new SessionBandsRenderer();
  private sessionBandsConfig: SessionBandsConfig | null = null;
  private barCountConfig: BarCountConfig | null = null;
  private boundsId: string | null = null;
  onNavigate?: (range: LogicalRange, programmed: boolean) => void;

  constructor(host: HTMLElement, symbol: string, interval: ReviewTimeframe, theme: 'dark' | 'light', scope: IndicatorScope, volume: boolean) {
    this.interval = interval;
    this.widget = new ChartWidget(host, {
      symbol, timeframe: timeframes[interval], theme: chartThemes[theme], locale: 'zh', messages: zh,
      toolbar: true, drawingTools: true, indicatorLegend: true, objectTree: true,
      trading: false, alerts: false, accountPanel: false, layouts: false, statusBar: false,
      persistLayouts: false, persistSettings: false, dragDropImport: false, resampleTimeframes: false,
      // The workspace supplies each interval, market and replay cursor.
      features: {
        'toolbar.symbol': false, 'toolbar.timeframes': false, 'toolbar.timeframeMenu': false,
        symbolSearch: false, symbolInfo: false, symbolTyping: false, intervalTyping: false,
        customTimeframes: false, replay: false, compare: false, themeToggle: false,
        'menu.chart.timezone': false, 'sidebar.stayInDrawing': false,
        tradeButtons: false, orderTicket: false, bracketOrders: false, shareView: false,
        'menu.chart.order': false, 'menu.drawing.order': false, 'menu.chart.orderTicket': false,
        'menu.priceAxisAdd': false,
        commandPalette: false, 'toolbar.screenshot': false, favoritesBar: false,
      },
      chartTypes: ['candlestick', 'hollowCandle', 'bar', 'line', 'area', 'heikinAshi', 'baseline', 'stepLine'],
      chartOptions: {
        timeZone: 'Asia/Shanghai', numberLocale: 'zh-CN', freePan: true, panLimits: { minVisibleBars: 1 },
        grid: { visible: true },
        timeFormatter: (ms, { kind }) => kind === 'crosshair'
          ? formatChartTime(ms, this.interval) : formatChartTickTime(ms, this.interval),
        features: {
          trading: false, tradingContextMenu: false, alerts: false, barCountdown: false,
          priceAxisAddButton: false,
          crosshairTooltip: false, grid: true, volume, legend: false, watermark: false, sessionBreaks: false,
        },
      },
      plugins: [{ kind: 'overlay', plugin: {
        descriptor: { id: 'review-overlays', name: '复盘标记', layer: 'main' },
        render: (ctx, context) => this.render(ctx, context),
      } }],
    });
    this.engine = this.widget.getChart();
    this.engine.registerDrawingTool(new DaySpanDateAndPriceRangeTool());
    this.engine.registerDrawingTool(new DaySpanDateRangeTool());
    this.engine.registerDrawingTool(new CustomFibRetracementTool());
    disablePanMomentum(this.engine);
    matchVolumeColors(this.engine);
    this.plot = this.widget.getSlot('chart')!.parentElement!;
    this.plot.dataset.reviewPlot = 'true';
    const toolbarEl = host.querySelector<HTMLElement>('.tcw-toolbar');
    if (toolbarEl) {
      const startSlot = document.createElement('div');
      startSlot.className = 'tcw-toolbar-host tcw-toolbar-start';
      const sep = document.createElement('div');
      sep.className = 'tcw-toolbar-sep tcw-toolbar-start-sep';
      toolbarEl.prepend(startSlot, sep);
      this.toolbarStart = startSlot;
    } else {
      this.toolbarStart = null;
    }
    this.toolbarLeft = this.widget.getSlot('toolbar.left');
    this.actions = this.widget.getSlot('toolbar.right');
    this.widget.setData([]);
    this.stopIndicators = restoreIndicators(this.engine, scope);
    this.engine.setStayInDrawingMode(false);
    this.engine.setAutoScroll(false);
    this.engine.setCrosshairMode('normal');
  }

  setTheme(theme: 'dark' | 'light') {
    this.widget.setTheme(chartThemes[theme]);
  }

  setContext(symbol: string, interval: ReviewTimeframe) {
    this.interval = interval;
    if (this.widget.getSymbol() !== symbol) void this.widget.setSymbol(symbol);
    if (this.widget.getTimeframe() !== timeframes[interval]) void this.widget.setTimeframe(timeframes[interval]);
    this.engine.setDataTimeframe(timeframes[interval]);
    this.engine.setAutoScale(true);
  }

  setBounds(min?: number, max?: number) {
    if (min == null || max == null) {
      if (this.boundsId) this.engine.removeIndicator(this.boundsId);
      this.boundsId = null;
    } else if (this.boundsId) {
      this.engine.updateIndicator(this.boundsId, { min, max });
    } else {
      if (!this.engine.getAvailableIndicators().some((item) => item.id === reviewBounds.descriptor.id)) this.engine.registerIndicator(reviewBounds);
      this.boundsId = this.engine.addIndicator(reviewBounds.descriptor.id, { min, max });
    }
  }

  setAnnotations(value: ChartAnnotations) {
    this.annotations = value;
    this.engine.requestRender();
  }

  setSessionBands(config: SessionBandsConfig | null) {
    this.sessionBandsConfig = config;
    this.engine.requestRender();
  }

  setBarCount(config: BarCountConfig | null) {
    this.barCountConfig = config;
    this.engine.requestRender();
  }

  setPriceAxisAddButton(visible: boolean) {
    this.engine.setPriceAxisAddButton(visible);
  }

  private render(ctx: CanvasRenderingContext2D, context: OverlayRenderContext) {
    const { viewport, data } = context;
    const { chartRect: rect, offset, barWidth, barSpacing, priceRange } = viewport;
    const unit = barWidth + barSpacing;
    if (unit <= 0 || rect.width <= 0) return;
    this.frame = data.length ? overlayScale(context) : undefined;
    const next = data.length ? { from: offset / unit - 0.5, to: (offset + rect.width) / unit - 0.5 } : null;
    const moved = next && (next.from !== this.range?.from || next.to !== this.range?.to);
    this.range = next;
    const programmed = this.pendingRange !== null;
    this.pendingRange = null;
    const geometry = [offset, barWidth, barSpacing, rect.width, rect.height, priceRange.min,
      priceRange.max, viewport.logScale, data.length, data[0]?.time, data.at(-1)?.time].join('/');
    if (geometry !== this.lastGeometry) {
      this.lastGeometry = geometry;
      this.listeners.forEach((listener) => listener(next));
      if (next && (moved || programmed)) this.onNavigate?.(next, programmed);
    }
    if (this.frame) {
      if (this.sessionBandsConfig) {
        this.sessionBandsRenderer.draw(ctx, context, this.frame, this.sessionBandsConfig);
      }
      if (this.annotations) {
        drawTradePrices(ctx, context, this.frame, this.annotations);
      }
      if (this.barCountConfig) {
        drawBarCounts(ctx, context, this.frame, this.barCountConfig);
      }
    }
  }

  chartElement() { return this.plot; }
  paneSize() { return this.engine.getPlotRect(); }
  width() { return this.paneSize().width; }
  getVisibleRange() { return this.engine.getVisibleTimeRange(); }
  getVisibleLogicalRange() { return this.pendingRange ?? this.range; }
  // Runs inside TradeCanvas's frame, also for vertical price-axis changes.
  // Update overlay geometry directly here; another animation frame trails the candles.
  subscribeVisibleLogicalRangeChange(listener: ViewListener) { this.listeners.add(listener); }
  unsubscribeVisibleLogicalRangeChange(listener: ViewListener) { this.listeners.delete(listener); }

  setVisibleLogicalRange(range: LogicalRange) {
    const data = this.engine.getData();
    if (!data.length) return;
    this.pendingRange = range;
    // The engine accepts inclusive bar centres; our ranges describe slot edges.
    this.engine.setVisibleRange(barIndexToTime(range.from + 0.5, data), barIndexToTime(range.to - 0.5, data));
  }

  logicalToCoordinate(index: number) { return this.frame?.indexToX(index) ?? null; }
  coordinateToLogical(x: number) { return this.frame?.xToIndex(x) ?? null; }
  coordinateToTime(x: number) {
    const index = this.coordinateToLogical(x);
    return index == null ? null : this.engine.getData()[index]?.time ?? null;
  }
  timeToCoordinate(ms: number) { return this.frame?.timeToX(ms) ?? null; }
  priceToCoordinate(price: number) { return this.frame?.priceToY(price) ?? null; }
  coordinateToPrice(y: number) { return this.frame?.yToPrice(y) ?? null; }
  destroy() {
    this.listeners.clear();
    this.stopIndicators();
    this.widget.destroy();
  }
}
