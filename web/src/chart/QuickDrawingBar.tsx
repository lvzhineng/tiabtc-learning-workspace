import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Chart, DrawingToolType } from '@tradecanvas/chart';
import { readLocalUiState, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import '@/styles/quick-drawing-bar.css';

const STORAGE_KEY = 'tiabtc-drawing-quickbar-v1';
const CLAMP_MARGIN = 8;

type QuickToolId =
  | 'fibRetracement'
  | 'trendLine'
  | 'shortPosition'
  | 'longPosition'
  | 'dateAndPriceRange'
  | 'rectangle'
  | 'horizontalRay'
  | 'parallelChannel'
  | 'text'
  | 'volumeProfileRange'
  | 'arrowMarkUp'
  | 'arrowMarkDown'
  | 'brush'
  | 'rotatedRectangle'
  | 'barsPattern';

interface QuickToolDef {
  id: QuickToolId;
  nativeType: DrawingToolType;
  label: string;
  hint?: string;
  shortcut?: string;
  prepare?: (chart: Chart) => void;
  icon: ReactNode;
}

const TOOL_SHORTCUT_BY_CODE: Readonly<Record<string, QuickToolId>> = {
  KeyT: 'trendLine',
  KeyH: 'horizontalRay',
  KeyF: 'fibRetracement',
  KeyR: 'rectangle',
};

const KEY_TO_SHORTCUT_CODE: Readonly<Record<string, string>> = {
  t: 'KeyT',
  h: 'KeyH',
  f: 'KeyF',
  r: 'KeyR',
};

const QUICK_TOOLS: readonly QuickToolDef[] = [
  {
    id: 'fibRetracement',
    nativeType: 'fibRetracement',
    label: '斐波那契回撤',
    shortcut: 'Alt+F',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <line x1="3.5" y1="5" x2="18.5" y2="5" />
        <line x1="3.5" y1="9" x2="15.8" y2="9" />
        <circle cx="17.5" cy="9" r="1.7" className="qdb-dot" />
        <line x1="3.5" y1="13" x2="18.5" y2="13" />
        <circle cx="5.2" cy="17" r="1.7" className="qdb-dot" />
        <line x1="6.9" y1="17" x2="18.5" y2="17" />
      </svg>
    ),
  },
  {
    id: 'trendLine',
    nativeType: 'trendLine',
    label: '趋势线',
    shortcut: 'Alt+T',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="6.3" y1="15.7" x2="15.7" y2="6.3" />
        <circle cx="5" cy="17" r="1.8" className="qdb-dot" />
        <circle cx="17" cy="5" r="1.8" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'shortPosition',
    nativeType: 'riskReward',
    label: '空头头寸',
    hint: '空头头寸（自动定向做空）',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round">
        <circle cx="4.8" cy="5" r="1.6" className="qdb-dot" />
        <line x1="6.4" y1="5" x2="18.5" y2="5" />
        <line x1="3.5" y1="9.2" x2="18.5" y2="9.2" />
        <circle cx="4.8" cy="17" r="1.6" className="qdb-dot" />
        <line x1="6.4" y1="17" x2="18.5" y2="17" />
        <text x="11.2" y="15.1" textAnchor="middle" fill="currentColor" stroke="none" fontSize="6.8" fontWeight="700" fontFamily="inherit">S</text>
      </svg>
    ),
  },
  {
    id: 'longPosition',
    nativeType: 'riskReward',
    label: '多头头寸',
    hint: '多头头寸（自动定向做多）',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round">
        <circle cx="4.8" cy="5" r="1.6" className="qdb-dot" />
        <line x1="6.4" y1="5" x2="18.5" y2="5" />
        <line x1="3.5" y1="12.8" x2="18.5" y2="12.8" />
        <circle cx="4.8" cy="17" r="1.6" className="qdb-dot" />
        <line x1="6.4" y1="17" x2="18.5" y2="17" />
        <text x="11.2" y="11.2" textAnchor="middle" fill="currentColor" stroke="none" fontSize="6.8" fontWeight="700" fontFamily="inherit">L</text>
      </svg>
    ),
  },
  {
    id: 'dateAndPriceRange',
    nativeType: 'dateAndPriceRange',
    label: '日期与价格区间',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <rect x="4.5" y="5" width="13" height="12" rx="0.5" />
        <line x1="11" y1="14.5" x2="11" y2="7.2" />
        <polyline points="8.8,9.4 11,7.2 13.2,9.4" />
        <line x1="6.8" y1="11.2" x2="15.2" y2="11.2" />
        <polyline points="13.2,9.2 15.2,11.2 13.2,13.2" />
        <circle cx="4.5" cy="17" r="1.6" className="qdb-dot" />
        <circle cx="17.5" cy="5" r="1.6" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'rectangle',
    nativeType: 'rectangle',
    label: '矩形',
    shortcut: 'Alt+R',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <rect x="5" y="5.5" width="12" height="11" />
        <circle cx="5" cy="5.5" r="1.6" className="qdb-dot" />
        <circle cx="17" cy="5.5" r="1.6" className="qdb-dot" />
        <circle cx="5" cy="16.5" r="1.6" className="qdb-dot" />
        <circle cx="17" cy="16.5" r="1.6" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'horizontalRay',
    nativeType: 'horizontalRay',
    label: '水平射线',
    shortcut: 'Alt+H',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="7.3" y1="11" x2="18.5" y2="11" />
        <circle cx="5.5" cy="11" r="1.8" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'parallelChannel',
    nativeType: 'parallelChannel',
    label: '平行通道',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="6.3" y1="14.2" x2="14.7" y2="5.8" />
        <line x1="9.2" y1="17.2" x2="17.5" y2="8.8" />
        <circle cx="5" cy="15.5" r="1.7" className="qdb-dot" />
        <circle cx="16" cy="4.5" r="1.7" className="qdb-dot" />
        <circle cx="13.5" cy="12.8" r="1.7" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'text',
    nativeType: 'text',
    label: '文本',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.5 7V5.2h11V7" />
        <line x1="11" y1="5.2" x2="11" y2="16.8" />
        <line x1="8.5" y1="16.8" x2="13.5" y2="16.8" />
      </svg>
    ),
  },
  {
    id: 'volumeProfileRange',
    nativeType: 'volumeProfileRange',
    label: '固定区间成交量分布',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <line x1="5.2" y1="4.5" x2="5.2" y2="15.2" />
        <circle cx="5.2" cy="16.8" r="1.6" className="qdb-dot" />
        <rect x="5.2" y="6" width="4.2" height="2.4" />
        <rect x="5.2" y="8.4" width="6.8" height="2.6" />
        <rect x="5.2" y="11" width="3.5" height="2.2" />
        <line x1="16.8" y1="6.8" x2="16.8" y2="17.5" />
        <circle cx="16.8" cy="5.2" r="1.6" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'arrowMarkUp',
    nativeType: 'arrowMark',
    label: '向上箭头标记',
    prepare: (chart) => chart.setDrawingToolDefaults('arrowMark', { direction: 'up' }),
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M11 4.5l6 6.2h-3.6v6.8H8.6v-6.8H5l6-6.2z" />
      </svg>
    ),
  },
  {
    id: 'arrowMarkDown',
    nativeType: 'arrowMark',
    label: '向下箭头标记',
    prepare: (chart) => chart.setDrawingToolDefaults('arrowMark', { direction: 'down' }),
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M11 17.5l6-6.2h-3.6V4.5H8.6v6.8H5l6 6.2z" />
      </svg>
    ),
  },
  {
    id: 'brush',
    nativeType: 'brush',
    label: '画笔',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M17.8 4.2l-5.6 5.6" />
        <path d="M10.4 11.4c1.4-1.4 3.4-1.2 4.2.2.8 1.5.1 3.7-2.2 4.6-2.2.8-5.1.6-6.9.2 1.2-1.2 1.8-2.4 2.3-3.4.5-1 1.4-1.6 2.6-1.6z" />
      </svg>
    ),
  },
  {
    id: 'rotatedRectangle',
    nativeType: 'rotatedRectangle',
    label: '旋转矩形',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <polygon points="11.4,4.4 17.6,10.6 10.6,17.6 4.4,11.4" />
        <circle cx="11.4" cy="4.4" r="1.45" className="qdb-dot" />
        <circle cx="17.6" cy="10.6" r="1.45" className="qdb-dot" />
        <circle cx="10.6" cy="17.6" r="1.45" className="qdb-dot" />
        <circle cx="4.4" cy="11.4" r="1.45" className="qdb-dot" />
        <circle cx="7.9" cy="7.9" r="1.45" className="qdb-dot" />
        <circle cx="14.1" cy="14.1" r="1.45" className="qdb-dot" />
      </svg>
    ),
  },
  {
    id: 'barsPattern',
    nativeType: 'barsPattern',
    label: 'K线形态',
    icon: (
      <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <line x1="7.5" y1="4.5" x2="7.5" y2="7" />
        <rect x="6" y="7" width="3" height="7" />
        <line x1="7.5" y1="14" x2="7.5" y2="17" />
        <line x1="14" y1="5" x2="14" y2="8" />
        <rect x="12.5" y="8" width="3" height="6.5" />
        <line x1="14" y1="14.5" x2="14" y2="17.5" />
        <polyline points="4.8,12.5 8.5,11 12.2,12 18.2,8" />
        <circle cx="4.2" cy="12.7" r="1.35" className="qdb-dot" />
      </svg>
    ),
  },
];

