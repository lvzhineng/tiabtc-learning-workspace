import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Pencil,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { formatChartTime } from '@/chart/chart-time';
import { confirmDialog } from '@/ui/feedback/confirm';
import { toast } from '@/ui/feedback/toast';
import {
  computeIsolatedLiqPrice,
  computePositionRMultiple,
  computePositionRoePct,
  computeUnrealizedPnl,
  countSignificantDecimals,
  evaluatePositionBreakeven,
  formatSimPrice,
  formatSimUsdt,
  normalizeSimQuoteSource,
  simMarkKey,
} from './sim-math';
import type {
  SimAccountMetrics,
  SimCloseReason,
  SimEquityPoint,
  SimMarket,
  SimModifyOrderPayload,
  SimModifyPositionPayload,
  SimNavigateTarget,
  SimOrder,
  SimPosition,
  SimQuoteSource,
  SimSavedRecord,
  SimStateResponse,
  SimUpdateRecordPayload,
} from './sim-types';
import type { CloseSimPositionOptions } from './useSimTrading';

export type { SimNavigateTarget };
export type SimDrawerTab = 'positions' | 'orders' | 'history' | 'stats' | 'records';

interface SimTradingDrawerProps {
  currentMarket: SimMarket;
  currentQuoteSource: SimQuoteSource;
  currentSymbol: string;
  currentPricePrecision: number;
  currentMarkPrice?: number | null;
  replayCursorMs?: number | null;
  state: SimStateResponse | null;
  metrics: SimAccountMetrics | null;
  markPricesByKey: Record<string, number>;
  busy: boolean;
  mutating?: boolean;
  activeTab: SimDrawerTab;
  onActiveTabChange: (tab: SimDrawerTab) => void;
  drawerOpen: boolean;
  drawerHeight: number;
  onToggleOpen: () => void;
  onDrawerHeightChange: (height: number) => void;
  onNavigateTarget: (target: SimNavigateTarget) => void;
  onClosePosition: (
    positionId: string,
    options?: CloseSimPositionOptions
  ) => Promise<unknown>;
  onCloseAllPositions: () => Promise<unknown>;
  onModifyPosition: (
    positionId: string,
    payload: SimModifyPositionPayload
  ) => Promise<unknown>;
  onModifyOrder: (
    orderId: string,
    payload: SimModifyOrderPayload
  ) => Promise<unknown>;
  onCancelOrder: (orderId: string) => Promise<unknown>;
  onOpenSaveModal: () => void;
  inspectedRecord: SimSavedRecord | null;
  loadingRecord: boolean;
  overlayInspectedRecord: boolean;
  onToggleOverlayInspectedRecord: () => void;
  onEnableOverlayInspectedRecord: () => void;
  onInspectRecord: (recordId: string) => Promise<unknown>;
  onClearInspectedRecord: () => void;
  onUpdateRecord: (
    recordId: string,
    payload: SimUpdateRecordPayload
  ) => Promise<unknown>;
  onDeleteRecord: (recordId: string) => Promise<unknown>;
}

const MIN_DRAWER_HEIGHT = 170;
const MAX_DRAWER_HEIGHT = 520;

function formatSourceBadge(
  market: SimMarket,
  quoteSource?: SimQuoteSource | null
): { label: string; className: string } {
  const source = normalizeSimQuoteSource(market, quoteSource);
  if (source === 'bybit') {
    return { label: 'Bybit', className: 'sim-badge sim-badge-perp' };
  }
  if (source === 'exness') {
    return { label: 'Exness', className: 'sim-badge sim-badge-exness' };
  }
  return { label: 'Gate', className: 'sim-badge sim-badge-cfd' };
}

function formatCloseReason(reason: SimCloseReason | null): {
  label: string;
  className: string;
} {
  switch (reason) {
    case 'TP':
      return { label: '止盈', className: 'sim-badge sim-badge-reason-tp' };
    case 'SL':
      return { label: '止损', className: 'sim-badge sim-badge-reason-sl' };
    case 'LIQUIDATION':
      return { label: '强平', className: 'sim-badge sim-badge-reason-liq' };
    case 'TP_SL_CONFLICT_SL':
      return { label: '双触止损', className: 'sim-badge sim-badge-reason-conflict' };
    case 'ARCHIVE_CLOSE':
      return { label: '归档平仓', className: 'sim-badge' };
    case 'MANUAL':
    default:
      return { label: '手动', className: 'sim-badge' };
  }
}

function formatEquityEventLabel(eventType: string): string {
  switch (eventType) {
    case 'INIT':
      return '初始资金';
    case 'OPEN':
      return '开仓扣费';
    case 'LIMIT_FILL':
      return '限价成交';
    case 'STOP_FILL':
      return '突破成交';
    case 'PARTIAL_CLOSE':
      return '部分平仓';
    case 'TP':
      return '止盈平仓';
    case 'SL':
      return '止损平仓';
    case 'TP_SL_CONFLICT_SL':
      return '双触止损';
    case 'LIQUIDATION':
      return '触发强平';
    case 'ARCHIVE_CLOSE':
      return '归档平仓';
    case 'MANUAL':
      return '手动平仓';
    case 'SNAPSHOT':
      return '阶段快照';
    case 'LIVE':
      return '当前实时净值';
    default:
      return eventType || '账户变动';
  }
}

function formatCreatedAtBeijing(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return formatChartTime(parsed);
}

function formatShortTimeTick(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(tsMs));
    const m = parts.find((p) => p.type === 'month')?.value ?? '';
    const d = parts.find((p) => p.type === 'day')?.value ?? '';
    const h = parts.find((p) => p.type === 'hour')?.value ?? '';
    const min = parts.find((p) => p.type === 'minute')?.value ?? '';
    return `${m}-${d} ${h}:${min}`;
  } catch {
    return '';
  }
}