interface StoredQuickBarState {
  left?: number;
  top?: number;
}

function loadPosition(): { left: number; top: number } | null {
  const stored = readLocalUiState(STORAGE_KEY) as StoredQuickBarState;
  return typeof stored.left === 'number' && Number.isFinite(stored.left) &&
    typeof stored.top === 'number' && Number.isFinite(stored.top)
    ? { left: stored.left, top: stored.top }
    : null;
}

function clampPosition(left: number, top: number, host: HTMLElement, bar: HTMLElement) {
  const maxLeft = Math.max(CLAMP_MARGIN, host.clientWidth - bar.offsetWidth - CLAMP_MARGIN);
  const maxTop = Math.max(CLAMP_MARGIN, host.clientHeight - bar.offsetHeight - CLAMP_MARGIN);
  return {
    left: Math.round(Math.min(maxLeft, Math.max(CLAMP_MARGIN, left))),
    top: Math.round(Math.min(maxTop, Math.max(CLAMP_MARGIN, top))),
  };
}

interface QuickDrawingBarProps {
  chart: Chart;
  host: HTMLElement;
  visible: boolean;
}

export const QuickDrawingBar = memo(function QuickDrawingBar({
  chart,
  host,
  visible,
}: QuickDrawingBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origLeft: number; origTop: number } | null>(null);
  const preferredIdRef = useRef<QuickToolId | null>(null);
  const pendingRiskRewardSideRef = useRef<'shortPosition' | 'longPosition' | null>(null);
  const [dragging, setDragging] = useState(false);
  const [activeId, setActiveId] = useState<QuickToolId | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(loadPosition);

  const resolveActiveId = useCallback((tool: DrawingToolType | null): QuickToolId | null => {
    if (!tool) return null;
    if (preferredIdRef.current) {
      const preferred = QUICK_TOOLS.find((item) => item.id === preferredIdRef.current);
      if (preferred?.nativeType === tool) return preferred.id;
    }
    if (tool === 'arrowMark') {
      const dir = chart.getDrawingToolDefaults('arrowMark')?.direction;
      return dir === 'down' ? 'arrowMarkDown' : 'arrowMarkUp';
    }
    if (tool === 'riskReward') {
      return preferredIdRef.current === 'shortPosition' ? 'shortPosition' : 'longPosition';
    }
    return QUICK_TOOLS.find((item) => item.nativeType === tool)?.id ?? null;
  }, [chart]);

  useEffect(() => {
    setActiveId(resolveActiveId(chart.getDrawingTool()));
    const onToolChange = ({ payload }: { payload: { tool?: DrawingToolType | null } }) => {
      const nextTool = payload?.tool ?? chart.getDrawingTool();
      if (!nextTool) {
        preferredIdRef.current = null;
        pendingRiskRewardSideRef.current = null;
      } else if (nextTool !== 'riskReward') {
        pendingRiskRewardSideRef.current = null;
      }
      setActiveId(resolveActiveId(nextTool));
    };
    const onDrawingCreate = ({
      payload,
    }: {
      payload: { id: string; type: string; drawn?: boolean };
    }) => {
      if (!payload?.drawn || payload.type !== 'riskReward') return;
      const desiredSide = pendingRiskRewardSideRef.current;
      pendingRiskRewardSideRef.current = null;
      if (!desiredSide) return;
      const created = chart.getDrawings().find((item) => item.id === payload.id);
      if (!created || created.anchors.length < 2) return;
      const [entry, stop] = created.anchors;
      const delta = Math.abs(entry.price - stop.price);
      if (!Number.isFinite(delta) || delta === 0) return;
      const needsFlip =
        (desiredSide === 'shortPosition' && stop.price < entry.price) ||
        (desiredSide === 'longPosition' && stop.price > entry.price);
      if (!needsFlip) return;
      const rawStopPrice =
        desiredSide === 'shortPosition'
          ? entry.price + delta
          : entry.price > 0 && entry.price - delta <= 0
            ? entry.price * 0.01
            : entry.price - delta;
      if (!Number.isFinite(rawStopPrice)) return;
      const roundedStopPrice = chart.roundPrice(rawStopPrice);
      const orientedStopPrice =
        Number.isFinite(roundedStopPrice) &&
        (desiredSide === 'shortPosition'
          ? roundedStopPrice > entry.price
          : roundedStopPrice < entry.price)
          ? roundedStopPrice
          : rawStopPrice;
      // Amend in-place within the creation undo step so a single Ctrl+Z
      // removes the drawing and persistence writes only the final orientation.
      chart.amendNewDrawing(created.id, {
        anchors: [entry, { ...stop, price: orientedStopPrice }],
      });
    };
    chart.on('drawingToolChange', onToolChange);
    chart.on('drawingCreate', onDrawingCreate);
    return () => {
      chart.off('drawingToolChange', onToolChange);
      chart.off('drawingCreate', onDrawingCreate);
    };
  }, [chart, resolveActiveId]);

  const placeWithinBounds = useCallback(() => {
    const bar = barRef.current;
    if (!bar || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    setPos((current) => {
      const base = current ?? {
        left: Math.round((host.clientWidth - bar.offsetWidth) / 2),
        top: 52,
      };
      const clamped = clampPosition(base.left, base.top, host, bar);
      if (current && current.left === clamped.left && current.top === clamped.top) return current;
      return clamped;
    });
  }, [host]);

  useEffect(() => {
    if (!visible) return;
    const frame = window.requestAnimationFrame(placeWithinBounds);
    const observer = new ResizeObserver(placeWithinBounds);
    observer.observe(host);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [host, visible, placeWithinBounds]);

  const handleGripPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !barRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    const currentLeft = pos?.left ?? barRef.current.offsetLeft;
    const currentTop = pos?.top ?? barRef.current.offsetTop;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origLeft: currentLeft,
      origTop: currentTop,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const handleGripPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const bar = barRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !bar) return;
    const next = clampPosition(
      drag.origLeft + (event.clientX - drag.startX),
      drag.origTop + (event.clientY - drag.startY),
      host,
      bar
    );
    setPos(next);
  };

  const handleGripPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const bar = barRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (bar) {
      const finalPos = clampPosition(
        drag.origLeft + (event.clientX - drag.startX),
        drag.origTop + (event.clientY - drag.startY),
        host,
        bar
      );
      setPos(finalPos);
      const prev = readLocalUiState(STORAGE_KEY);
      writeLocalUiState(STORAGE_KEY, { ...prev, left: finalPos.left, top: finalPos.top });
    }
  };

  const handlePickTool = useCallback((tool: QuickToolDef) => {
    if (activeId === tool.id && chart.getDrawingTool() === tool.nativeType) {
      preferredIdRef.current = null;
      pendingRiskRewardSideRef.current = null;
      chart.setDrawingTool(null);
      setActiveId(null);
      return;
    }
    preferredIdRef.current = tool.id;
    pendingRiskRewardSideRef.current =
      tool.id === 'shortPosition' || tool.id === 'longPosition' ? tool.id : null;
    tool.prepare?.(chart);
    chart.setDrawingTool(tool.nativeType);
    setActiveId(tool.id);
  }, [activeId, chart]);

  useEffect(() => {
    if (!visible) return;
    const handleShortcutKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        document.querySelector('[aria-modal="true"]') ||
        host.getClientRects().length === 0
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          target.closest('input, textarea, select, [role="dialog"], [role="menu"]'))
      ) {
        return;
      }
      const code = event.code || KEY_TO_SHORTCUT_CODE[event.key.toLowerCase()];
      const toolId = code ? TOOL_SHORTCUT_BY_CODE[code] : undefined;
      if (!toolId) return;
      const tool = QUICK_TOOLS.find((item) => item.id === toolId);
      if (!tool) return;
      event.preventDefault();
      event.stopPropagation();
      handlePickTool(tool);
    };

    window.addEventListener('keydown', handleShortcutKeyDown, true);
    return () => window.removeEventListener('keydown', handleShortcutKeyDown, true);
  }, [visible, host, handlePickTool]);

  if (!visible) return null;

  return (
    <div
      ref={barRef}
      className={`quick-drawing-bar${dragging ? ' is-dragging' : ''}`}
      role="toolbar"
      aria-label="快捷画图工具栏"
      data-no-capture="true"
      style={pos ? { left: pos.left, top: pos.top } : { left: 8, top: 52, visibility: 'hidden' }}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div
        className="quick-drawing-grip"
        title="拖动快捷画图工具栏"
        aria-hidden="true"
        onPointerDown={handleGripPointerDown}
        onPointerMove={handleGripPointerMove}
        onPointerUp={handleGripPointerEnd}
        onPointerCancel={handleGripPointerEnd}
      >
        <svg viewBox="0 0 10 18" width="10" height="16" fill="currentColor">
          <circle cx="3" cy="4" r="1.15" />
          <circle cx="7" cy="4" r="1.15" />
          <circle cx="3" cy="9" r="1.15" />
          <circle cx="7" cy="9" r="1.15" />
          <circle cx="3" cy="14" r="1.15" />
          <circle cx="7" cy="14" r="1.15" />
        </svg>
      </div>
      <div className="quick-drawing-tools">
        {QUICK_TOOLS.map((tool) => {
          const isActive = activeId === tool.id;
          const baseTooltip = tool.hint ?? tool.label;
          const tooltip = tool.shortcut ? `${baseTooltip} (${tool.shortcut})` : baseTooltip;
          return (
            <button
              key={tool.id}
              type="button"
              className={`quick-drawing-btn${isActive ? ' active' : ''}`}
              aria-label={tool.label}
              aria-pressed={isActive}
              title={tooltip}
              onClick={() => handlePickTool(tool)}
            >
              {tool.icon}
            </button>
          );
        })}
      </div>
    </div>
  );
});