function formatPlainNumberInput(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '';
  const fixed = value.toFixed(10).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

function isPartiallyClosed(
  pos: Pick<SimPosition, 'quantity' | 'initialQuantity'>
): boolean {
  return pos.initialQuantity > 0 && pos.quantity < pos.initialQuantity - 1e-9;
}

function validatePositionTpSl(
  pos: SimPosition,
  tpRaw: string,
  slRaw: string,
  markPrice: number | undefined
): { tp: number | null; sl: number | null; error: string | null } {
  const tp = tpRaw.trim() === '' ? null : Number(tpRaw);
  const sl = slRaw.trim() === '' ? null : Number(slRaw);
  if (tp !== null && (!Number.isFinite(tp) || tp <= 0)) {
    return { tp, sl, error: '止盈价必须大于 0' };
  }
  if (sl !== null && (!Number.isFinite(sl) || sl <= 0)) {
    return { tp, sl, error: '止损价必须大于 0' };
  }
  const ref =
    markPrice != null && Number.isFinite(markPrice) && markPrice > 0
      ? markPrice
      : null;
  if (pos.side === 'LONG') {
    if (tp !== null && ref != null && tp <= ref) {
      return { tp, sl, error: '多单止盈需高于现价' };
    }
    if (sl !== null && ref != null && sl >= ref) {
      return { tp, sl, error: '多单止损需低于现价' };
    }
    if (sl !== null && pos.liqPrice > 0 && sl <= pos.liqPrice) {
      return { tp, sl, error: '止损须高于强平价' };
    }
    if (tp !== null && sl !== null && tp <= sl) {
      return { tp, sl, error: '止盈需高于止损' };
    }
  } else {
    if (tp !== null && ref != null && tp >= ref) {
      return { tp, sl, error: '空单止盈需低于现价' };
    }
    if (sl !== null && ref != null && sl <= ref) {
      return { tp, sl, error: '空单止损需高于现价' };
    }
    if (sl !== null && pos.liqPrice > 0 && sl >= pos.liqPrice) {
      return { tp, sl, error: '止损须低于强平价' };
    }
    if (tp !== null && sl !== null && tp >= sl) {
      return { tp, sl, error: '止盈需低于止损' };
    }
  }
  return { tp, sl, error: null };
}

function validateOrderEdit(
  order: SimOrder,
  limitRaw: string,
  tpRaw: string,
  slRaw: string,
  markPrice?: number
): {
  limitPrice: number;
  tp: number | null;
  sl: number | null;
  error: string | null;
} {
  const isStop = order.orderType === 'STOP';
  const priceLabel = isStop ? '触发价' : '限价';
  const limitPrice = Number(limitRaw);
  const tp = tpRaw.trim() === '' ? null : Number(tpRaw);
  const sl = slRaw.trim() === '' ? null : Number(slRaw);
  if (!Number.isFinite(limitPrice) || limitPrice <= 0) {
    return {
      limitPrice: 0,
      tp,
      sl,
      error: isStop ? '触发价格必须大于 0' : '委托限价必须大于 0',
    };
  }
  if (
    isStop &&
    markPrice != null &&
    Number.isFinite(markPrice) &&
    markPrice > 0
  ) {
    if (order.side === 'LONG' && limitPrice <= markPrice) {
      return { limitPrice, tp, sl, error: '多单突破价需高于现价' };
    }
    if (order.side === 'SHORT' && limitPrice >= markPrice) {
      return { limitPrice, tp, sl, error: '空单突破价需低于现价' };
    }
  }
  if (tp !== null && (!Number.isFinite(tp) || tp <= 0)) {
    return { limitPrice, tp, sl, error: '止盈价必须大于 0' };
  }
  if (sl !== null && (!Number.isFinite(sl) || sl <= 0)) {
    return { limitPrice, tp, sl, error: '止损价必须大于 0' };
  }
  const nextLiq = computeIsolatedLiqPrice(order.side, limitPrice, order.leverage);
  if (order.side === 'LONG') {
    if (tp !== null && tp <= limitPrice) {
      return { limitPrice, tp, sl, error: `多单止盈需高于${priceLabel}` };
    }
    if (sl !== null && sl >= limitPrice) {
      return { limitPrice, tp, sl, error: `多单止损需低于${priceLabel}` };
    }
    if (sl !== null && nextLiq > 0 && sl <= nextLiq) {
      return { limitPrice, tp, sl, error: '止损须高于强平价' };
    }
  } else {
    if (tp !== null && tp >= limitPrice) {
      return { limitPrice, tp, sl, error: `空单止盈需低于${priceLabel}` };
    }
    if (sl !== null && sl <= limitPrice) {
      return { limitPrice, tp, sl, error: `空单止损需高于${priceLabel}` };
    }
    if (sl !== null && nextLiq > 0 && sl >= nextLiq) {
      return { limitPrice, tp, sl, error: '止损须低于强平价' };
    }
  }
  return { limitPrice, tp, sl, error: null };
}

interface EquityCurveDatum {
  timeMs: number;
  equity: number;
  eventType: string;
  pnl: number;
  returnPct: number;
  drawdownAmount: number;
  drawdownPct: number;
}

function getPositionBreakevenPrecision(
  pos: Pick<SimPosition, 'symbol' | 'entryPrice'>,
  currentSymbol: string,
  currentPricePrecision: number
): number {
  return pos.symbol === currentSymbol
    ? Math.min(10, Math.max(0, Math.round(currentPricePrecision)))
    : Math.min(10, Math.max(countSignificantDecimals(pos.entryPrice) + 2, 2));
}

function SimEquityCurveSvg({
  points,
  initialBalance,
  currentEquity,
  liveTimeMs,
}: {
  points: readonly SimEquityPoint[];
  initialBalance: number;
  currentEquity?: number;
  liveTimeMs?: number | null;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 560, height: 132 });
  const [tooltipHeight, setTooltipHeight] = useState(104);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const uid = useId().replace(/:/g, '');

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nextW = Math.max(96, Math.round(rect.width));
      const nextH = Math.max(96, Math.round(rect.height));
      setSize((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH }
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (hoverIdx == null || !tooltipRef.current) return;
    const measured = Math.ceil(tooltipRef.current.offsetHeight);
    if (measured > 0 && measured !== tooltipHeight) {
      setTooltipHeight(measured);
    }
  }, [hoverIdx, tooltipHeight]);

  const data = useMemo<EquityCurveDatum[]>(() => {
    const raw: Array<{ timeMs: number; equity: number; eventType: string }> = [];
    for (const pt of points) {
      if (!Number.isFinite(pt.equity)) continue;
      raw.push({
        timeMs: pt.timeMs,
        equity: pt.equity,
        eventType: pt.eventType || 'CLOSE',
      });
    }
    const fallbackLiveTime =
      liveTimeMs != null && Number.isFinite(liveTimeMs) && liveTimeMs > 0
        ? liveTimeMs
        : null;
    if (raw.length === 0) {
      raw.push({
        timeMs: fallbackLiveTime ?? Date.now(),
        equity: initialBalance,
        eventType: 'INIT',
      });
    }
    if (
      currentEquity != null &&
      Number.isFinite(currentEquity) &&
      Math.abs(raw[raw.length - 1].equity - currentEquity) > 0.01
    ) {
      const lastPointTime = raw[raw.length - 1].timeMs;
      raw.push({
        timeMs:
          fallbackLiveTime != null
            ? Math.max(fallbackLiveTime, lastPointTime)
            : lastPointTime > 0
              ? lastPointTime
              : Date.now(),
        equity: currentEquity,
        eventType: 'LIVE',
      });
    }
    if (raw.length === 1) {
      raw.push({ ...raw[0] });
    }

    let peak =
      Number.isFinite(initialBalance) && initialBalance > 0
        ? initialBalance
        : raw[0].equity;
    return raw.map((item) => {
      if (item.equity > peak) peak = item.equity;
      const drawdownAmount = Math.max(0, peak - item.equity);
      const drawdownPct = peak > 0 ? (drawdownAmount / peak) * 100 : 0;
      const pnl = item.equity - initialBalance;
      const returnPct = initialBalance > 0 ? (pnl / initialBalance) * 100 : 0;
      return {
        timeMs: item.timeMs,
        equity: item.equity,
        eventType: item.eventType,
        pnl,
        returnPct,
        drawdownAmount,
        drawdownPct,
      };
    });
  }, [points, initialBalance, currentEquity, liveTimeMs]);

  const { width, height } = size;
  const padLeft = 64;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 22;
  const plotW = Math.max(12, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);

  const values = data.map((d) => d.equity);
  const minVal = Math.min(initialBalance, ...values);
  const maxVal = Math.max(initialBalance, ...values);
  const rawSpan = maxVal - minVal;
  const padSpan =
    rawSpan > 1 ? rawSpan * 0.14 : Math.max(100, initialBalance * 0.02);
  const yMin = minVal >= 0 ? Math.max(0, minVal - padSpan) : minVal - padSpan;
  const yMax = maxVal + padSpan;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const toX = (idx: number) =>
    padLeft + (data.length <= 1 ? 0 : (idx / (data.length - 1)) * plotW);
  const toY = (val: number) => padTop + ((yMax - val) / ySpan) * plotH;

  const linePath = data
    .map((d, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(d.equity).toFixed(1)}`)
    .join(' ');
  const baseY = toY(initialBalance);
  const lastDatum = data[data.length - 1];
  const isUp = lastDatum.equity >= initialBalance;
  const strokeColor = isUp ? 'var(--accent-green)' : 'var(--accent-red)';
  const gradId = `simCurveGrad-${uid}`;
  const areaPath = `${linePath} L ${toX(data.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${toX(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const yTicks = useMemo(() => {
    const mid = (yMin + yMax) / 2;
    return [yMax, mid, yMin];
  }, [yMin, yMax]);

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) {
      setHoverIdx(null);
      return;
    }
    const relX = (e.clientX - rect.left) * (width / rect.width);
    if (relX < padLeft - 8 || relX > width - padRight + 8) {
      setHoverIdx(null);
      return;
    }
    const ratio = Math.max(0, Math.min(1, (relX - padLeft) / plotW));
    const idx = Math.round(ratio * (data.length - 1));
    setHoverIdx(Math.max(0, Math.min(data.length - 1, idx)));
  };

  const hovered = hoverIdx != null ? data[hoverIdx] : null;
  const hoveredX = hoverIdx != null ? toX(hoverIdx) : 0;
  const hoveredY = hovered != null ? toY(hovered.equity) : 0;
  const tooltipMargin = 4;
  const effectiveTooltipWidth = Math.min(186, Math.max(0, width - tooltipMargin * 2));
  const tooltipOnLeft = hoveredX > width * 0.6;
  const tooltipLeft = tooltipOnLeft
    ? Math.max(tooltipMargin, hoveredX - effectiveTooltipWidth - 10)
    : Math.min(
        Math.max(tooltipMargin, width - effectiveTooltipWidth - tooltipMargin),
        hoveredX + 12
      );
  const maxTooltipTop = Math.max(tooltipMargin, height - tooltipHeight - tooltipMargin);
  const flipTooltipAbove =
    hoveredY > height * 0.52 || hoveredY + tooltipHeight * 0.65 > height - tooltipMargin;
  const rawTooltipTop = flipTooltipAbove
    ? hoveredY - tooltipHeight - 8
    : hoveredY - 12;
  const tooltipTop = Math.max(tooltipMargin, Math.min(maxTooltipTop, rawTooltipTop));

  const firstTimeLabel = formatShortTimeTick(data[0]?.timeMs);
  const lastTimeLabel = formatShortTimeTick(lastDatum?.timeMs);
  const midTimeLabel =
    data.length >= 4
      ? formatShortTimeTick(data[Math.floor(data.length / 2)].timeMs)
      : '';

  return (
    <div ref={containerRef} className="sim-curve-container">
      <svg
        className="sim-curve-svg"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="模拟账户资金曲线"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.26" />
            <stop offset="85%" stopColor={strokeColor} stopOpacity="0.03" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Horizontal grid ticks */}
        {yTicks.map((tick, idx) => {
          const y = toY(tick);
          return (
            <g key={idx}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="var(--border-subtle)"
                strokeWidth={1}
              />
              <text
                x={padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                fontSize="10"
                fill="var(--text-muted)"
                fontFamily="var(--font-mono)"
              >
                {tick.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}
              </text>
            </g>
          );
        })}

        {/* Initial balance dashed reference line */}
        <line
          x1={padLeft}
          x2={width - padRight}
          y1={baseY}
          y2={baseY}
          stroke="var(--border-active)"
          strokeDasharray="4 4"
          strokeWidth={1}
        />

        {/* Area & Line */}
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth={2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        {/* Subtle end dot when not hovering */}
        {hovered == null && (
          <circle
            cx={toX(data.length - 1)}
            cy={toY(lastDatum.equity)}
            r={3.5}
            fill={strokeColor}
            stroke="var(--bg-dark-800)"
            strokeWidth={1.5}
          />
        )}

        {/* Interactive crosshair & focus point */}
        {hovered != null && (
          <g className="sim-curve-crosshair">
            <line
              x1={hoveredX}
              x2={hoveredX}
              y1={padTop}
              y2={padTop + plotH}
              stroke="var(--border-active)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <line
              x1={padLeft}
              x2={width - padRight}
              y1={hoveredY}
              y2={hoveredY}
              stroke="var(--border-active)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <circle
              cx={hoveredX}
              cy={hoveredY}
              r={7}
              fill={strokeColor}
              fillOpacity={0.22}
            />
            <circle
              cx={hoveredX}
              cy={hoveredY}
              r={3.5}
              fill={strokeColor}
              stroke="var(--bg-dark-800)"
              strokeWidth={1.6}
            />
          </g>
        )}

        {/* X-axis concise time ticks */}
        {firstTimeLabel && (
          <text
            x={padLeft}
            y={height - 5}
            textAnchor="start"
            fontSize="10"
            fill="var(--text-muted)"
            fontFamily="var(--font-mono)"
          >
            {firstTimeLabel}
          </text>
        )}
        {midTimeLabel && width >= 420 && (
          <text
            x={padLeft + plotW / 2}
            y={height - 5}
            textAnchor="middle"
            fontSize="10"
            fill="var(--text-muted)"
            fontFamily="var(--font-mono)"
          >
            {midTimeLabel}
          </text>
        )}
        {lastTimeLabel && lastTimeLabel !== firstTimeLabel && plotW >= 150 && (
          <text
            x={width - padRight}
            y={height - 5}
            textAnchor="end"
            fontSize="10"
            fill="var(--text-muted)"
            fontFamily="var(--font-mono)"
          >
            {lastTimeLabel}
          </text>
        )}
      </svg>

      {hovered != null && (
        <div
          ref={tooltipRef}
          className="sim-curve-tooltip"
          style={{
            left: tooltipLeft,
            top: tooltipTop,
          }}
        >
          <div className="sim-curve-tooltip-head">
            <span className="sim-curve-tooltip-event">
              {formatEquityEventLabel(hovered.eventType)}
            </span>
            <span className="sim-mono sim-muted">
              {formatChartTime(hovered.timeMs)}
            </span>
          </div>
          <div className="sim-curve-tooltip-row">
            <span>账户净值</span>
            <strong className="sim-mono">{formatSimUsdt(hovered.equity)} USDT</strong>
          </div>
          <div className="sim-curve-tooltip-row">
            <span>累计收益</span>
            <strong
              className={`sim-mono ${
                hovered.pnl > 0
                  ? 'sim-pos'
                  : hovered.pnl < 0
                    ? 'sim-neg'
                    : ''
              }`}
            >
              {formatSimUsdt(hovered.pnl, true)} U ({hovered.returnPct > 0 ? '+' : ''}
              {hovered.returnPct.toFixed(2)}%)
            </strong>
          </div>
          <div className="sim-curve-tooltip-row">
            <span>当前回撤</span>
            <strong
              className={`sim-mono ${
                hovered.drawdownAmount > 0.005 ? 'sim-neg' : 'sim-muted'
              }`}
            >
              {hovered.drawdownAmount > 0.005
                ? `-${hovered.drawdownPct.toFixed(2)}% (-${formatSimUsdt(hovered.drawdownAmount)} U)`
                : '0.00%'}
            </strong>
          </div>
        </div>
      )}
    </div>
  );
}

export function SimTradingDrawer({
  currentMarket,
  currentQuoteSource,
  currentSymbol,
  currentPricePrecision,
  currentMarkPrice,
  replayCursorMs,
  state,
  metrics,
  markPricesByKey,
  busy,
  mutating,
  activeTab,
  onActiveTabChange,
  drawerOpen,
  drawerHeight,
  onToggleOpen,
  onDrawerHeightChange,
  onNavigateTarget,
  onClosePosition,
  onCloseAllPositions,
  onModifyPosition,
  onModifyOrder,
  onCancelOrder,
  onOpenSaveModal,
  inspectedRecord,
  loadingRecord,
  overlayInspectedRecord,
  onToggleOverlayInspectedRecord,
  onEnableOverlayInspectedRecord,
  onInspectRecord,
  onClearInspectedRecord,
  onUpdateRecord,
  onDeleteRecord,
}: SimTradingDrawerProps) {
  const [dragging, setDragging] = useState(false);
  const [dragHeight, setDragHeight] = useState<number | null>(null);

  // Inline TP/SL edit state for open positions
  const [editingTpSlId, setEditingTpSlId] = useState<string | null>(null);
  const [editTpVal, setEditTpVal] = useState('');
  const [editSlVal, setEditSlVal] = useState('');

  // Inline order edit state (limit price + TP/SL) for pending orders
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editOrderLimitVal, setEditOrderLimitVal] = useState('');
  const [editOrderTpVal, setEditOrderTpVal] = useState('');
  const [editOrderSlVal, setEditOrderSlVal] = useState('');

  // Inline note edit state (shared for open and closed positions)
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteVal, setEditNoteVal] = useState('');

  // Saved record detail edit state
  const [recordTitleInput, setRecordTitleInput] = useState('');
  const [recordNoteInput, setRecordNoteInput] = useState('');

  const dragStartYRef = useRef(0);
  const dragStartHeightRef = useRef(drawerHeight);
  const dragHeightRef = useRef(drawerHeight);

  useEffect(() => {
    if (!inspectedRecord) return;
    setRecordTitleInput(inspectedRecord.title);
    setRecordNoteInput(inspectedRecord.summaryNote);
  }, [inspectedRecord]);

  // Drag-to-resize handler: update local height during drag and persist once on mouseup
  useEffect(() => {
    if (!dragging) return;
    let finished = false;
    const finishDrag = () => {
      if (finished) return;
      finished = true;
      setDragging(false);
      setDragHeight(null);
      if (dragHeightRef.current !== dragStartHeightRef.current) {
        onDrawerHeightChange(dragHeightRef.current);
      }
    };
    const handlePointerMove = (e: MouseEvent) => {
      if ((e.buttons & 1) === 0) {
        finishDrag();
        return;
      }
      const delta = dragStartYRef.current - e.clientY;
      const nextHeight = Math.max(
        MIN_DRAWER_HEIGHT,
        Math.min(MAX_DRAWER_HEIGHT, Math.round(dragStartHeightRef.current + delta))
      );
      dragHeightRef.current = nextHeight;
      setDragHeight(nextHeight);
    };
    window.addEventListener('mousemove', handlePointerMove);
    window.addEventListener('mouseup', finishDrag);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('mousemove', handlePointerMove);
      window.removeEventListener('mouseup', finishDrag);
      window.removeEventListener('blur', finishDrag);
    };
  }, [dragging, onDrawerHeightChange]);

  const openPositions = state?.openPositions ?? [];
  const pendingOrders = state?.pendingOrders ?? [];
  const closedPositions = state?.closedPositions ?? [];
  const savedRecords = state?.savedRecords ?? [];
  const feeTaker = state?.account.feeTaker ?? 0.00055;

  const handleTabClick = (tab: SimDrawerTab) => {
    onActiveTabChange(tab);
    if (!drawerOpen) onToggleOpen();
  };

  const startEditTpSl = (pos: SimPosition) => {
    setEditingNoteId(null);
    setEditingTpSlId(pos.id);
    setEditTpVal(formatPlainNumberInput(pos.tpPrice));
    setEditSlVal(formatPlainNumberInput(pos.slPrice));
  };

  const saveEditTpSl = async (
    pos: SimPosition,
    markPrice: number | undefined
  ) => {
    const check = validatePositionTpSl(pos, editTpVal, editSlVal, markPrice);
    if (check.error) {
      toast.error(check.error);
      return;
    }
    try {
      await onModifyPosition(pos.id, { tpPrice: check.tp, slPrice: check.sl });
      setEditingTpSlId(null);
      toast.success('止盈止损已更新');
    } catch {
      // handled by hook
    }
  };

  const handleBreakevenClick = async (
    pos: SimPosition,
    markPrice: number | undefined
  ) => {
    const be = evaluatePositionBreakeven(
      pos,
      markPrice,
      feeTaker,
      getPositionBreakevenPrecision(pos, currentSymbol, currentPricePrecision)
    );
    if (!be.canApply) {
      toast.info(be.disabledReason ?? '当前无法设置保本止损');
      return;
    }
    try {
      await onModifyPosition(pos.id, { slPrice: be.breakevenPrice });
      toast.success(
        `已将 ${pos.symbol} 止损移至保本价 ${formatSimPrice(be.breakevenPrice, pos.symbol, currentSymbol, currentPricePrecision)}`
      );
    } catch {
      // handled by hook
    }
  };

  const startEditOrder = (order: SimOrder) => {
    setEditingOrderId(order.id);
    setEditOrderLimitVal(formatPlainNumberInput(order.limitPrice));
    setEditOrderTpVal(formatPlainNumberInput(order.tpPrice));
    setEditOrderSlVal(formatPlainNumberInput(order.slPrice));
  };

  const saveEditOrder = async (order: SimOrder, markPrice?: number) => {
    const check = validateOrderEdit(
      order,
      editOrderLimitVal,
      editOrderTpVal,
      editOrderSlVal,
      markPrice
    );
    if (check.error) {
      toast.error(check.error);
      return;
    }
    try {
      await onModifyOrder(order.id, {
        limitPrice: check.limitPrice,
        tpPrice: check.tp,
        slPrice: check.sl,
        ...(order.orderType === 'STOP' &&
        markPrice != null &&
        Number.isFinite(markPrice) &&
        markPrice > 0
          ? { markPrice }
          : {}),
      });
      setEditingOrderId(null);
      toast.success(order.orderType === 'STOP' ? '突破挂单已更新' : '限价挂单已更新');
    } catch {
      // handled by hook
    }
  };

  const startEditNote = (pos: SimPosition) => {
    setEditingTpSlId(null);
    setEditingNoteId(pos.id);
    setEditNoteVal(pos.note || '');
  };

  const saveEditNote = async (posId: string) => {
    try {
      await onModifyPosition(posId, { note: editNoteVal.trim() });
      setEditingNoteId(null);
      toast.success('备注已保存');
    } catch {
      // handled by hook
    }
  };

  const handleCloseAllClick = async () => {
    const ok = await confirmDialog({
      title: '一键全部平仓',
      message: `确认按各品种最后一次回放报价平掉全部 ${openPositions.length} 笔模拟持仓？`,
      confirmText: '全部平仓',
      cancelText: '取消',
      isDanger: true,
    });
    if (!ok) return;
    try {
      await onCloseAllPositions();
      toast.success('已平掉全部持仓');
    } catch {
      // handled by hook
    }
  };

  const handleDeleteRecordClick = async (record: SimSavedRecord) => {
    const ok = await confirmDialog({
      title: '删除模拟记录',
      message: `确认删除「${record.title}」？删除后无法恢复。`,
      confirmText: '删除',
      cancelText: '取消',
      isDanger: true,
    });
    if (!ok) return;
    try {
      await onDeleteRecord(record.id);
      toast.success('模拟记录已删除');
    } catch {
      // handled by hook
    }
  };

  const handleSaveRecordMeta = async () => {
    if (!inspectedRecord) return;
    const trimmed = recordTitleInput.trim();
    if (!trimmed) {
      toast.error('标题不能为空');
      return;
    }
    try {
      await onUpdateRecord(inspectedRecord.id, {
        title: trimmed,
        summaryNote: recordNoteInput.trim(),
      });
      toast.success('记录信息已更新');
    } catch {
      // handled by hook
    }
  };

  const stopInputKeys = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
        target.isContentEditable)
    ) {
      e.stopPropagation();
    }
  };

  const renderedDrawerHeight =
    dragging && dragHeight != null ? dragHeight : drawerHeight;

  return (
    <section
      className={`sim-drawer${drawerOpen ? '' : ' is-collapsed'}`}
      style={{ height: drawerOpen ? renderedDrawerHeight : 34 }}
      aria-label="模拟交易持仓与记录"
      onKeyDown={stopInputKeys}
    >
      {drawerOpen && (
        <div
          className={`sim-drawer-resize-handle${dragging ? ' is-dragging' : ''}`}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            dragStartYRef.current = e.clientY;
            dragStartHeightRef.current = drawerHeight;
            dragHeightRef.current = drawerHeight;
            setDragHeight(drawerHeight);
            setDragging(true);
          }}
          title="拖动调整高度"
        />
      )}

      <div className="sim-drawer-header">
        <div className="sim-drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={drawerOpen && activeTab === 'positions'}
            className={`sim-drawer-tab${drawerOpen && activeTab === 'positions' ? ' is-active' : ''}`}
            onClick={() => handleTabClick('positions')}
          >
            <span>当前持仓</span>
            <span className="sim-tab-count">{openPositions.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerOpen && activeTab === 'orders'}
            className={`sim-drawer-tab${drawerOpen && activeTab === 'orders' ? ' is-active' : ''}`}
            onClick={() => handleTabClick('orders')}
          >
            <span>当前挂单</span>
            <span className="sim-tab-count">{pendingOrders.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerOpen && activeTab === 'history'}
            className={`sim-drawer-tab${drawerOpen && activeTab === 'history' ? ' is-active' : ''}`}
            onClick={() => handleTabClick('history')}
          >
            <span>本次历史</span>
            <span className="sim-tab-count">{closedPositions.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerOpen && activeTab === 'stats'}
            className={`sim-drawer-tab${drawerOpen && activeTab === 'stats' ? ' is-active' : ''}`}
            onClick={() => handleTabClick('stats')}
          >
            <span>统计与曲线</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerOpen && activeTab === 'records'}
            className={`sim-drawer-tab${drawerOpen && activeTab === 'records' ? ' is-active' : ''}`}
            onClick={() => handleTabClick('records')}
          >
            <span>已保存记录</span>
            <span className="sim-tab-count">{savedRecords.length}</span>
          </button>
        </div>

        <div className="sim-drawer-right">
          {inspectedRecord && overlayInspectedRecord && (
            <button
              type="button"
              className="sim-mini-btn is-active"
              onClick={onClearInspectedRecord}
              title="当前正在图表叠加已保存记录的成交点，点击退出叠加"
            >
              <Eye size={11} />
              <span>叠加中: {inspectedRecord.title.slice(0, 12)}</span>
              <X size={11} />
            </button>
          )}
          {drawerOpen && activeTab === 'positions' && openPositions.length > 1 && (
            <button
              type="button"
              className="sim-mini-btn is-danger"
              onClick={() => void handleCloseAllClick()}
              disabled={busy}
            >
              全部平仓
            </button>
          )}
          <button
            type="button"
            className="sim-mini-btn is-accent"
            onClick={onOpenSaveModal}
            disabled={busy || !state}
            title="保存模拟交易记录"
          >
            <BookmarkPlus size={12} />
            <span>保存记录</span>
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            onClick={onToggleOpen}
            title={drawerOpen ? '折叠底部面板' : '展开底部面板'}
            aria-label={drawerOpen ? '折叠底部面板' : '展开底部面板'}
          >
            {drawerOpen ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
          </button>
        </div>
      </div>

      {drawerOpen && (
        <div className="sim-drawer-body">
          {/* TAB 1: ACTIVE POSITIONS */}
          {activeTab === 'positions' &&
            (openPositions.length === 0 ? (
              <div className="sim-empty-state">
                <span>当前无持仓</span>
                <small>在右侧模拟交易面板或价格轴 + 按钮下单，支持市价、限价与突破单。</small>
              </div>
            ) : (
              <div className="sim-table-wrap">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th>行情源 / 品种</th>
                      <th>方向</th>
                      <th>保证金</th>
                      <th>开仓价</th>
                      <th>标记价</th>
                      <th>强平价</th>
                      <th>未实现盈亏 / R</th>
                      <th>止盈 / 止损</th>
                      <th>备注</th>
                      <th className="sim-col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openPositions.map((pos) => {
                      const posSource = normalizeSimQuoteSource(
                        pos.market,
                        pos.quoteSource
                      );
                      const sourceBadge = formatSourceBadge(pos.market, posSource);
                      const mark =
                        markPricesByKey[simMarkKey(pos.market, pos.symbol, posSource)];
                      const uPnl = mark != null ? computeUnrealizedPnl(pos, mark) : 0;
                      const roe = mark != null ? computePositionRoePct(pos, mark) : 0;
                      const rMult =
                        mark != null ? computePositionRMultiple(pos, mark) : null;
                      const partial = isPartiallyClosed(pos);
                      const be = evaluatePositionBreakeven(
                        pos,
                        mark,
                        feeTaker,
                        getPositionBreakevenPrecision(
                          pos,
                          currentSymbol,
                          currentPricePrecision
                        )
                      );
                      const beTitle =
                        be.disabledReason ??
                        `一键将止损移至含双边手续费保本价 ${formatSimPrice(be.breakevenPrice, pos.symbol, currentSymbol, currentPricePrecision)}`;
                      const isCurrent =
                        pos.market === currentMarket &&
                        posSource === currentQuoteSource &&
                        pos.symbol === currentSymbol;
                      const isEditing = editingTpSlId === pos.id;
                      const isEditingNote = editingNoteId === pos.id;
                      const tpSlValidation = isEditing
                        ? validatePositionTpSl(pos, editTpVal, editSlVal, mark)
                        : null;

                      return (
                        <tr
                          key={pos.id}
                          className={isCurrent ? 'is-current-symbol' : undefined}
                        >
                          <td>
                            <button
                              type="button"
                              className="sim-symbol-link"
                              onClick={() =>
                                onNavigateTarget({
                                  market: pos.market,
                                  quoteSource: posSource,
                                  symbol: pos.symbol,
                                  timeMs: pos.openedAtMs,
                                })
                              }
                              title="点击切换到对应行情源并定位开仓位置"
                            >
                              <span className={sourceBadge.className}>
                                {sourceBadge.label}
                              </span>
                              <span>{pos.symbol}</span>
                            </button>
                          </td>
                          <td>
                            <span
                              className={`sim-badge ${
                                pos.side === 'LONG'
                                  ? 'sim-badge-long'
                                  : 'sim-badge-short'
                              }`}
                            >
                              {pos.side === 'LONG' ? '多' : '空'} {pos.leverage}x
                            </span>
                          </td>
                          <td className="sim-mono">{formatSimUsdt(pos.margin)} U</td>
                          <td className="sim-mono">
                            {formatSimPrice(
                              pos.entryPrice,
                              pos.symbol,
                              currentSymbol,
                              currentPricePrecision
                            )}
                          </td>
                          <td className="sim-mono">
                            {mark
                              ? formatSimPrice(
                                  mark,
                                  pos.symbol,
                                  currentSymbol,
                                  currentPricePrecision
                                )
                              : '请打开回放'}
                          </td>
                          <td className="sim-mono sim-warn">
                            {formatSimPrice(
                              pos.liqPrice,
                              pos.symbol,
                              currentSymbol,
                              currentPricePrecision
                            )}
                          </td>
                          <td>
                            <div className="sim-pnl-cell">
                              <div
                                className={`sim-mono ${
                                  mark
                                    ? uPnl > 0
                                      ? 'sim-pos'
                                      : uPnl < 0
                                        ? 'sim-neg'
                                        : ''
                                    : 'sim-muted'
                                }`}
                              >
                                {mark
                                  ? `${formatSimUsdt(uPnl, true)} U (${roe > 0 ? '+' : ''}${roe.toFixed(1)}%)`
                                  : '—'}
                                {rMult != null && (
                                  <span
                                    className={`sim-r-pill ${
                                      rMult > 0
                                        ? 'is-pos'
                                        : rMult < 0
                                          ? 'is-neg'
                                          : ''
                                    }`}
                                    title="当前盈亏对应的 R 倍数（含已分批平仓部分）"
                                  >
                                    {rMult > 0 ? '+' : ''}
                                    {rMult.toFixed(2)}R
                                  </span>
                                )}
                              </div>
                              {partial && (
                                <span
                                  className="sim-partial-realized sim-mono"
                                  title="分批平仓后已结算落袋净盈亏（含已扣手续费）"
                                >
                                  已实现{' '}
                                  <strong
                                    className={
                                      pos.realizedPnl > 0
                                        ? 'sim-pos'
                                        : pos.realizedPnl < 0
                                          ? 'sim-neg'
                                          : ''
                                    }
                                  >
                                    {formatSimUsdt(pos.realizedPnl, true)} U
                                  </strong>
                                </span>
                              )}
                            </div>
                          </td>
                          <td>
                            {isEditing ? (
                              <div className="sim-inline-edit-stack">
                                <div className="sim-inline-edit">
                                  <label className="sim-inline-field">
                                    <span className="sim-inline-tag is-tp">TP</span>
                                    <input
                                      type="number"
                                      step="any"
                                      className={`sim-inline-input sim-mono${
                                        tpSlValidation?.error ? ' is-invalid' : ''
                                      }`}
                                      value={editTpVal}
                                      onChange={(e) => setEditTpVal(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void saveEditTpSl(pos, mark);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          setEditingTpSlId(null);
                                        }
                                      }}
                                      placeholder="止盈"
                                      aria-label="编辑止盈价"
                                    />
                                  </label>
                                  <label className="sim-inline-field">
                                    <span className="sim-inline-tag is-sl">SL</span>
                                    <input
                                      type="number"
                                      step="any"
                                      className={`sim-inline-input sim-mono${
                                        tpSlValidation?.error ? ' is-invalid' : ''
                                      }`}
                                      value={editSlVal}
                                      onChange={(e) => setEditSlVal(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void saveEditTpSl(pos, mark);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          setEditingTpSlId(null);
                                        }
                                      }}
                                      placeholder="止损"
                                      aria-label="编辑止损价"
                                    />
                                  </label>
                                  <button
                                    type="button"
                                    className="sim-mini-btn is-primary"
                                    onClick={() => void saveEditTpSl(pos, mark)}
                                    disabled={busy || Boolean(tpSlValidation?.error)}
                                    title="保存 (Enter)"
                                  >
                                    <Check size={11} />
                                  </button>
                                  <button
                                    type="button"
                                    className="sim-mini-btn"
                                    onClick={() => setEditingTpSlId(null)}
                                    title="取消 (Esc)"
                                  >
                                    <X size={11} />
                                  </button>
                                </div>
                                {tpSlValidation?.error && (
                                  <span className="sim-inline-error">
                                    {tpSlValidation.error}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <div className="sim-inline-edit">
                                <span className="sim-mono">
                                  <span className="sim-pos">
                                    {pos.tpPrice != null
                                      ? formatSimPrice(
                                          pos.tpPrice,
                                          pos.symbol,
                                          currentSymbol,
                                          currentPricePrecision
                                        )
                                      : '—'}
                                  </span>
                                  {' / '}
                                  <span className="sim-neg">
                                    {pos.slPrice != null
                                      ? formatSimPrice(
                                          pos.slPrice,
                                          pos.symbol,
                                          currentSymbol,
                                          currentPricePrecision
                                        )
                                      : '—'}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => startEditTpSl(pos)}
                                  title="编辑止盈止损"
                                >
                                  <Pencil size={10} />
                                </button>
                              </div>
                            )}
                          </td>
                          <td>
                            {isEditingNote ? (
                              <div className="sim-inline-edit">
                                <input
                                  type="text"
                                  className="sim-inline-input sim-inline-note-input"
                                  value={editNoteVal}
                                  maxLength={300}
                                  onChange={(e) => setEditNoteVal(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void saveEditNote(pos.id);
                                    }
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingNoteId(null);
                                    }
                                  }}
                                  placeholder="持仓备注"
                                  aria-label="编辑持仓备注"
                                />
                                <button
                                  type="button"
                                  className="sim-mini-btn is-primary"
                                  disabled={busy}
                                  onClick={() => void saveEditNote(pos.id)}
                                  title="保存 (Enter)"
                                >
                                  <Check size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => setEditingNoteId(null)}
                                  title="取消 (Esc)"
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            ) : (
                              <div className="sim-inline-edit">
                                <span
                                  className="sim-note-cell"
                                  title={pos.note || '添加持仓备注'}
                                >
                                  {pos.note || '—'}
                                </span>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => startEditNote(pos)}
                                  title="编辑持仓备注"
                                >
                                  <Pencil size={10} />
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="sim-col-actions">
                            <div className="sim-row-actions">
                              <button
                                type="button"
                                className={`sim-mini-btn is-be${be.alreadyAtBreakeven ? ' is-already' : ''}`}
                                disabled={busy || !be.canApply}
                                onClick={() => void handleBreakevenClick(pos, mark)}
                                title={beTitle}
                              >
                                <ShieldCheck size={11} />
                                <span>{be.alreadyAtBreakeven ? '已保本' : '保本'}</span>
                              </button>
                              <button
                                type="button"
                                className="sim-mini-btn"
                                disabled={busy || !mark}
                                onClick={() =>
                                  void onClosePosition(pos.id, { ratio: 0.25 }).catch(() => {})
                                }
                              >
                                25%
                              </button>
                              <button
                                type="button"
                                className="sim-mini-btn"
                                disabled={busy || !mark}
                                onClick={() =>
                                  void onClosePosition(pos.id, { ratio: 0.5 }).catch(() => {})
                                }
                              >
                                50%
                              </button>
                              <button
                                type="button"
                                className="sim-mini-btn is-danger"
                                disabled={busy || !mark}
                                onClick={() =>
                                  void onClosePosition(pos.id, { ratio: 1 }).catch(() => {})
                                }
                              >
                                平仓
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}

          {/* TAB 2: PENDING ORDERS */}
          {activeTab === 'orders' &&
            (pendingOrders.length === 0 ? (
              <div className="sim-empty-state">
                <span>当前无待成交挂单</span>
                <small>在下单面板切换至「限价」或「突破」，或点击价格轴 + 按钮快捷挂单。</small>
              </div>
            ) : (
              <div className="sim-table-wrap">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th>行情源 / 品种</th>
                      <th>方向</th>
                      <th>委托 / 触发价</th>
                      <th>保证金</th>
                      <th>止盈 / 止损</th>
                      <th>下单时间</th>
                      <th className="sim-col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pendingOrders.map((ord) => {
                      const ordSource = normalizeSimQuoteSource(
                        ord.market,
                        ord.quoteSource
                      );
                      const sourceBadge = formatSourceBadge(ord.market, ordSource);
                      const isStopOrder = ord.orderType === 'STOP';
                      const isCurrentScope =
                        ord.market === currentMarket &&
                        ordSource === currentQuoteSource &&
                        ord.symbol === currentSymbol;
                      const ordMark =
                        isCurrentScope &&
                        currentMarkPrice != null &&
                        Number.isFinite(currentMarkPrice) &&
                        currentMarkPrice > 0
                          ? currentMarkPrice
                          : markPricesByKey[
                              simMarkKey(ord.market, ord.symbol, ordSource)
                            ];
                      const isEditing = editingOrderId === ord.id;
                      const orderValidation = isEditing
                        ? validateOrderEdit(
                            ord,
                            editOrderLimitVal,
                            editOrderTpVal,
                            editOrderSlVal,
                            ordMark
                          )
                        : null;
                      return (
                        <tr key={ord.id}>
                          <td>
                            <button
                              type="button"
                              className="sim-symbol-link"
                              onClick={() =>
                                onNavigateTarget({
                                  market: ord.market,
                                  quoteSource: ordSource,
                                  symbol: ord.symbol,
                                  timeMs: ord.createdAtMs,
                                })
                              }
                            >
                              <span className={sourceBadge.className}>
                                {sourceBadge.label}
                              </span>
                              <span>{ord.symbol}</span>
                            </button>
                          </td>
                          <td>
                            <span
                              className={`sim-badge ${
                                isStopOrder
                                  ? 'sim-badge-stop'
                                  : ord.side === 'LONG'
                                    ? 'sim-badge-long'
                                    : 'sim-badge-short'
                              }`}
                            >
                              {isStopOrder
                                ? ord.side === 'LONG'
                                  ? '突破多'
                                  : '突破空'
                                : ord.side === 'LONG'
                                  ? '限价多'
                                  : '限价空'}{' '}
                              {ord.leverage}x
                            </span>
                          </td>
                          <td className="sim-mono">
                            {isEditing ? (
                              <label className="sim-inline-field">
                                <span className="sim-inline-tag">
                                  {isStopOrder ? '触发' : '限价'}
                                </span>
                                <input
                                  type="number"
                                  step="any"
                                  className={`sim-inline-input sim-mono${
                                    orderValidation?.error ? ' is-invalid' : ''
                                  }`}
                                  value={editOrderLimitVal}
                                  onChange={(e) =>
                                    setEditOrderLimitVal(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void saveEditOrder(ord, ordMark);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingOrderId(null);
                                    }
                                  }}
                                  aria-label={isStopOrder ? '编辑触发价格' : '编辑委托限价'}
                                />
                              </label>
                            ) : (
                              formatSimPrice(
                                ord.limitPrice,
                                ord.symbol,
                                currentSymbol,
                                currentPricePrecision
                              )
                            )}
                          </td>
                          <td className="sim-mono">{formatSimUsdt(ord.margin)} U</td>
                          <td>
                            {isEditing ? (
                              <div className="sim-inline-edit-stack">
                                <div className="sim-inline-edit">
                                  <label className="sim-inline-field">
                                    <span className="sim-inline-tag is-tp">TP</span>
                                    <input
                                      type="number"
                                      step="any"
                                      className={`sim-inline-input sim-mono${
                                        orderValidation?.error ? ' is-invalid' : ''
                                      }`}
                                      value={editOrderTpVal}
                                      onChange={(e) =>
                                        setEditOrderTpVal(e.target.value)
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void saveEditOrder(ord, ordMark);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          setEditingOrderId(null);
                                        }
                                      }}
                                      placeholder="止盈"
                                      aria-label="编辑挂单止盈价"
                                    />
                                  </label>
                                  <label className="sim-inline-field">
                                    <span className="sim-inline-tag is-sl">SL</span>
                                    <input
                                      type="number"
                                      step="any"
                                      className={`sim-inline-input sim-mono${
                                        orderValidation?.error ? ' is-invalid' : ''
                                      }`}
                                      value={editOrderSlVal}
                                      onChange={(e) =>
                                        setEditOrderSlVal(e.target.value)
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault();
                                          void saveEditOrder(ord, ordMark);
                                        } else if (e.key === 'Escape') {
                                          e.preventDefault();
                                          setEditingOrderId(null);
                                        }
                                      }}
                                      placeholder="止损"
                                      aria-label="编辑挂单止损价"
                                    />
                                  </label>
                                </div>
                                {orderValidation?.error && (
                                  <span className="sim-inline-error">
                                    {orderValidation.error}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="sim-mono">
                                <span className="sim-pos">
                                  {ord.tpPrice != null
                                    ? formatSimPrice(
                                        ord.tpPrice,
                                        ord.symbol,
                                        currentSymbol,
                                        currentPricePrecision
                                      )
                                    : '—'}
                                </span>
                                {' / '}
                                <span className="sim-neg">
                                  {ord.slPrice != null
                                    ? formatSimPrice(
                                        ord.slPrice,
                                        ord.symbol,
                                        currentSymbol,
                                        currentPricePrecision
                                      )
                                    : '—'}
                                </span>
                              </span>
                            )}
                          </td>
                          <td className="sim-mono sim-muted">
                            {formatChartTime(ord.createdAtMs)}
                          </td>
                          <td className="sim-col-actions">
                            <div className="sim-row-actions">
                              {isEditing ? (
                                <>
                                  <button
                                    type="button"
                                    className="sim-mini-btn is-primary"
                                    disabled={
                                      busy || Boolean(orderValidation?.error)
                                    }
                                    onClick={() => void saveEditOrder(ord, ordMark)}
                                    title="保存修改 (Enter)"
                                  >
                                    <Check size={11} />
                                    <span>保存</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="sim-mini-btn"
                                    onClick={() => setEditingOrderId(null)}
                                    title="取消 (Esc)"
                                  >
                                    <X size={11} />
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="sim-mini-btn"
                                    disabled={busy}
                                    onClick={() => startEditOrder(ord)}
                                    title={
                                      isStopOrder
                                        ? '修改触发价及止盈止损'
                                        : '修改限价及止盈止损'
                                    }
                                  >
                                    <Pencil size={10} />
                                    <span>修改</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="sim-mini-btn is-danger"
                                    disabled={busy}
                                    onClick={() =>
                                      void onCancelOrder(ord.id).catch(() => {})
                                    }
                                  >
                                    撤单
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}

          {/* TAB 3: CLOSED TRADES HISTORY */}
          {activeTab === 'history' &&
            (closedPositions.length === 0 ? (
              <div className="sim-empty-state">
                <span>本轮暂无已平仓交易</span>
                <small>平仓或触发止盈/止损后，交易明细会显示在此处并可点击定位复盘。</small>
              </div>
            ) : (
              <div className="sim-table-wrap">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th>平仓时间</th>
                      <th>行情源 / 品种</th>
                      <th>方向</th>
                      <th>开仓 → 平仓</th>
                      <th>手续费</th>
                      <th>净盈亏 / R</th>
                      <th>原因</th>
                      <th>备注</th>
                    </tr>
                  </thead>
                  <tbody>
                    {closedPositions.map((pos) => {
                      const posSource = normalizeSimQuoteSource(
                        pos.market,
                        pos.quoteSource
                      );
                      const sourceBadge = formatSourceBadge(pos.market, posSource);
                      const rMult = computePositionRMultiple(pos);
                      const reasonInfo = formatCloseReason(pos.closeReason);
                      const totalFee = (pos.openFee || 0) + (pos.closeFee || 0);
                      const isEditingNote = editingNoteId === pos.id;
                      return (
                        <tr
                          key={pos.id}
                          className="is-clickable"
                          onClick={() => {
                            if (isEditingNote) return;
                            onNavigateTarget({
                              market: pos.market,
                              quoteSource: posSource,
                              symbol: pos.symbol,
                              timeMs: pos.openedAtMs,
                            });
                          }}
                          title="点击定位图表至该笔交易"
                        >
                          <td className="sim-mono sim-muted">
                            {formatChartTime(pos.closedAtMs ?? pos.openedAtMs)}
                          </td>
                          <td>
                            <span className="sim-symbol-link">
                              <span className={sourceBadge.className}>
                                {sourceBadge.label}
                              </span>
                              <span>{pos.symbol}</span>
                            </span>
                          </td>
                          <td>
                            <span
                              className={`sim-badge ${
                                pos.side === 'LONG'
                                  ? 'sim-badge-long'
                                  : 'sim-badge-short'
                              }`}
                            >
                              {pos.side === 'LONG' ? '多' : '空'} {pos.leverage}x
                            </span>
                          </td>
                          <td className="sim-mono">
                            {formatSimPrice(
                              pos.entryPrice,
                              pos.symbol,
                              currentSymbol,
                              currentPricePrecision
                            )}{' '}
                            →{' '}
                            {pos.exitPrice != null
                              ? formatSimPrice(
                                  pos.exitPrice,
                                  pos.symbol,
                                  currentSymbol,
                                  currentPricePrecision
                                )
                              : '—'}
                            {isPartiallyClosed(pos) && (
                              <span
                                className="sim-badge sim-badge-partial"
                                title="分批平仓加权均价"
                              >
                                分批
                              </span>
                            )}
                          </td>
                          <td className="sim-mono sim-muted">
                            {formatSimUsdt(totalFee)} U
                          </td>
                          <td
                            className={`sim-mono ${
                              pos.realizedPnl > 0
                                ? 'sim-pos'
                                : pos.realizedPnl < 0
                                  ? 'sim-neg'
                                  : ''
                            }`}
                          >
                            {formatSimUsdt(pos.realizedPnl, true)} U
                            {rMult != null && (
                              <span className="sim-muted">
                                {' '}
                                ({rMult > 0 ? '+' : ''}
                                {rMult.toFixed(2)}R)
                              </span>
                            )}
                          </td>
                          <td>
                            <span className={reasonInfo.className}>
                              {reasonInfo.label}
                            </span>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            {isEditingNote ? (
                              <div className="sim-inline-edit">
                                <input
                                  type="text"
                                  className="sim-inline-input sim-inline-note-input"
                                  value={editNoteVal}
                                  maxLength={300}
                                  onChange={(e) => setEditNoteVal(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void saveEditNote(pos.id);
                                    }
                                    if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingNoteId(null);
                                    }
                                  }}
                                  placeholder="输入交易备注"
                                  aria-label="编辑交易备注"
                                />
                                <button
                                  type="button"
                                  className="sim-mini-btn is-primary"
                                  disabled={busy}
                                  onClick={() => void saveEditNote(pos.id)}
                                >
                                  <Check size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => setEditingNoteId(null)}
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            ) : (
                              <div className="sim-inline-edit">
                                <span
                                  className="sim-note-cell"
                                  title={pos.note || '添加备注'}
                                >
                                  {pos.note || '—'}
                                </span>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => startEditNote(pos)}
                                  title="编辑备注"
                                >
                                  <Pencil size={10} />
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}

          {/* TAB 4: STATS & EQUITY CURVE */}
          {activeTab === 'stats' && (
            <div className="sim-stats-layout">
              <div className="sim-kpi-grid">
                <div
                  className={`sim-kpi-card ${
                    (metrics?.returnPct ?? 0) > 0
                      ? 'is-accent-pos'
                      : (metrics?.returnPct ?? 0) < 0
                        ? 'is-accent-neg'
                        : ''
                  }`}
                >
                  <span>总收益率</span>
                  <strong
                    className={`sim-mono ${
                      (metrics?.returnPct ?? 0) > 0
                        ? 'sim-pos'
                        : (metrics?.returnPct ?? 0) < 0
                          ? 'sim-neg'
                          : ''
                    }`}
                  >
                    {(metrics?.returnPct ?? 0) > 0 ? '+' : ''}
                    {(metrics?.returnPct ?? 0).toFixed(2)}%
                  </strong>
                  <small className="sim-mono">
                    {formatSimUsdt(metrics?.totalPnl ?? 0, true)} U
                  </small>
                </div>
                <div className="sim-kpi-card">
                  <span>胜率</span>
                  <strong className="sim-mono">
                    {(metrics?.winRatePct ?? 0).toFixed(1)}%
                  </strong>
                  <small className="sim-mono">
                    {metrics?.winCount ?? 0} 胜 / {metrics?.lossCount ?? 0} 负
                  </small>
                </div>
                <div className="sim-kpi-card">
                  <span>盈亏比 (PF)</span>
                  <strong className="sim-mono">
                    {metrics?.profitFactor != null
                      ? metrics.profitFactor.toFixed(2)
                      : (metrics?.winCount ?? 0) > 0
                        ? '∞'
                        : '—'}
                  </strong>
                  <small
                    className="sim-mono"
                    title={`均盈 ${formatSimUsdt(metrics?.avgWin ?? 0)} / 均亏 ${formatSimUsdt(metrics?.avgLoss ?? 0)}`}
                  >
                    均盈 {formatSimUsdt(metrics?.avgWin ?? 0)} / 均亏{' '}
                    {formatSimUsdt(metrics?.avgLoss ?? 0)}
                  </small>
                </div>
                <div className="sim-kpi-card is-accent-neg">
                  <span title="按成交时的账户余额和当前净值计算，不含逐根 K 线的浮盈浮亏历史">
                    最大回撤（成交点）
                  </span>
                  <strong className="sim-mono sim-neg">
                    -{(metrics?.maxDrawdownPct ?? 0).toFixed(2)}%
                  </strong>
                  <small className="sim-mono">
                    -{formatSimUsdt(metrics?.maxDrawdownAmount ?? 0)} U
                  </small>
                </div>
                <div className="sim-kpi-card">
                  <span>累计手续费</span>
                  <strong className="sim-mono">
                    {formatSimUsdt(metrics?.totalFees ?? 0)} U
                  </strong>
                  <small>含已开与已平仓</small>
                </div>
                <div className="sim-kpi-card">
                  <span>已平仓笔数</span>
                  <strong className="sim-mono">{metrics?.tradeCount ?? 0} 笔</strong>
                  <small>跨永续 + 全球市场</small>
                </div>
              </div>

              <div className="sim-curve-card">
                <div className="sim-curve-head">
                  <span>
                    资金曲线（初始{' '}
                    {formatSimUsdt(state?.account.initialBalance ?? 10000)} USDT）
                  </span>
                  <strong className="sim-mono">
                    当前 {formatSimUsdt(metrics?.equity ?? 10000)} USDT
                  </strong>
                </div>
                <div className="sim-curve-svg-wrap">
                  <SimEquityCurveSvg
                    points={state?.equityCurve ?? []}
                    initialBalance={state?.account.initialBalance ?? 10000}
                    currentEquity={metrics?.equity}
                    liveTimeMs={replayCursorMs}
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 5: SAVED RECORDS */}
          {activeTab === 'records' &&
            (inspectedRecord ? (
              <div className="sim-record-detail">
                <div className="sim-record-detail-bar">
                  <div className="sim-record-detail-left">
                    <button
                      type="button"
                      className="sim-mini-btn"
                      onClick={onClearInspectedRecord}
                    >
                      <ArrowLeft size={12} />
                      <span>返回列表</span>
                    </button>
                    <span className="sim-badge">
                      {inspectedRecord.saveMode === 'archive_reset'
                        ? '归档重置'
                        : '阶段快照'}
                    </span>
                    {inspectedRecord.markets.map((m) => (
                      <span
                        key={m}
                        className={`sim-badge ${
                          m === 'cfd' ? 'sim-badge-cfd' : 'sim-badge-perp'
                        }`}
                      >
                        {m === 'cfd' ? 'CFD' : '永续'}
                      </span>
                    ))}
                    <span className="sim-muted sim-mono" style={{ fontSize: 11 }}>
                      {formatCreatedAtBeijing(inspectedRecord.createdAt)}
                    </span>
                  </div>

                  <div className="sim-record-detail-right">
                    <button
                      type="button"
                      className={`sim-mini-btn${overlayInspectedRecord ? ' is-active' : ''}`}
                      onClick={onToggleOverlayInspectedRecord}
                    >
                      {overlayInspectedRecord ? <Eye size={12} /> : <EyeOff size={12} />}
                      <span>
                        {overlayInspectedRecord ? '正在图上叠加' : '在图上叠加该记录'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="sim-mini-btn is-danger"
                      disabled={mutating ?? busy}
                      onClick={() => void handleDeleteRecordClick(inspectedRecord)}
                    >
                      <Trash2 size={12} />
                      <span>删除</span>
                    </button>
                  </div>
                </div>

                {/* Editable Title & Summary Note */}
                <div className="sim-record-edit-grid">
                  <input
                    type="text"
                    className="ui-input"
                    value={recordTitleInput}
                    maxLength={120}
                    onChange={(e) => setRecordTitleInput(e.target.value)}
                    placeholder="记录标题"
                    aria-label="编辑记录标题"
                  />
                  <textarea
                    className="ui-input"
                    value={recordNoteInput}
                    maxLength={2000}
                    onChange={(e) => setRecordNoteInput(e.target.value)}
                    placeholder="复盘总结备注..."
                    aria-label="编辑复盘总结"
                  />
                  <button
                    type="button"
                    className="ui-btn ui-btn-primary"
                    disabled={mutating ?? busy}
                    onClick={() => void handleSaveRecordMeta()}
                  >
                    保存修改
                  </button>
                </div>

                {/* Saved Record Stats + Curve */}
                <div className="sim-stats-layout" style={{ padding: 0 }}>
                  <div className="sim-kpi-grid">
                    <div className="sim-kpi-card">
                      <span>期末净值</span>
                      <strong className="sim-mono">
                        {formatSimUsdt(inspectedRecord.finalEquity)} USDT
                      </strong>
                      <small
                        className={`sim-mono ${
                          inspectedRecord.realizedPnl > 0
                            ? 'sim-pos'
                            : inspectedRecord.realizedPnl < 0
                              ? 'sim-neg'
                              : ''
                        }`}
                      >
                        {formatSimUsdt(inspectedRecord.realizedPnl, true)} U (
                        {inspectedRecord.returnPct > 0 ? '+' : ''}
                        {inspectedRecord.returnPct.toFixed(2)}%)
                      </small>
                    </div>
                    <div className="sim-kpi-card">
                      <span>胜率 / 笔数</span>
                      <strong className="sim-mono">
                        {inspectedRecord.winRatePct.toFixed(1)}%
                      </strong>
                      <small className="sim-mono">
                        {inspectedRecord.winCount} 胜 / {inspectedRecord.lossCount} 负（共{' '}
                        {inspectedRecord.tradeCount} 笔）
                      </small>
                    </div>
                    <div className="sim-kpi-card">
                      <span>盈亏比 / 最大回撤</span>
                      <strong className="sim-mono">
                        {inspectedRecord.profitFactor != null
                          ? inspectedRecord.profitFactor.toFixed(2)
                          : inspectedRecord.winCount > 0
                            ? '∞'
                            : '—'}
                      </strong>
                      <small className="sim-mono sim-neg">
                        回撤 -{inspectedRecord.maxDrawdownPct.toFixed(2)}%
                      </small>
                    </div>
                    <div className="sim-kpi-card">
                      <span>累计手续费</span>
                      <strong className="sim-mono">
                        {formatSimUsdt(inspectedRecord.totalFees)} U
                      </strong>
                      <small className="sim-mono">
                        品种: {inspectedRecord.symbols.join(', ') || '—'}
                      </small>
                    </div>
                  </div>

                  <div className="sim-curve-card">
                    <div className="sim-curve-head">
                      <span>归档资金曲线</span>
                      <strong className="sim-mono">
                        {formatSimUsdt(inspectedRecord.initialBalance)} →{' '}
                        {formatSimUsdt(inspectedRecord.finalEquity)} USDT
                      </strong>
                    </div>
                    <div className="sim-curve-svg-wrap">
                      <SimEquityCurveSvg
                        points={inspectedRecord.equityCurve}
                        initialBalance={inspectedRecord.initialBalance}
                      />
                    </div>
                  </div>
                </div>

                {/* Frozen Trade Table */}
                {inspectedRecord.trades.length === 0 ? (
                  <div className="sim-empty-state">
                    <span>该记录不含已平仓交易明细</span>
                  </div>
                ) : (
                  <div className="sim-table-wrap">
                    <table className="sim-table">
                      <thead>
                        <tr>
                          <th>开仓时间</th>
                          <th>行情源 / 品种</th>
                          <th>方向</th>
                          <th>开仓 → 平仓</th>
                          <th>净盈亏 / R</th>
                          <th>原因</th>
                          <th>备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        {inspectedRecord.trades.map((trade) => {
                          const tradeSource = normalizeSimQuoteSource(
                            trade.market,
                            trade.quoteSource
                          );
                          const sourceBadge = formatSourceBadge(
                            trade.market,
                            tradeSource
                          );
                          const rMult = computePositionRMultiple(trade);
                          const reasonInfo = formatCloseReason(trade.closeReason);
                          return (
                            <tr
                              key={trade.id}
                              className="is-clickable"
                              onClick={() => {
                                onEnableOverlayInspectedRecord();
                                onNavigateTarget({
                                  market: trade.market,
                                  quoteSource: tradeSource,
                                  symbol: trade.symbol,
                                  timeMs: trade.openedAtMs,
                                  inspectRecordId: inspectedRecord.id,
                                });
                              }}
                              title="点击切换品种并定位该笔成交，同时在图上叠加记录"
                            >
                              <td className="sim-mono sim-muted">
                                {formatChartTime(trade.openedAtMs)}
                              </td>
                              <td>
                                <span className="sim-symbol-link">
                                  <span className={sourceBadge.className}>
                                    {sourceBadge.label}
                                  </span>
                                  <span>{trade.symbol}</span>
                                </span>
                              </td>
                              <td>
                                <span
                                  className={`sim-badge ${
                                    trade.side === 'LONG'
                                      ? 'sim-badge-long'
                                      : 'sim-badge-short'
                                  }`}
                                >
                                  {trade.side === 'LONG' ? '多' : '空'}{' '}
                                  {trade.leverage}x
                                </span>
                              </td>
                              <td className="sim-mono">
                                {formatSimPrice(
                                  trade.entryPrice,
                                  trade.symbol,
                                  currentSymbol,
                                  currentPricePrecision
                                )}{' '}
                                →{' '}
                                {trade.exitPrice != null
                                  ? formatSimPrice(
                                      trade.exitPrice,
                                      trade.symbol,
                                      currentSymbol,
                                      currentPricePrecision
                                    )
                                  : '—'}
                                {isPartiallyClosed(trade) && (
                                  <span
                                    className="sim-badge sim-badge-partial"
                                    title="分批平仓加权均价"
                                  >
                                    分批
                                  </span>
                                )}
                              </td>
                              <td
                                className={`sim-mono ${
                                  trade.realizedPnl > 0
                                    ? 'sim-pos'
                                    : trade.realizedPnl < 0
                                      ? 'sim-neg'
                                      : ''
                                }`}
                              >
                                {formatSimUsdt(trade.realizedPnl, true)} U
                                {rMult != null && (
                                  <span className="sim-muted">
                                    {' '}
                                    ({rMult > 0 ? '+' : ''}
                                    {rMult.toFixed(2)}R)
                                  </span>
                                )}
                              </td>
                              <td>
                                <span className={reasonInfo.className}>
                                  {reasonInfo.label}
                                </span>
                              </td>
                              <td className="sim-note-cell" title={trade.note}>
                                {trade.note || '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : loadingRecord ? (
              <div className="sim-empty-state">正在读取模拟记录详情…</div>
            ) : savedRecords.length === 0 ? (
              <div className="sim-empty-state">
                <span>暂无已保存的模拟记录</span>
                <small>
                  完成一轮模拟练习后，点击「保存记录」即可归档净值、交割明细与复盘总结。
                </small>
              </div>
            ) : (
              <div className="sim-records-list">
                {savedRecords.map((rec) => (
                  <div
                    key={rec.id}
                    className="sim-record-card"
                    role="button"
                    tabIndex={0}
                    onClick={() => void onInspectRecord(rec.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void onInspectRecord(rec.id);
                      }
                    }}
                  >
                    <div className="sim-record-card-top">
                      <span className="sim-record-card-title" title={rec.title}>
                        {rec.title}
                      </span>
                      <span className="sim-badge">
                        {rec.saveMode === 'archive_reset' ? '归档' : '快照'}
                      </span>
                    </div>
                    <div className="sim-record-card-meta">
                      <span className="sim-mono">
                        {formatCreatedAtBeijing(rec.createdAt)}
                      </span>
                      {rec.markets.map((m) => (
                        <span
                          key={m}
                          className={`sim-badge ${
                            m === 'cfd' ? 'sim-badge-cfd' : 'sim-badge-perp'
                          }`}
                        >
                          {m === 'cfd' ? 'CFD' : '永续'}
                        </span>
                      ))}
                    </div>
                    <div className="sim-record-card-metrics sim-mono">
                      <strong>{formatSimUsdt(rec.finalEquity)} USDT</strong>
                      <span
                        className={
                          rec.realizedPnl > 0
                            ? 'sim-pos'
                            : rec.realizedPnl < 0
                              ? 'sim-neg'
                              : 'sim-muted'
                        }
                      >
                        {formatSimUsdt(rec.realizedPnl, true)} U (
                        {rec.returnPct > 0 ? '+' : ''}
                        {rec.returnPct.toFixed(1)}%)
                      </span>
                      <span className="sim-muted">
                        {rec.tradeCount}笔 · {rec.winRatePct.toFixed(0)}%胜
                      </span>
                    </div>
                    {rec.summaryNote && (
                      <div className="sim-record-card-note" title={rec.summaryNote}>
                        {rec.summaryNote}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
        </div>
      )}
    </section>
  );
}
