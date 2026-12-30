import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { ChartView } from './chart-view';
import { formatPrice } from './chart-price';
import {
  computeIsolatedLiqPrice,
  evaluatePositionBreakeven,
} from '@/features/sim-trading/sim-math';
import type {
  SimChartInteraction,
  SimOrderDraft,
  SimOverlayOrder,
  SimOverlayPosition,
  SimQuickOrderConfig,
} from '@/features/sim-trading/sim-types';
import {
  clampPrecision,
  computePositionNetPnlAt,
  formatSignedUsdt,
  roundPrice,
  stopCanvasDblClick,
  stopCanvasPointer,
} from './sim-overlay-helpers';
import { toast } from '@/ui/feedback/toast';
import '@/styles/sim-chart-overlay.css';

export type {
  SimOverlayPosition,
  SimOverlayOrder,
  SimQuickOrderConfig,
  SimChartInteraction,
};
export type SimOverlayDraft = SimOrderDraft;

export interface SimPositionOverlayProps {
  chart: ChartView;
  interaction: SimChartInteraction;
  themeMode?: 'dark' | 'light';
}

type DragKind =
  | 'position-tp'
  | 'position-sl'
  | 'order-limit'
  | 'order-tp'
  | 'order-sl';

interface DragState {
  kind: DragKind;
  entityId: string;
  source: 'button' | 'line';
  pointerId: number | null;
  startClientY: number;
  moved: boolean;
  armed: boolean;
  price: number;
  originalPrice: number | null;
}

interface PendingCommit {
  key: string;
  price: number;
}

interface ValidationResult {
  valid: boolean;
  reason?: string;
}

interface OverlayZone {
  key: string;
  priceA: number;
  priceB: number;
  tone: 'tp' | 'tp-loss' | 'sl' | 'profit-lock' | 'draft-tp' | 'draft-sl';
  active: boolean;
  invalid: boolean;
}

type LineKind =
  | 'pos-entry'
  | 'pos-tp'
  | 'pos-sl'
  | 'pos-liq'
  | 'order-limit'
  | 'order-tp'
  | 'order-sl'
  | 'draft-limit'
  | 'draft-tp'
  | 'draft-sl';

interface OverlayLineDescriptor {
  key: string;
  kind: LineKind;
  price: number;
  stroke: string;
  dashArray?: string;
  strokeWidth: number;
  opacity?: number;
  priority: number;
  pillHeight: number;
  draggable: boolean;
  isDragging: boolean;
  isInvalid: boolean;
  isSaving: boolean;
  isStop?: boolean;
  anchorTimeMs?: number;
}

const DRAG_THRESHOLD_PX = 4;
const PILL_GAP_PX = 4;
const VIEWPORT_PAD_Y = 12;

const COLOR_LONG = '#089981';
const COLOR_SHORT = '#f23645';
const COLOR_ORDER_DARK = '#3b82f6';
const COLOR_ORDER_LIGHT = '#2563eb';
const COLOR_STOP_DARK = '#a78bfa';
const COLOR_STOP_LIGHT = '#7c3aed';
const COLOR_LIQ_DARK = '#f59e0b';
const COLOR_LIQ_LIGHT = '#d97706';

function formatSignedPct(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const sign = value > 0.005 ? '+' : value < -0.005 ? '-' : '';
  return `${sign}${Math.abs(value).toFixed(1)}%`;
}

function formatSignedR(value: number): string {
  if (!Number.isFinite(value)) return '';
  const sign = value > 0.005 ? '+' : value < -0.005 ? '-' : '';
  return `${sign}${Math.abs(value).toFixed(1)}R`;
}

function resolvePositionRisk(
  pos: SimOverlayPosition,
  effectiveSl: number | null,
  feeTaker: number
): number | null {
  if (pos.riskAmount != null && Number.isFinite(pos.riskAmount) && pos.riskAmount > 0) {
    return pos.riskAmount;
  }
  if (effectiveSl != null && Number.isFinite(effectiveSl) && effectiveSl > 0) {
    const isLossSide =
      pos.side === 'LONG' ? effectiveSl < pos.entryPrice : effectiveSl > pos.entryPrice;
    if (isLossSide) {
      const dist = Math.abs(pos.entryPrice - effectiveSl) * pos.quantity;
      const slCloseFee = effectiveSl * pos.quantity * Math.max(0, feeTaker);
      const risk = dist + Math.max(0, pos.openFee) + slCloseFee;
      if (Number.isFinite(risk) && risk > 0) return risk;
    }
  }
  return null;
}

function computeOrderNetPnlAt(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  quantity: number,
  targetPrice: number,
  openFeeRate: number,
  closeFeeRate: number
): number {
  const gross =
    side === 'LONG'
      ? (targetPrice - entryPrice) * quantity
      : (entryPrice - targetPrice) * quantity;
  const safeOpenFee = Number.isFinite(openFeeRate) && openFeeRate > 0 ? openFeeRate : 0;
  const safeCloseFee = Number.isFinite(closeFeeRate) && closeFeeRate > 0 ? closeFeeRate : 0;
  const fees = quantity * (entryPrice * safeOpenFee + targetPrice * safeCloseFee);
  return gross - fees;
}

function resolveOrderRisk(
  side: 'LONG' | 'SHORT',
  entryPrice: number,
  quantity: number,
  effectiveSl: number | null,
  openFeeRate: number,
  closeFeeRate: number
): number | null {
  if (effectiveSl == null || !Number.isFinite(effectiveSl) || effectiveSl <= 0) return null;
  const isLossSide = side === 'LONG' ? effectiveSl < entryPrice : effectiveSl > entryPrice;
  if (!isLossSide) return null;
  const safeOpenFee = Number.isFinite(openFeeRate) && openFeeRate > 0 ? openFeeRate : 0;
  const safeCloseFee = Number.isFinite(closeFeeRate) && closeFeeRate > 0 ? closeFeeRate : 0;
  const risk =
    Math.abs(entryPrice - effectiveSl) * quantity +
    quantity * (entryPrice * safeOpenFee + effectiveSl * safeCloseFee);
  return Number.isFinite(risk) && risk > 0 ? risk : null;
}

function validateDrag(
  drag: DragState,
  interaction: SimChartInteraction
): ValidationResult {
  const { price, kind, entityId } = drag;
  if (!Number.isFinite(price) || price <= 0) {
    return { valid: false, reason: '目标价格无效' };
  }
  const markPrice =
    interaction.markPrice != null && Number.isFinite(interaction.markPrice) && interaction.markPrice > 0
      ? interaction.markPrice
      : null;

  if (kind === 'position-tp' || kind === 'position-sl') {
    const pos = interaction.positions.find((item) => item.id === entityId);
    if (!pos) return { valid: false, reason: '持仓已不存在' };
    const isLong = pos.side === 'LONG';
    const refPrice = markPrice ?? pos.entryPrice;
    const refLabel = markPrice != null ? '当前价' : '入场价';

    if (kind === 'position-tp') {
      if (isLong ? price <= refPrice : price >= refPrice) {
        return {
          valid: false,
          reason: isLong ? `多单止盈须高于${refLabel}` : `空单止盈须低于${refLabel}`,
        };
      }
      if (pos.slPrice != null && Number.isFinite(pos.slPrice) && pos.slPrice > 0) {
        if (isLong ? price <= pos.slPrice : price >= pos.slPrice) {
          return {
            valid: false,
            reason: isLong ? '止盈价须高于止损价' : '止盈价须低于止损价',
          };
        }
      }
      return { valid: true };
    }

    // position-sl
    if (isLong ? price >= refPrice : price <= refPrice) {
      return {
        valid: false,
        reason: isLong ? `多单止损须低于${refLabel}` : `空单止损须高于${refLabel}`,
      };
    }
    if (Number.isFinite(pos.liqPrice) && pos.liqPrice > 0) {
      if (isLong ? price <= pos.liqPrice : price >= pos.liqPrice) {
        return {
          valid: false,
          reason: isLong ? '止损不能低于强平价' : '止损不能高于强平价',
        };
      }
    }
    if (pos.tpPrice != null && Number.isFinite(pos.tpPrice) && pos.tpPrice > 0) {
      if (isLong ? price >= pos.tpPrice : price <= pos.tpPrice) {
        return {
          valid: false,
          reason: isLong ? '止损价须低于止盈价' : '止损价须高于止盈价',
        };
      }
    }
    return { valid: true };
  }

  // Pending order drag
  const order = interaction.orders.find((item) => item.id === entityId);
  if (!order) return { valid: false, reason: '挂单已不存在' };
  const isLong = order.side === 'LONG';
  const isStop = order.orderType === 'STOP';
  const priceLabel = isStop ? '突破价' : '挂单价';

  if (kind === 'order-limit') {
    if (isStop && markPrice != null) {
      if (isLong ? price <= markPrice : price >= markPrice) {
        return {
          valid: false,
          reason: isLong ? '多单突破价须高于当前价' : '空单突破价须低于当前价',
        };
      }
    }
    const newLiq = computeIsolatedLiqPrice(order.side, price, order.leverage);
    if (order.tpPrice != null && Number.isFinite(order.tpPrice) && order.tpPrice > 0) {
      if (isLong ? order.tpPrice <= price : order.tpPrice >= price) {
        return {
          valid: false,
          reason: isLong ? `${priceLabel}须低于预设止盈` : `${priceLabel}须高于预设止盈`,
        };
      }
    }
    if (order.slPrice != null && Number.isFinite(order.slPrice) && order.slPrice > 0) {
      if (isLong ? order.slPrice >= price : order.slPrice <= price) {
        return {
          valid: false,
          reason: isLong ? `${priceLabel}须高于预设止损` : `${priceLabel}须低于预设止损`,
        };
      }
      if (newLiq > 0 && (isLong ? order.slPrice <= newLiq : order.slPrice >= newLiq)) {
        return { valid: false, reason: '预设止损将越过新强平价' };
      }
    }
    return { valid: true };
  }

  const orderLiq = computeIsolatedLiqPrice(order.side, order.limitPrice, order.leverage);
  if (kind === 'order-tp') {
    if (isLong ? price <= order.limitPrice : price >= order.limitPrice) {
      return {
        valid: false,
        reason: isLong ? `多单止盈须高于${priceLabel}` : `空单止盈须低于${priceLabel}`,
      };
    }
    if (order.slPrice != null && Number.isFinite(order.slPrice) && order.slPrice > 0) {
      if (isLong ? price <= order.slPrice : price >= order.slPrice) {
        return {
          valid: false,
          reason: isLong ? '止盈价须高于止损价' : '止盈价须低于止损价',
        };
      }
    }
    return { valid: true };
  }

  // order-sl
  if (isLong ? price >= order.limitPrice : price <= order.limitPrice) {
    return {
      valid: false,
      reason: isLong ? `多单止损须低于${priceLabel}` : `空单止损须高于${priceLabel}`,
    };
  }
  if (orderLiq > 0 && (isLong ? price <= orderLiq : price >= orderLiq)) {
    return {
      valid: false,
      reason: isLong ? '止损不能低于强平价' : '止损不能高于强平价',
    };
  }
  if (order.tpPrice != null && Number.isFinite(order.tpPrice) && order.tpPrice > 0) {
    if (isLong ? price >= order.tpPrice : price <= order.tpPrice) {
      return {
        valid: false,
        reason: isLong ? '止损价须低于止盈价' : '止损价须高于止盈价',
      };
    }
  }
  return { valid: true };
}

function dragTargetKey(kind: DragKind, entityId: string): string {
  switch (kind) {
    case 'position-tp':
      return `pos-tp:${entityId}`;
    case 'position-sl':
      return `pos-sl:${entityId}`;
    case 'order-limit':
      return `order-limit:${entityId}`;
    case 'order-tp':
      return `order-tp:${entityId}`;
    case 'order-sl':
      return `order-sl:${entityId}`;
  }
}

function dragLabelName(kind: DragKind): string {
  switch (kind) {
    case 'position-tp':
      return '止盈';
    case 'position-sl':
      return '止损';
    case 'order-limit':
      return '挂单价';
    case 'order-tp':
      return '挂单止盈';
    case 'order-sl':
      return '挂单止损';
  }
}

function CloseIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M2.2 2.2L7.8 7.8M7.8 2.2L2.2 7.8" />
    </svg>
  );
}

function GripIcon() {
  return (
    <svg width="7" height="10" viewBox="0 0 7 10" fill="currentColor" className="sim-ov-grip" aria-hidden="true">
      <circle cx="2" cy="2.2" r="0.9" />
      <circle cx="5" cy="2.2" r="0.9" />
      <circle cx="2" cy="5" r="0.9" />
      <circle cx="5" cy="5" r="0.9" />
      <circle cx="2" cy="7.8" r="0.9" />
      <circle cx="5" cy="7.8" r="0.9" />
    </svg>
  );
}

export const SimPositionOverlay = memo(function SimPositionOverlay({
  chart,
  interaction,
  themeMode = 'dark',
}: SimPositionOverlayProps) {
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [pendingCommit, setPendingCommit] = useState<PendingCommit | null>(null);
  const [localBusyKey, setLocalBusyKey] = useState<string | null>(null);
  const [hasActiveDrawingTool, setHasActiveDrawingTool] = useState<boolean>(() =>
    Boolean(chart.engine.getDrawingTool())
  );

  const interactionRef = useRef(interaction);
  interactionRef.current = interaction;
  const dragRef = useRef<DragState | null>(dragState);
  dragRef.current = dragState;
  const windowDragCleanupRef = useRef<(() => void) | null>(null);

  const clipRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const axisBadgeRef = useRef<HTMLDivElement>(null);

  const zoneRefs = useRef(new Map<string, SVGRectElement>());
  const lineRefs = useRef(new Map<string, SVGLineElement>());
  const dotRefs = useRef(new Map<string, SVGCircleElement>());
  const connectorRefs = useRef(new Map<string, SVGPathElement>());
  const hitlineRefs = useRef(new Map<string, HTMLDivElement>());
  const pillRefs = useRef(new Map<string, HTMLDivElement>());
  const pillWidthsRef = useRef(new Map<string, number>());
  const pillResizeObserverRef = useRef<ResizeObserver | null>(null);
  const quickBarRectRef = useRef<{
    left: number;
    top: number;
    right: number;
    bottom: number;
  } | null>(null);

  useEffect(() => {
    return () => {
      windowDragCleanupRef.current?.();
      windowDragCleanupRef.current = null;
    };
  }, []);

  const canMutate = interaction.quickOrder ? interaction.quickOrder.replayActive : true;
  const replayLockTitle = '请先进入回放再操作';
  const isGlobalBusy = Boolean(interaction.busy) || localBusyKey !== null;
  const precision = clampPrecision(interaction.pricePrecision);
  const feeMaker =
    interaction.quickOrder?.feeMaker != null &&
    Number.isFinite(interaction.quickOrder.feeMaker)
      ? Math.max(0, interaction.quickOrder.feeMaker)
      : 0.0002;
  const isLight = themeMode === 'light';
  const orderLineColor = isLight ? COLOR_ORDER_LIGHT : COLOR_ORDER_DARK;
  const stopLineColor = isLight ? COLOR_STOP_LIGHT : COLOR_STOP_DARK;
  const liqLineColor = isLight ? COLOR_LIQ_LIGHT : COLOR_LIQ_DARK;

  const isActiveDrag = Boolean(dragState && (dragState.moved || dragState.armed));
  const activeDragKey = isActiveDrag && dragState ? dragTargetKey(dragState.kind, dragState.entityId) : null;
  const dragValidation = useMemo<ValidationResult>(() => {
    if (!dragState || !(dragState.moved || dragState.armed)) return { valid: true };
    return validateDrag(dragState, interaction);
  }, [dragState, interaction]);

  const getPriceFromClientY = useCallback(
    (clientY: number): number | null => {
      const plotBounds = chart.plot.getBoundingClientRect();
      const pane = chart.paneSize();
      if (pane.height <= 0) return null;
      const rawY = clientY - plotBounds.top;
      const clampedY = Math.max(pane.y + 2, Math.min(pane.y + pane.height - 2, rawY));
      const price = chart.coordinateToPrice(clampedY);
      if (price === null || !Number.isFinite(price) || price <= 0) return null;
      return roundPrice(price, interactionRef.current.pricePrecision);
    },
    [chart]
  );

  const computeSuggestedArmedPrice = useCallback(
    (kind: DragKind, entityId: string): number | null => {
      const cur = interactionRef.current;
      const pane = chart.paneSize();
      const offsetPx = Math.max(36, Math.min(84, pane.height * 0.16));

      const pickByPixelShift = (anchorPrice: number, directionUp: boolean, fallbackPct: number): number => {
        const anchorY = chart.priceToCoordinate(anchorPrice);
        const minY = pane.y + 14;
        const maxY = pane.y + pane.height - 14;
        if (
          anchorY !== null &&
          Number.isFinite(anchorY) &&
          pane.height > 28 &&
          anchorY >= minY &&
          anchorY <= maxY
        ) {
          const targetY = Math.max(
            minY,
            Math.min(maxY, anchorY + (directionUp ? -offsetPx : offsetPx))
          );
          const candidate = chart.coordinateToPrice(targetY);
          if (candidate !== null && Number.isFinite(candidate) && candidate > 0) {
            const rounded = roundPrice(candidate, cur.pricePrecision);
            if (directionUp ? rounded > anchorPrice : rounded < anchorPrice) {
              return rounded;
            }
          }
        }
        return roundPrice(anchorPrice * (1 + (directionUp ? fallbackPct : -fallbackPct)), cur.pricePrecision);
      };

      if (kind === 'position-tp' || kind === 'position-sl') {
        const pos = cur.positions.find((item) => item.id === entityId);
        if (!pos) return null;
        const ref = cur.markPrice && cur.markPrice > 0 ? cur.markPrice : pos.entryPrice;
        const isLong = pos.side === 'LONG';
        const directionUp = kind === 'position-tp' ? isLong : !isLong;
        let suggested = pickByPixelShift(ref, directionUp, 0.015);
        if (kind === 'position-sl' && pos.liqPrice > 0) {
          // Keep default SL safely between ref and liqPrice.
          if (isLong && suggested <= pos.liqPrice) {
            suggested = roundPrice((ref + pos.liqPrice) / 2, cur.pricePrecision);
          } else if (!isLong && suggested >= pos.liqPrice) {
            suggested = roundPrice((ref + pos.liqPrice) / 2, cur.pricePrecision);
          }
        }
        return suggested;
      }

      const order = cur.orders.find((item) => item.id === entityId);
      if (!order) return null;
      const isLong = order.side === 'LONG';
      const directionUp = kind === 'order-tp' ? isLong : !isLong;
      let suggested = pickByPixelShift(order.limitPrice, directionUp, 0.015);
      if (kind === 'order-sl') {
        const orderLiq = computeIsolatedLiqPrice(order.side, order.limitPrice, order.leverage);
        if (orderLiq > 0) {
          if (isLong && suggested <= orderLiq) {
            suggested = roundPrice((order.limitPrice + orderLiq) / 2, cur.pricePrecision);
          } else if (!isLong && suggested >= orderLiq) {
            suggested = roundPrice((order.limitPrice + orderLiq) / 2, cur.pricePrecision);
          }
        }
      }
      return suggested;
    },
    [chart]
  );

  const cancelDrag = useCallback(() => {
    windowDragCleanupRef.current?.();
    windowDragCleanupRef.current = null;
    dragRef.current = null;
    setDragState(null);
    setHoveredKey(null);
  }, []);

  const runMutation = useCallback(
    async (key: string, fn: () => Promise<void>, optimisticPrice?: number) => {
      setLocalBusyKey(key);
      if (optimisticPrice != null) {
        setPendingCommit({ key, price: optimisticPrice });
      }
      try {
        await fn();
      } catch {
        // API mutation errors are already reported via useSimTrading toast.error.
      } finally {
        setPendingCommit((prev) => (prev?.key === key ? null : prev));
        setLocalBusyKey((prev) => (prev === key ? null : prev));
      }
    },
    []
  );

  const commitDrag = useCallback(
    (session: DragState, finalPrice: number) => {
      const cur = interactionRef.current;
      const validation = validateDrag({ ...session, price: finalPrice }, cur);
      if (!validation.valid) {
        toast.warning(`已取消：${validation.reason ?? '价格位置不合法'}`, 2200);
        return;
      }

      const key = dragTargetKey(session.kind, session.entityId);
      const eps = 10 ** -(clampPrecision(cur.pricePrecision) + 2);
      if (
        session.originalPrice != null &&
        Math.abs(finalPrice - session.originalPrice) <= eps
      ) {
        return;
      }

      if (session.kind === 'position-tp') {
        void runMutation(
          key,
          () => cur.onUpdatePositionTpSl(session.entityId, { tpPrice: finalPrice }),
          finalPrice
        );
      } else if (session.kind === 'position-sl') {
        void runMutation(
          key,
          () => cur.onUpdatePositionTpSl(session.entityId, { slPrice: finalPrice }),
          finalPrice
        );
      } else if (session.kind === 'order-limit') {
        void runMutation(
          key,
          () => cur.onUpdateOrder(session.entityId, { limitPrice: finalPrice }),
          finalPrice
        );
      } else if (session.kind === 'order-tp') {
        void runMutation(
          key,
          () => cur.onUpdateOrder(session.entityId, { tpPrice: finalPrice }),
          finalPrice
        );
      } else if (session.kind === 'order-sl') {
        void runMutation(
          key,
          () => cur.onUpdateOrder(session.entityId, { slPrice: finalPrice }),
          finalPrice
        );
      }
    },
    [runMutation]
  );

  // Sync active drawing tool state so full-width hitlines never block canvas drawing clicks.
  useEffect(() => {
    setHasActiveDrawingTool(Boolean(chart.engine.getDrawingTool()));
    const onDrawingToolChange = ({ payload }: { payload?: { tool?: string | null } }) => {
      const nextTool =
        payload && 'tool' in payload ? payload.tool : chart.engine.getDrawingTool();
      const active = Boolean(nextTool);
      setHasActiveDrawingTool(active);
      if (active) {
        setHoveredKey(null);
        if (dragRef.current?.armed) {
          cancelDrag();
        }
      }
    };
    chart.engine.on('drawingToolChange', onDrawingToolChange);
    return () => {
      chart.engine.off('drawingToolChange', onDrawingToolChange);
    };
  }, [chart, cancelDrag]);

  const hasDragSession = dragState !== null;

  // Global Escape / right-click / outside-click cancellation while dragging or armed.
  // Also block replay & timeframe hotkeys while armed so placement cannot drift mid-click.
  useEffect(() => {
    if (!hasDragSession) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
        return;
      }
      if (
        dragRef.current?.armed &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight' ||
          event.key === ' ' ||
          /^[1-7]$/.test(event.key))
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
    };
    const onWindowPointerDown = (event: PointerEvent) => {
      if (event.button === 2) {
        event.preventDefault();
        event.stopPropagation();
        cancelDrag();
        return;
      }
      if (dragRef.current?.armed) {
        const target = event.target as Node | null;
        const clipEl = clipRef.current;
        if (!target || !clipEl || !clipEl.contains(target)) {
          cancelDrag();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('pointerdown', onWindowPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('contextmenu', onContextMenu, true);
      window.removeEventListener('pointerdown', onWindowPointerDown, true);
    };
  }, [hasDragSession, cancelDrag]);

  // Cancel any drag if replay mode is exited (live chart is read-only).
  useEffect(() => {
    if (!canMutate && dragRef.current) {
      cancelDrag();
    }
  }, [canMutate, cancelDrag]);

  // Cancel any drag if the target entity disappears (e.g., filled/closed/switched symbol).
  useEffect(() => {
    if (!dragState) return;
    if (dragState.kind === 'position-tp' || dragState.kind === 'position-sl') {
      if (!interaction.positions.some((p) => p.id === dragState.entityId)) {
        cancelDrag();
      }
    } else if (!interaction.orders.some((o) => o.id === dragState.entityId)) {
      cancelDrag();
    }
  }, [dragState, interaction.positions, interaction.orders, cancelDrag]);

  const startPointerDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      kind: DragKind,
      entityId: string,
      source: 'button' | 'line',
      originalPrice: number | null,
      fallbackPrice: number
    ) => {
      event.stopPropagation();
      if (event.button !== 0 || isGlobalBusy || !canMutate) return;
      event.preventDefault();

      // Clicking the same [TP]/[SL] button again while armed cancels armed mode cleanly.
      const existing = dragRef.current;
      if (
        source === 'button' &&
        existing?.armed &&
        existing.kind === kind &&
        existing.entityId === entityId
      ) {
        cancelDrag();
        return;
      }

      windowDragCleanupRef.current?.();
      windowDragCleanupRef.current = null;

      const captureEl = event.currentTarget;
      const pointerId = event.pointerId;
      try {
        captureEl.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer capture is unavailable in synthetic test events.
      }

      const startPrice = originalPrice ?? getPriceFromClientY(event.clientY) ?? fallbackPrice;
      const session: DragState = {
        kind,
        entityId,
        source,
        pointerId,
        startClientY: event.clientY,
        moved: false,
        armed: false,
        price: startPrice,
        originalPrice,
      };
      dragRef.current = session;
      setDragState(session);

      const releaseCapture = () => {
        try {
          if (captureEl.hasPointerCapture(pointerId)) {
            captureEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore capture release errors.
        }
      };

      const onWindowMove = (moveEvent: PointerEvent) => {
        const cur = dragRef.current;
        if (!cur || cur.armed || cur.pointerId !== moveEvent.pointerId) return;
        if ((moveEvent.buttons & 1) === 0) {
          cancelDrag();
          return;
        }
        moveEvent.stopPropagation();
        const moved =
          cur.moved || Math.abs(moveEvent.clientY - cur.startClientY) >= DRAG_THRESHOLD_PX;
        if (!moved) return;
        const nextPrice = getPriceFromClientY(moveEvent.clientY);
        if (nextPrice === null) return;
        if (cur.moved && nextPrice === cur.price) return;
        const updated: DragState = { ...cur, moved: true, price: nextPrice };
        dragRef.current = updated;
        setDragState(updated);
      };

      const onWindowUp = (upEvent: PointerEvent) => {
        const cur = dragRef.current;
        if (!cur || cur.armed || cur.pointerId !== upEvent.pointerId) return;
        upEvent.stopPropagation();
        cleanup();

        if (cur.moved) {
          const finalPrice = getPriceFromClientY(upEvent.clientY) ?? cur.price;
          dragRef.current = null;
          setDragState(null);
          setHoveredKey(null);
          commitDrag(cur, finalPrice);
          return;
        }

        if (cur.source === 'button') {
          const suggested =
            cur.originalPrice ?? computeSuggestedArmedPrice(cur.kind, cur.entityId) ?? cur.price;
          const armedSession: DragState = {
            ...cur,
            pointerId: null,
            armed: true,
            moved: false,
            price: suggested,
          };
          dragRef.current = armedSession;
          setDragState(armedSession);
          return;
        }

        dragRef.current = null;
        setDragState(null);
        setHoveredKey(null);
      };

      const onWindowCancel = (cancelEvent: PointerEvent) => {
        const cur = dragRef.current;
        if (!cur || cur.armed || cur.pointerId !== cancelEvent.pointerId) return;
        cancelDrag();
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onWindowMove, true);
        window.removeEventListener('pointerup', onWindowUp, true);
        window.removeEventListener('pointercancel', onWindowCancel, true);
        window.removeEventListener('blur', cancelDrag);
        releaseCapture();
        if (windowDragCleanupRef.current === cleanup) {
          windowDragCleanupRef.current = null;
        }
      };

      windowDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onWindowMove, true);
      window.addEventListener('pointerup', onWindowUp, true);
      window.addEventListener('pointercancel', onWindowCancel, true);
      window.addEventListener('blur', cancelDrag);
    },
    [cancelDrag, canMutate, commitDrag, computeSuggestedArmedPrice, getPriceFromClientY, isGlobalBusy]
  );

  // Build unified declarative scene model (zones + lines + metadata)
  const scene = useMemo(() => {
    const zones: OverlayZone[] = [];
    const lines: OverlayLineDescriptor[] = [];

    const resolveEffective = (
      kind: DragKind,
      entityId: string,
      basePrice: number | null
    ): { price: number | null; dragging: boolean; invalid: boolean; saving: boolean } => {
      const key = dragTargetKey(kind, entityId);
      const isThisDrag =
        Boolean(dragState && (dragState.moved || dragState.armed)) &&
        dragState?.kind === kind &&
        dragState?.entityId === entityId;
      if (isThisDrag && dragState) {
        return {
          price: dragState.price,
          dragging: true,
          invalid: !dragValidation.valid,
          saving: false,
        };
      }
      if (pendingCommit && pendingCommit.key === key) {
        return { price: pendingCommit.price, dragging: false, invalid: false, saving: true };
      }
      return {
        price: basePrice != null && Number.isFinite(basePrice) && basePrice > 0 ? basePrice : null,
        dragging: false,
        invalid: false,
        saving: localBusyKey === key,
      };
    };

    // 1. Open positions
    for (const pos of interaction.positions) {
      const isLong = pos.side === 'LONG';
      const entryKey = `pos-entry:${pos.id}`;
      const tpState = resolveEffective('position-tp', pos.id, pos.tpPrice);
      const slState = resolveEffective('position-sl', pos.id, pos.slPrice);

      if (tpState.price != null) {
        const tpIsProfit = isLong
          ? tpState.price >= pos.entryPrice
          : tpState.price <= pos.entryPrice;
        zones.push({
          key: `zone-pos-tp:${pos.id}`,
          priceA: pos.entryPrice,
          priceB: tpState.price,
          tone: tpIsProfit ? 'tp' : 'tp-loss',
          active: tpState.dragging || hoveredKey === `pos-tp:${pos.id}`,
          invalid: tpState.invalid,
        });
      }

      if (slState.price != null) {
        const lockedInProfit = isLong
          ? slState.price > pos.entryPrice
          : slState.price < pos.entryPrice;
        zones.push({
          key: `zone-pos-sl:${pos.id}`,
          priceA: pos.entryPrice,
          priceB: slState.price,
          tone: lockedInProfit ? 'profit-lock' : 'sl',
          active: slState.dragging || hoveredKey === `pos-sl:${pos.id}`,
          invalid: slState.invalid,
        });
      }

      lines.push({
        key: entryKey,
        kind: 'pos-entry',
        price: pos.entryPrice,
        stroke: isLong ? COLOR_LONG : COLOR_SHORT,
        strokeWidth: 1.5,
        priority: 80,
        pillHeight: 24,
        draggable: false,
        isDragging: false,
        isInvalid: false,
        isSaving: localBusyKey === entryKey,
        anchorTimeMs: pos.openedAtMs,
      });

      if (tpState.price != null) {
        const key = `pos-tp:${pos.id}`;
        const active = tpState.dragging || hoveredKey === key;
        lines.push({
          key,
          kind: 'pos-tp',
          price: tpState.price,
          stroke: tpState.invalid ? COLOR_SHORT : COLOR_LONG,
          dashArray: tpState.dragging ? '4 3' : '6 4',
          strokeWidth: active ? 2 : 1.35,
          priority: tpState.dragging ? 100 : 72,
          pillHeight: 24,
          draggable: canMutate,
          isDragging: tpState.dragging,
          isInvalid: tpState.invalid,
          isSaving: tpState.saving,
        });
      }

      if (slState.price != null) {
        const key = `pos-sl:${pos.id}`;
        const active = slState.dragging || hoveredKey === key;
        lines.push({
          key,
          kind: 'pos-sl',
          price: slState.price,
          stroke: COLOR_SHORT,
          dashArray: slState.dragging ? '4 3' : '6 4',
          strokeWidth: active ? 2 : 1.35,
          priority: slState.dragging ? 100 : 70,
          pillHeight: 24,
          draggable: canMutate,
          isDragging: slState.dragging,
          isInvalid: slState.invalid,
          isSaving: slState.saving,
        });
      }

      if (Number.isFinite(pos.liqPrice) && pos.liqPrice > 0) {
        lines.push({
          key: `pos-liq:${pos.id}`,
          kind: 'pos-liq',
          price: pos.liqPrice,
          stroke: liqLineColor,
          dashArray: '6 3 2 3',
          strokeWidth: 1.1,
          opacity: 0.78,
          priority: 30,
          pillHeight: 20,
          draggable: false,
          isDragging: false,
          isInvalid: false,
          isSaving: false,
        });
      }
    }

    // 2. Pending limit / stop orders
    for (const order of interaction.orders) {
      const isStop = order.orderType === 'STOP';
      const limitState = resolveEffective('order-limit', order.id, order.limitPrice);
      const effectiveLimit = limitState.price ?? order.limitPrice;
      const tpState = resolveEffective('order-tp', order.id, order.tpPrice);
      const slState = resolveEffective('order-sl', order.id, order.slPrice);

      if (tpState.price != null) {
        zones.push({
          key: `zone-order-tp:${order.id}`,
          priceA: effectiveLimit,
          priceB: tpState.price,
          tone: 'tp',
          active: tpState.dragging || hoveredKey === `order-tp:${order.id}`,
          invalid: tpState.invalid,
        });
      }
      if (slState.price != null) {
        zones.push({
          key: `zone-order-sl:${order.id}`,
          priceA: effectiveLimit,
          priceB: slState.price,
          tone: 'sl',
          active: slState.dragging || hoveredKey === `order-sl:${order.id}`,
          invalid: slState.invalid,
        });
      }

      const limitKey = `order-limit:${order.id}`;
      const limitActive = limitState.dragging || hoveredKey === limitKey;
      lines.push({
        key: limitKey,
        kind: 'order-limit',
        price: effectiveLimit,
        stroke: limitState.invalid ? COLOR_SHORT : isStop ? stopLineColor : orderLineColor,
        dashArray: isStop ? '8 3 2 3' : '6 4',
        strokeWidth: limitActive ? 2 : 1.4,
        priority: limitState.dragging ? 100 : 62,
        pillHeight: 24,
        draggable: canMutate,
        isDragging: limitState.dragging,
        isInvalid: limitState.invalid,
        isSaving: limitState.saving,
        isStop,
        anchorTimeMs: order.createdAtMs,
      });

      if (tpState.price != null) {
        const key = `order-tp:${order.id}`;
        const active = tpState.dragging || hoveredKey === key;
        lines.push({
          key,
          kind: 'order-tp',
          price: tpState.price,
          stroke: tpState.invalid ? COLOR_SHORT : COLOR_LONG,
          dashArray: '4 4',
          strokeWidth: active ? 1.9 : 1.25,
          opacity: 0.92,
          priority: tpState.dragging ? 100 : 52,
          pillHeight: 24,
          draggable: canMutate,
          isDragging: tpState.dragging,
          isInvalid: tpState.invalid,
          isSaving: tpState.saving,
        });
      }

      if (slState.price != null) {
        const key = `order-sl:${order.id}`;
        const active = slState.dragging || hoveredKey === key;
        lines.push({
          key,
          kind: 'order-sl',
          price: slState.price,
          stroke: COLOR_SHORT,
          dashArray: '4 4',
          strokeWidth: active ? 1.9 : 1.25,
          opacity: 0.92,
          priority: slState.dragging ? 100 : 50,
          pillHeight: 24,
          draggable: canMutate,
          isDragging: slState.dragging,
          isInvalid: slState.invalid,
          isSaving: slState.saving,
        });
      }
    }

    // 3. Pre-order draft preview
    const draft = interaction.draft;
    if (
      draft &&
      Number.isFinite(draft.entryPrice) &&
      draft.entryPrice > 0 &&
      Number.isFinite(draft.quantity) &&
      draft.quantity > 0
    ) {
      if (draft.orderType === 'LIMIT' || draft.orderType === 'STOP') {
        const isStopDraft = draft.orderType === 'STOP';
        lines.push({
          key: 'draft-limit',
          kind: 'draft-limit',
          price: draft.entryPrice,
          stroke: isStopDraft ? stopLineColor : orderLineColor,
          dashArray: isStopDraft ? '6 3 2 3' : '4 4',
          strokeWidth: 1.2,
          opacity: 0.78,
          priority: 24,
          pillHeight: 20,
          draggable: false,
          isDragging: false,
          isInvalid: false,
          isSaving: false,
          isStop: isStopDraft,
        });
      }
      if (draft.tpPrice != null && Number.isFinite(draft.tpPrice) && draft.tpPrice > 0) {
        zones.push({
          key: 'zone-draft-tp',
          priceA: draft.entryPrice,
          priceB: draft.tpPrice,
          tone: 'draft-tp',
          active: false,
          invalid: false,
        });
        lines.push({
          key: 'draft-tp',
          kind: 'draft-tp',
          price: draft.tpPrice,
          stroke: COLOR_LONG,
          dashArray: '4 4',
          strokeWidth: 1.15,
          opacity: 0.72,
          priority: 22,
          pillHeight: 20,
          draggable: false,
          isDragging: false,
          isInvalid: false,
          isSaving: false,
        });
      }
      if (draft.slPrice != null && Number.isFinite(draft.slPrice) && draft.slPrice > 0) {
        zones.push({
          key: 'zone-draft-sl',
          priceA: draft.entryPrice,
          priceB: draft.slPrice,
          tone: 'draft-sl',
          active: false,
          invalid: false,
        });
        lines.push({
          key: 'draft-sl',
          kind: 'draft-sl',
          price: draft.slPrice,
          stroke: COLOR_SHORT,
          dashArray: '4 4',
          strokeWidth: 1.15,
          opacity: 0.72,
          priority: 20,
          pillHeight: 20,
          draggable: false,
          isDragging: false,
          isInvalid: false,
          isSaving: false,
        });
      }
    }

    return { zones, lines };
  }, [
    interaction.positions,
    interaction.orders,
    interaction.draft,
    dragState,
    dragValidation.valid,
    pendingCommit,
    localBusyKey,
    hoveredKey,
    orderLineColor,
    stopLineColor,
    liqLineColor,
    canMutate,
  ]);

  const sceneRef = useRef(scene);
  sceneRef.current = scene;

  // Synchronous 0-latency geometry update running inside TradeCanvas's render frame.
  const syncGeometry = useCallback(() => {
    const clip = clipRef.current;
    const svg = svgRef.current;
    if (!clip || !svg) return;

    const { x: plotX, y: plotY, width: plotWidth, height: plotHeight } = chart.paneSize();
    if (plotWidth <= 0 || plotHeight <= 0) {
      clip.style.visibility = 'hidden';
      if (axisBadgeRef.current) axisBadgeRef.current.style.display = 'none';
      return;
    }

    clip.style.transform = `translate3d(${Math.round(plotX)}px, ${Math.round(plotY)}px, 0)`;
    clip.style.width = `${plotWidth}px`;
    clip.style.height = `${plotHeight}px`;
    clip.style.visibility = 'visible';

    const wStr = String(plotWidth);
    const hStr = String(plotHeight);
    if (svg.getAttribute('width') !== wStr) svg.setAttribute('width', wStr);
    if (svg.getAttribute('height') !== hStr) svg.setAttribute('height', hStr);

    const priceToLocalY = (price: number): number | null => {
      const coord = chart.priceToCoordinate(price);
      if (coord === null || !Number.isFinite(coord)) return null;
      return coord - plotY;
    };

    const { zones, lines } = sceneRef.current;

    // 1. Update PnL zone rects
    for (const zone of zones) {
      const rectEl = zoneRefs.current.get(zone.key);
      if (!rectEl) continue;
      const yA = priceToLocalY(zone.priceA);
      const yB = priceToLocalY(zone.priceB);
      if (yA === null || yB === null) {
        rectEl.setAttribute('display', 'none');
        continue;
      }
      const top = Math.max(-2, Math.min(plotHeight + 2, Math.min(yA, yB)));
      const bottom = Math.max(-2, Math.min(plotHeight + 2, Math.max(yA, yB)));
      const height = bottom - top;
      if (height <= 0.5) {
        rectEl.setAttribute('display', 'none');
        continue;
      }
      rectEl.setAttribute('display', 'inline');
      rectEl.setAttribute('x', '0');
      rectEl.setAttribute('y', top.toFixed(1));
      rectEl.setAttribute('width', wStr);
      rectEl.setAttribute('height', height.toFixed(1));
    }

    // 2. Update lines, anchor dots, hitlines, and collect pills for anti-collision layout
    interface PillPlacement {
      key: string;
      rawY: number;
      alignedY: number;
      resolvedY: number;
      height: number;
      priority: number;
      dragging: boolean;
    }

    const staticPills: PillPlacement[] = [];
    let draggingPill: PillPlacement | null = null;
    const safePadY = Math.min(VIEWPORT_PAD_Y, Math.max(4, Math.floor(plotHeight / 6)));

    for (const item of lines) {
      const localY = priceToLocalY(item.price);
      const visible = localY !== null && localY >= -2 && localY <= plotHeight + 2;
      const lineEl = lineRefs.current.get(item.key);
      const dotEl = dotRefs.current.get(item.key);
      const hitEl = hitlineRefs.current.get(item.key);
      const pillEl = pillRefs.current.get(item.key);
      const connEl = connectorRefs.current.get(item.key);

      if (!visible || localY === null) {
        if (lineEl) lineEl.setAttribute('display', 'none');
        if (dotEl) dotEl.setAttribute('display', 'none');
        if (hitEl) hitEl.style.display = 'none';
        if (pillEl) pillEl.style.display = 'none';
        if (connEl) connEl.setAttribute('display', 'none');
        continue;
      }

      const alignedY = Math.round(localY) + 0.5;
      if (lineEl) {
        lineEl.setAttribute('display', 'inline');
        lineEl.setAttribute('x1', '0');
        lineEl.setAttribute('x2', wStr);
        lineEl.setAttribute('y1', String(alignedY));
        lineEl.setAttribute('y2', String(alignedY));
      }

      if (dotEl) {
        const rawX = item.anchorTimeMs != null ? chart.timeToCoordinate(item.anchorTimeMs) : null;
        const localX = rawX !== null && Number.isFinite(rawX) ? rawX - plotX : null;
        if (localX !== null && localX >= 2 && localX <= plotWidth - 2) {
          dotEl.setAttribute('display', 'inline');
          dotEl.setAttribute('cx', localX.toFixed(1));
          dotEl.setAttribute('cy', String(alignedY));
        } else {
          dotEl.setAttribute('display', 'none');
        }
      }

      if (hitEl) {
        hitEl.style.display = 'block';
        hitEl.style.transform = `translate3d(0, ${Math.round(localY - 5)}px, 0)`;
      }

      if (pillEl) {
        const placement: PillPlacement = {
          key: item.key,
          rawY: localY,
          alignedY,
          resolvedY: localY,
          height: item.pillHeight,
          priority: item.priority,
          dragging: item.isDragging,
        };
        if (item.isDragging) {
          draggingPill = placement;
        } else {
          staticPills.push(placement);
        }
      }
    }

    const hasPriceAxisAdd = Boolean(interactionRef.current.quickOrder);
    const pillRightPad = hasPriceAxisAdd ? 24 : 8;
    const connRightX = plotWidth - (hasPriceAxisAdd ? 20 : 2);
    const availStaggerWidth = Math.max(0, plotWidth - pillRightPad - 8);

    // Avoid overlapping TradeCanvas's floating quick-drawing toolbar (cached outside render).
    const qb = quickBarRectRef.current;
    const quickBarLocal = qb
      ? {
          left: qb.left - plotX,
          top: qb.top - plotY,
          right: qb.right - plotX,
          bottom: qb.bottom - plotY,
        }
      : null;

    // 3. Anti-collision vertical relaxation for static pills
    staticPills.sort((a, b) => {
      if (Math.abs(a.rawY - b.rawY) > 0.5) return a.rawY - b.rawY;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.key < b.key ? -1 : 1;
    });

    const clearQuickBarY = (pill: PillPlacement): number | null => {
      if (!quickBarLocal) return null;
      const w = pillWidthsRef.current.get(pill.key) ?? 180;
      const pillRight = plotWidth - pillRightPad;
      const pillLeft = pillRight - w;
      if (pillRight <= quickBarLocal.left - 6 || pillLeft >= quickBarLocal.right + 6) {
        return null;
      }
      const half = pill.height / 2;
      const obsTop = quickBarLocal.top - 4;
      const obsBottom = quickBarLocal.bottom + 4;
      if (pill.resolvedY + half <= obsTop || pill.resolvedY - half >= obsBottom) {
        return null;
      }
      const belowY = obsBottom + 2 + half;
      const aboveY = obsTop - 2 - half;
      const canBelow = belowY + half <= plotHeight - safePadY;
      const canAbove = aboveY - half >= safePadY;
      if (quickBarLocal.top < plotHeight * 0.5) {
        return canBelow ? belowY : canAbove ? aboveY : null;
      }
      return canAbove ? aboveY : canBelow ? belowY : null;
    };

    for (const pill of staticPills) {
      const half = pill.height / 2;
      pill.resolvedY = Math.max(safePadY + half, Math.min(plotHeight - safePadY - half, pill.rawY));
      const shifted = clearQuickBarY(pill);
      if (shifted !== null) {
        pill.resolvedY = shifted;
      }
    }

    for (let i = 1; i < staticPills.length; i++) {
      const prev = staticPills[i - 1];
      const cur = staticPills[i];
      const minSep = (prev.height + cur.height) / 2 + PILL_GAP_PX;
      if (cur.resolvedY < prev.resolvedY + minSep) {
        cur.resolvedY = prev.resolvedY + minSep;
      }
      const shifted = clearQuickBarY(cur);
      if (shifted !== null && shifted > cur.resolvedY) {
        cur.resolvedY = shifted;
      }
    }

    if (staticPills.length > 0) {
      const last = staticPills[staticPills.length - 1];
      const maxLastY = plotHeight - safePadY - last.height / 2;
      if (last.resolvedY > maxLastY) {
        last.resolvedY = maxLastY;
        for (let i = staticPills.length - 2; i >= 0; i--) {
          const next = staticPills[i + 1];
          const cur = staticPills[i];
          const minSep = (cur.height + next.height) / 2 + PILL_GAP_PX;
          if (cur.resolvedY > next.resolvedY - minSep) {
            cur.resolvedY = next.resolvedY - minSep;
          }
        }
      }
      for (const pill of staticPills) {
        const half = pill.height / 2;
        if (pill.resolvedY < safePadY + half) {
          pill.resolvedY = safePadY + half;
        }
      }
    }

    for (const pill of staticPills) {
      const pillEl = pillRefs.current.get(pill.key);
      if (pillEl) {
        pillEl.style.display = 'inline-flex';
      }
    }

    const staggerOffsets = new Array<number>(staticPills.length).fill(0);
    let idx = 0;
    while (idx < staticPills.length) {
      let end = idx;
      while (end + 1 < staticPills.length) {
        const prev = staticPills[end];
        const next = staticPills[end + 1];
        const minSep = (prev.height + next.height) / 2 - 1;
        if (next.resolvedY - prev.resolvedY < minSep) {
          end += 1;
        } else {
          break;
        }
      }

      const clusterLen = end - idx + 1;
      if (clusterLen > 1) {
        const CLUSTER_GAP_X = 6;
        const widths: number[] = [];
        let totalSideBySide = 0;
        let maxClusterWidth = 0;
        for (let k = idx; k <= end; k++) {
          const w = pillWidthsRef.current.get(staticPills[k].key) ?? 160;
          widths.push(w);
          totalSideBySide += w;
          if (w > maxClusterWidth) maxClusterWidth = w;
        }
        totalSideBySide += (clusterLen - 1) * CLUSTER_GAP_X;

        if (totalSideBySide <= availStaggerWidth) {
          let cursorShift = 0;
          for (let j = 0; j < clusterLen; j++) {
            staggerOffsets[idx + j] = -cursorShift;
            cursorShift += widths[j] + CLUSTER_GAP_X;
          }
        } else {
          const commonMaxShift = Math.max(0, availStaggerWidth - maxClusterWidth);
          if (commonMaxShift >= (clusterLen - 1) * 16) {
            for (let j = 1; j < clusterLen; j++) {
              staggerOffsets[idx + j] = -Math.round((commonMaxShift * j) / (clusterLen - 1));
            }
          } else {
            const maxFallback = Math.max(0, plotWidth - pillRightPad - 48);
            const step =
              maxFallback > 0
                ? Math.min(24, Math.max(10, Math.floor(maxFallback / (clusterLen - 1))))
                : 0;
            for (let j = 1; j < clusterLen; j++) {
              const pillMaxShift = Math.max(0, availStaggerWidth - widths[j]);
              const shift = Math.min(maxFallback, pillMaxShift, j * step);
              staggerOffsets[idx + j] = shift > 0 ? -shift : 0;
            }
          }
        }
      }

      idx = end + 1;
    }

    for (let i = 0; i < staticPills.length; i++) {
      const pill = staticPills[i];
      const pillEl = pillRefs.current.get(pill.key);
      const connEl = connectorRefs.current.get(pill.key);
      if (!pillEl) continue;

      const staggerX = staggerOffsets[i];
      pillEl.style.transform = `translate3d(${staggerX}px, ${Math.round(pill.resolvedY - pill.height / 2)}px, 0)`;

      if (connEl) {
        if (Math.abs(pill.resolvedY - pill.rawY) > 4 || staggerX !== 0) {
          const lx = Math.max(0, plotWidth - pillRightPad + staggerX);
          const cy = Math.round(pill.resolvedY) + 0.5;
          connEl.setAttribute('display', 'inline');
          connEl.setAttribute('d', `M ${connRightX} ${pill.alignedY} L ${connRightX} ${cy} L ${lx} ${cy}`);
        } else {
          connEl.setAttribute('display', 'none');
        }
      }
    }

    // 4. Position active dragging pill right at cursor's price coordinate
    if (draggingPill) {
      const pillEl = pillRefs.current.get(draggingPill.key);
      const connEl = connectorRefs.current.get(draggingPill.key);
      if (connEl) connEl.setAttribute('display', 'none');
      if (pillEl) {
        const half = draggingPill.height / 2;
        const clampedY = Math.max(
          safePadY + half,
          Math.min(plotHeight - safePadY - half, draggingPill.rawY)
        );
        pillEl.style.display = 'inline-flex';
        pillEl.style.transform = `translate3d(0, ${Math.round(clampedY - half)}px, 0)`;
      }
    }

    // 5. Update price-axis badge while dragging/armed
    const badge = axisBadgeRef.current;
    const curDrag = dragRef.current;
    if (badge) {
      if (curDrag && (curDrag.moved || curDrag.armed)) {
        const dragLocalY = priceToLocalY(curDrag.price);
        if (dragLocalY !== null && dragLocalY >= -10 && dragLocalY <= plotHeight + 10) {
          const clampedTop = plotY + Math.max(14, Math.min(plotHeight - 14, dragLocalY)) - 10;
          const left = plotX + plotWidth + 1;
          badge.style.display = 'inline-flex';
          badge.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(clampedTop)}px, 0)`;
        } else {
          badge.style.display = 'none';
        }
      } else {
        badge.style.display = 'none';
      }
    }
  }, [chart]);

  const hasQuickOrder = Boolean(interaction.quickOrder);

  useLayoutEffect(() => {
    syncGeometry();
  }, [syncGeometry, scene, dragState, themeMode, hasQuickOrder]);

  useLayoutEffect(() => {
    chart.subscribeVisibleLogicalRangeChange(syncGeometry);
    const resizeObserver = new ResizeObserver(syncGeometry);
    resizeObserver.observe(chart.plot);

    // Cache pill widths outside ChartView.render to eliminate forced layout reflow.
    const pillObserver = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.simPill;
        if (!key) continue;
        const measured = Math.ceil(
          entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
        );
        if (measured > 0 && pillWidthsRef.current.get(key) !== measured) {
          pillWidthsRef.current.set(key, measured);
          changed = true;
        }
      }
      if (changed) syncGeometry();
    });
    pillResizeObserverRef.current = pillObserver;
    for (const el of pillRefs.current.values()) {
      pillObserver.observe(el);
    }

    // Track floating QuickDrawingBar rect outside render so upper pills avoid it cleanly.
    let watchedQuickBar: HTMLElement | null = null;
    let quickBarAttrObserver: MutationObserver | null = null;
    let quickBarSizeObserver: ResizeObserver | null = null;

    const measureQuickBar = () => {
      const bar = chart.plot.querySelector<HTMLElement>('.quick-drawing-bar');
      if (!bar) {
        if (quickBarRectRef.current !== null) {
          quickBarRectRef.current = null;
          syncGeometry();
        }
        return;
      }
      const plotRect = chart.plot.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (barRect.width <= 0 || barRect.height <= 0) {
        if (quickBarRectRef.current !== null) {
          quickBarRectRef.current = null;
          syncGeometry();
        }
        return;
      }
      const next = {
        left: barRect.left - plotRect.left,
        top: barRect.top - plotRect.top,
        right: barRect.right - plotRect.left,
        bottom: barRect.bottom - plotRect.top,
      };
      const prev = quickBarRectRef.current;
      if (
        !prev ||
        Math.abs(prev.left - next.left) > 0.5 ||
        Math.abs(prev.top - next.top) > 0.5 ||
        Math.abs(prev.right - next.right) > 0.5 ||
        Math.abs(prev.bottom - next.bottom) > 0.5
      ) {
        quickBarRectRef.current = next;
        syncGeometry();
      }
    };

    const rebindQuickBarWatchers = () => {
      const bar = chart.plot.querySelector<HTMLElement>('.quick-drawing-bar');
      if (bar !== watchedQuickBar) {
        quickBarAttrObserver?.disconnect();
        quickBarSizeObserver?.disconnect();
        watchedQuickBar = bar;
        if (bar) {
          quickBarAttrObserver = new MutationObserver(measureQuickBar);
          quickBarAttrObserver.observe(bar, {
            attributes: true,
            attributeFilter: ['style', 'class'],
          });
          quickBarSizeObserver = new ResizeObserver(measureQuickBar);
          quickBarSizeObserver.observe(bar);
        }
      }
      measureQuickBar();
    };

    const plotChildObserver = new MutationObserver(rebindQuickBarWatchers);
    plotChildObserver.observe(chart.plot, { childList: true });
    rebindQuickBarWatchers();

    syncGeometry();
    return () => {
      plotChildObserver.disconnect();
      quickBarAttrObserver?.disconnect();
      quickBarSizeObserver?.disconnect();
      pillObserver.disconnect();
      pillResizeObserverRef.current = null;
      resizeObserver.disconnect();
      chart.unsubscribeVisibleLogicalRangeChange(syncGeometry);
    };
  }, [chart, syncGeometry]);

  // Ref map helpers
  const bindZoneRef = (key: string) => (el: SVGRectElement | null) => {
    if (el) zoneRefs.current.set(key, el);
    else zoneRefs.current.delete(key);
  };
  const bindLineRef = (key: string) => (el: SVGLineElement | null) => {
    if (el) lineRefs.current.set(key, el);
    else lineRefs.current.delete(key);
  };
  const bindDotRef = (key: string) => (el: SVGCircleElement | null) => {
    if (el) dotRefs.current.set(key, el);
    else dotRefs.current.delete(key);
  };
  const bindConnectorRef = (key: string) => (el: SVGPathElement | null) => {
    if (el) connectorRefs.current.set(key, el);
    else connectorRefs.current.delete(key);
  };
  const bindHitlineRef = (key: string) => (el: HTMLDivElement | null) => {
    if (el) hitlineRefs.current.set(key, el);
    else hitlineRefs.current.delete(key);
  };
  const bindPillRef = (key: string) => (el: HTMLDivElement | null) => {
    const prev = pillRefs.current.get(key);
    if (prev && prev !== el) {
      pillResizeObserverRef.current?.unobserve(prev);
    }
    if (el) {
      pillRefs.current.set(key, el);
      pillResizeObserverRef.current?.observe(el);
    } else {
      pillRefs.current.delete(key);
      pillWidthsRef.current.delete(key);
    }
  };

  const posById = useMemo(() => {
    const map = new Map<string, SimOverlayPosition>();
    for (const p of interaction.positions) map.set(p.id, p);
    return map;
  }, [interaction.positions]);

  const orderById = useMemo(() => {
    const map = new Map<string, SimOverlayOrder>();
    for (const o of interaction.orders) map.set(o.id, o);
    return map;
  }, [interaction.orders]);

  const multiPos = interaction.positions.length > 1;
  const multiOrder = interaction.orders.length > 1;
  const hasAnything = scene.lines.length > 0 || scene.zones.length > 0;
  if (!hasAnything) return null;

  const draggedOrderIsStop =
    dragState?.kind === 'order-limit' &&
    orderById.get(dragState.entityId)?.orderType === 'STOP';
  const axisBadgeTone = !dragValidation.valid
    ? 'invalid'
    : dragState?.kind === 'position-tp' || dragState?.kind === 'order-tp'
      ? 'tp'
      : dragState?.kind === 'position-sl' || dragState?.kind === 'order-sl'
        ? 'sl'
        : draggedOrderIsStop
          ? 'stop'
          : 'order';

  const renderDraggableHitline = (item: OverlayLineDescriptor) => {
    if (!item.draggable) return null;
    const isOrder = item.kind === 'order-limit';
    const isTp = item.kind === 'pos-tp' || item.kind === 'order-tp';
    const entityId = item.key.slice(item.key.indexOf(':') + 1);
    const dragKind: DragKind =
      item.kind === 'pos-tp'
        ? 'position-tp'
        : item.kind === 'pos-sl'
          ? 'position-sl'
          : item.kind === 'order-limit'
            ? 'order-limit'
            : item.kind === 'order-tp'
              ? 'order-tp'
              : 'order-sl';
    const originalPrice =
      dragKind === 'position-tp'
        ? posById.get(entityId)?.tpPrice ?? null
        : dragKind === 'position-sl'
          ? posById.get(entityId)?.slPrice ?? null
          : dragKind === 'order-limit'
            ? orderById.get(entityId)?.limitPrice ?? null
            : dragKind === 'order-tp'
              ? orderById.get(entityId)?.tpPrice ?? null
              : orderById.get(entityId)?.slPrice ?? null;

    return (
      <div
        key={`hit-${item.key}`}
        ref={bindHitlineRef(item.key)}
        className={[
          'sim-overlay-hitline',
          'sim-overlay-interactive',
          isOrder
            ? item.isStop
              ? 'sim-overlay-hitline--stop'
              : 'sim-overlay-hitline--order'
            : isTp
              ? 'sim-overlay-hitline--tp'
              : 'sim-overlay-hitline--sl',
          hoveredKey === item.key ? 'is-hovered' : '',
          item.isDragging ? 'is-dragging' : '',
          item.isInvalid ? 'is-invalid' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{ display: 'none' }}
        data-sim-hitline={item.key}
        onPointerEnter={() => setHoveredKey(item.key)}
        onPointerLeave={() => setHoveredKey((prev) => (prev === item.key ? null : prev))}
        onPointerDown={(e) =>
          startPointerDrag(e, dragKind, entityId, 'line', originalPrice, item.price)
        }
        onMouseDown={stopCanvasPointer}
        onClick={stopCanvasPointer}
        onDoubleClick={stopCanvasDblClick}
      />
    );
  };

  const renderPill = (item: OverlayLineDescriptor) => {
    const entityId = item.key.includes(':') ? item.key.slice(item.key.indexOf(':') + 1) : '';
    const isHovered = hoveredKey === item.key;

    // 1. Position entry pill
    if (item.kind === 'pos-entry') {
      const pos = posById.get(entityId);
      if (!pos) return null;
      const isLong = pos.side === 'LONG';
      const hasMark =
        interaction.markPrice != null &&
        Number.isFinite(interaction.markPrice) &&
        interaction.markPrice > 0;
      const unrealized = hasMark
        ? isLong
          ? (interaction.markPrice! - pos.entryPrice) * pos.quantity
          : (pos.entryPrice - interaction.markPrice!) * pos.quantity
        : null;
      const roePct = unrealized != null && pos.margin > 0 ? (unrealized / pos.margin) * 100 : null;
      const pnlTone =
        unrealized == null
          ? 'flat'
          : unrealized > 0.0005
            ? 'pos'
            : unrealized < -0.0005
              ? 'neg'
              : 'flat';

      const beCheck = evaluatePositionBreakeven(
        pos,
        interaction.markPrice,
        interaction.feeTaker,
        precision
      );
      const bePrice = beCheck.breakevenPrice;
      const alreadyBe = beCheck.alreadyAtBreakeven;
      const canBreakeven = canMutate && !isGlobalBusy && beCheck.canApply;
      const beTitle = !canMutate
        ? replayLockTitle
        : beCheck.disabledReason ??
          `一键将止损移至保本价 ${formatPrice(bePrice, precision)}`;
      const isArmedEntrySource =
        Boolean(dragState?.armed) &&
        dragState?.entityId === pos.id &&
        (dragState.kind === 'position-tp' || dragState.kind === 'position-sl');

      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={[
            'sim-overlay-pill',
            'sim-overlay-interactive',
            isHovered ? 'is-hovered' : '',
            isArmedEntrySource ? 'is-armed-source' : '',
            item.isSaving ? 'is-saving' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
          onPointerEnter={() => setHoveredKey(item.key)}
          onPointerLeave={() => setHoveredKey((prev) => (prev === item.key ? null : prev))}
          onPointerDown={stopCanvasPointer}
          onMouseDown={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasDblClick}
        >
          <span className={`sim-ov-cap ${isLong ? 'sim-ov-cap--long' : 'sim-ov-cap--short'}`}>
            {isLong ? '多' : '空'} {pos.leverage}x
          </span>

          <span className="sim-ov-seg" title={`入场价 ${formatPrice(pos.entryPrice, precision)}`}>
            {unrealized != null ? (
              <>
                <span className={`sim-ov-pnl sim-ov-pnl--${pnlTone}`}>
                  {formatSignedUsdt(unrealized)}
                </span>
                {roePct != null && (
                  <span className={`sim-ov-sub sim-ov-pnl--${pnlTone}`}>
                    ({formatSignedPct(roePct)})
                  </span>
                )}
              </>
            ) : (
              <span className="sim-ov-price">{formatPrice(pos.entryPrice, precision)}</span>
            )}
          </span>

          <button
            type="button"
            className={`sim-ov-btn sim-ov-btn--tp ${pos.tpPrice != null ? 'is-active' : ''} ${
              isArmedEntrySource && dragState?.kind === 'position-tp' ? 'is-armed-trigger' : ''
            }`}
            data-sim-action="pos-tp"
            disabled={isGlobalBusy || !canMutate}
            title={
              !canMutate
                ? replayLockTitle
                : pos.tpPrice != null
                  ? '拖动调整止盈（或单击后在图面重新定位）'
                  : '按住上下拖动设定止盈（或单击后在图面定位）'
            }
            onPointerDown={(e) =>
              startPointerDrag(e, 'position-tp', pos.id, 'button', pos.tpPrice, pos.entryPrice)
            }
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            {pos.tpPrice != null ? 'TP' : '+TP'}
          </button>

          <button
            type="button"
            className={`sim-ov-btn sim-ov-btn--sl ${pos.slPrice != null ? 'is-active' : ''} ${
              isArmedEntrySource && dragState?.kind === 'position-sl' ? 'is-armed-trigger' : ''
            }`}
            data-sim-action="pos-sl"
            disabled={isGlobalBusy || !canMutate}
            title={
              !canMutate
                ? replayLockTitle
                : pos.slPrice != null
                  ? '拖动调整止损（或单击后在图面重新定位）'
                  : '按住上下拖动设定止损（或单击后在图面定位）'
            }
            onPointerDown={(e) =>
              startPointerDrag(e, 'position-sl', pos.id, 'button', pos.slPrice, pos.entryPrice)
            }
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            {pos.slPrice != null ? 'SL' : '+SL'}
          </button>

          <button
            type="button"
            className={`sim-ov-btn sim-ov-btn--be ${alreadyBe ? 'is-already' : ''}`}
            data-sim-action="pos-breakeven"
            disabled={!canBreakeven}
            title={beTitle}
            onPointerDown={stopCanvasPointer}
            onMouseDown={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
            onClick={(e) => {
              e.stopPropagation();
              if (!canBreakeven) return;
              void runMutation(
                `pos-sl:${pos.id}`,
                () => interaction.onUpdatePositionTpSl(pos.id, { slPrice: bePrice }),
                bePrice
              );
            }}
          >
            保本
          </button>

          <button
            type="button"
            className="sim-ov-btn sim-ov-btn--close"
            data-sim-action="pos-close"
            disabled={isGlobalBusy || !canMutate || !hasMark}
            title={
              !canMutate
                ? replayLockTitle
                : !hasMark
                  ? '请先打开该品种回放获取报价'
                  : '市价平仓'
            }
            aria-label="市价平仓"
            onPointerDown={stopCanvasPointer}
            onMouseDown={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
            onClick={(e) => {
              e.stopPropagation();
              if (isGlobalBusy || !canMutate || !hasMark) return;
              void runMutation(item.key, () => interaction.onClosePosition(pos.id));
            }}
          >
            <CloseIcon />
          </button>
        </div>
      );
    }

    // 2. Position TP / SL pill
    if (item.kind === 'pos-tp' || item.kind === 'pos-sl') {
      const pos = posById.get(entityId);
      if (!pos) return null;
      const isTp = item.kind === 'pos-tp';
      const dragKind: DragKind = isTp ? 'position-tp' : 'position-sl';
      const originalPrice = isTp ? pos.tpPrice : pos.slPrice;
      const effectiveSl = !isTp ? item.price : pos.slPrice;
      const netPnl = computePositionNetPnlAt(pos, item.price, interaction.feeTaker);
      const risk = resolvePositionRisk(pos, effectiveSl, interaction.feeTaker);
      const rMultiple = risk != null && risk > 0 ? netPnl / risk : null;
      const pnlTone = netPnl > 0.0005 ? 'pos' : netPnl < -0.0005 ? 'neg' : 'flat';
      const sidePrefix = multiPos ? (pos.side === 'LONG' ? '多 ' : '空 ') : '';

      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={[
            'sim-overlay-pill',
            'sim-overlay-interactive',
            isTp ? 'sim-overlay-pill--tp' : 'sim-overlay-pill--sl',
            isHovered ? 'is-hovered' : '',
            item.isDragging ? 'is-dragging' : '',
            item.isInvalid ? 'is-invalid' : '',
            item.isSaving ? 'is-saving' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
          onPointerEnter={() => setHoveredKey(item.key)}
          onPointerLeave={() => setHoveredKey((prev) => (prev === item.key ? null : prev))}
          onPointerDown={stopCanvasPointer}
          onMouseDown={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasDblClick}
        >
          <div
            className={`sim-ov-drag-handle${!canMutate ? ' is-readonly' : ''}`}
            title={
              !canMutate
                ? replayLockTitle
                : isTp
                  ? '上下拖动调整止盈价'
                  : '上下拖动调整止损价'
            }
            onPointerDown={(e) =>
              startPointerDrag(e, dragKind, pos.id, 'line', originalPrice, item.price)
            }
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            <span
              className={`sim-ov-cap ${
                item.isInvalid
                  ? 'sim-ov-cap--invalid'
                  : isTp
                    ? 'sim-ov-cap--tp'
                    : 'sim-ov-cap--sl'
              }`}
            >
              <GripIcon />
              {sidePrefix}
              {isTp ? 'TP' : 'SL'}
            </span>

            {item.isInvalid ? (
              <span className="sim-ov-warn-msg">
                <span>{dragValidation.reason}</span>
                <span className="sim-ov-warn-tag">松手取消</span>
              </span>
            ) : (
              <span className="sim-ov-seg">
                <span className="sim-ov-price">{formatPrice(item.price, precision)}</span>
                <span className="sim-ov-sep">|</span>
                <span className={`sim-ov-pnl sim-ov-pnl--${pnlTone}`}>
                  {formatSignedUsdt(netPnl)}
                </span>
                {rMultiple != null && (
                  <span className={`sim-ov-sub sim-ov-pnl--${pnlTone}`}>
                    ({formatSignedR(rMultiple)})
                  </span>
                )}
                {item.isDragging && <span className="sim-ov-hint-inline">Esc取消</span>}
              </span>
            )}
          </div>

          {!item.isDragging && (
            <button
              type="button"
              className="sim-ov-btn sim-ov-btn--close"
              disabled={isGlobalBusy || !canMutate}
              title={!canMutate ? replayLockTitle : isTp ? '清除止盈' : '清除止损'}
              aria-label={isTp ? '清除止盈' : '清除止损'}
              onPointerDown={stopCanvasPointer}
              onMouseDown={stopCanvasPointer}
              onDoubleClick={stopCanvasDblClick}
              onClick={(e) => {
                e.stopPropagation();
                if (isGlobalBusy || !canMutate) return;
                void runMutation(item.key, () =>
                  interaction.onUpdatePositionTpSl(
                    pos.id,
                    isTp ? { tpPrice: null } : { slPrice: null }
                  )
                );
              }}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      );
    }

    // 3. Position liquidation pill (read-only)
    if (item.kind === 'pos-liq') {
      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className="sim-overlay-pill sim-overlay-pill--liq"
          style={{ display: 'none' }}
          data-sim-pill={item.key}
        >
          <span>强平</span>
          <span>{formatPrice(item.price, precision)}</span>
        </div>
      );
    }

    // 4. Pending limit / stop order pill
    if (item.kind === 'order-limit') {
      const order = orderById.get(entityId);
      if (!order) return null;
      const isLong = order.side === 'LONG';
      const isStop = order.orderType === 'STOP';
      const orderKindLabel = isStop ? '突破' : '限价';
      const isArmedOrderSource =
        Boolean(dragState?.armed) &&
        dragState?.entityId === order.id &&
        (dragState.kind === 'order-tp' || dragState.kind === 'order-sl');

      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={[
            'sim-overlay-pill',
            isStop ? 'sim-overlay-pill--stop' : 'sim-overlay-pill--order',
            'sim-overlay-interactive',
            isHovered ? 'is-hovered' : '',
            isArmedOrderSource ? 'is-armed-source' : '',
            item.isDragging ? 'is-dragging' : '',
            item.isInvalid ? 'is-invalid' : '',
            item.isSaving ? 'is-saving' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
          data-sim-order-type={isStop ? 'STOP' : 'LIMIT'}
          onPointerEnter={() => setHoveredKey(item.key)}
          onPointerLeave={() => setHoveredKey((prev) => (prev === item.key ? null : prev))}
          onPointerDown={stopCanvasPointer}
          onMouseDown={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasDblClick}
        >
          <div
            className={`sim-ov-drag-handle${!canMutate ? ' is-readonly' : ''}`}
            title={
              !canMutate
                ? replayLockTitle
                : isStop
                  ? '上下拖动修改突破单触发价'
                  : '上下拖动修改限价挂单价格'
            }
            onPointerDown={(e) =>
              startPointerDrag(e, 'order-limit', order.id, 'line', order.limitPrice, item.price)
            }
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            <span
              className={`sim-ov-cap ${
                item.isInvalid
                  ? 'sim-ov-cap--invalid'
                  : isStop
                    ? 'sim-ov-cap--stop'
                    : 'sim-ov-cap--order'
              }`}
            >
              <GripIcon />
              <span
                className={`sim-ov-cap-side-dot ${
                  isLong ? 'sim-ov-cap-side-dot--long' : 'sim-ov-cap-side-dot--short'
                }`}
              />
              {orderKindLabel}
              {isLong ? '多' : '空'} {order.leverage}x
            </span>

            {item.isInvalid ? (
              <span className="sim-ov-warn-msg">
                <span>{dragValidation.reason}</span>
                <span className="sim-ov-warn-tag">松手取消</span>
              </span>
            ) : (
              <span className="sim-ov-seg">
                <span className="sim-ov-price">{formatPrice(item.price, precision)}</span>
                {item.isDragging && <span className="sim-ov-hint-inline">Esc取消</span>}
              </span>
            )}
          </div>

          {!item.isDragging && (
            <>
              <button
                type="button"
                className={`sim-ov-btn sim-ov-btn--tp ${order.tpPrice != null ? 'is-active' : ''} ${
                  isArmedOrderSource && dragState?.kind === 'order-tp' ? 'is-armed-trigger' : ''
                }`}
                data-sim-action="order-tp"
                disabled={isGlobalBusy || !canMutate}
                title={
                  !canMutate
                    ? replayLockTitle
                    : order.tpPrice != null
                      ? '拖动调整挂单止盈（或单击后在图面重新定位）'
                      : '按住上下拖动设定挂单止盈（或单击后在图面定位）'
                }
                onPointerDown={(e) =>
                  startPointerDrag(e, 'order-tp', order.id, 'button', order.tpPrice, order.limitPrice)
                }
                onMouseDown={stopCanvasPointer}
                onClick={stopCanvasPointer}
                onDoubleClick={stopCanvasDblClick}
              >
                {order.tpPrice != null ? 'TP' : '+TP'}
              </button>

              <button
                type="button"
                className={`sim-ov-btn sim-ov-btn--sl ${order.slPrice != null ? 'is-active' : ''} ${
                  isArmedOrderSource && dragState?.kind === 'order-sl' ? 'is-armed-trigger' : ''
                }`}
                data-sim-action="order-sl"
                disabled={isGlobalBusy || !canMutate}
                title={
                  !canMutate
                    ? replayLockTitle
                    : order.slPrice != null
                      ? '拖动调整挂单止损（或单击后在图面重新定位）'
                      : '按住上下拖动设定挂单止损（或单击后在图面定位）'
                }
                onPointerDown={(e) =>
                  startPointerDrag(e, 'order-sl', order.id, 'button', order.slPrice, order.limitPrice)
                }
                onMouseDown={stopCanvasPointer}
                onClick={stopCanvasPointer}
                onDoubleClick={stopCanvasDblClick}
              >
                {order.slPrice != null ? 'SL' : '+SL'}
              </button>

              <button
                type="button"
                className="sim-ov-btn sim-ov-btn--close"
                disabled={isGlobalBusy || !canMutate}
                title={!canMutate ? replayLockTitle : '撤销挂单'}
                aria-label="撤销挂单"
                onPointerDown={stopCanvasPointer}
                onMouseDown={stopCanvasPointer}
                onDoubleClick={stopCanvasDblClick}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isGlobalBusy || !canMutate) return;
                  void runMutation(item.key, () => interaction.onCancelOrder(order.id));
                }}
              >
                <CloseIcon />
              </button>
            </>
          )}
        </div>
      );
    }

    // 5. Pending order TP / SL pill
    if (item.kind === 'order-tp' || item.kind === 'order-sl') {
      const order = orderById.get(entityId);
      if (!order) return null;
      const isTp = item.kind === 'order-tp';
      const dragKind: DragKind = isTp ? 'order-tp' : 'order-sl';
      const originalPrice = isTp ? order.tpPrice : order.slPrice;
      const activeLimitDrag =
        dragState &&
        (dragState.moved || dragState.armed) &&
        dragState.kind === 'order-limit' &&
        dragState.entityId === order.id
          ? dragState.price
          : pendingCommit?.key === `order-limit:${order.id}`
            ? pendingCommit.price
            : order.limitPrice;
      const effectiveQty =
        activeLimitDrag > 0 && order.margin > 0 && order.leverage > 0
          ? (order.margin * order.leverage) / activeLimitDrag
          : order.quantity;
      const effectiveSl = !isTp ? item.price : order.slPrice;
      const isStop = order.orderType === 'STOP';
      const openFeeRate = isStop ? interaction.feeTaker : feeMaker;
      const closeFeeRate = interaction.feeTaker;
      const netPnl = computeOrderNetPnlAt(
        order.side,
        activeLimitDrag,
        effectiveQty,
        item.price,
        openFeeRate,
        closeFeeRate
      );
      const risk = resolveOrderRisk(
        order.side,
        activeLimitDrag,
        effectiveQty,
        effectiveSl,
        openFeeRate,
        closeFeeRate
      );
      const rMultiple = risk != null && risk > 0 ? netPnl / risk : null;
      const pnlTone = netPnl > 0.0005 ? 'pos' : netPnl < -0.0005 ? 'neg' : 'flat';
      const prefix = multiOrder
        ? `${isStop ? '突破' : '限价'}${order.side === 'LONG' ? '多' : '空'} `
        : isStop
          ? '突破 '
          : '挂单 ';

      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={[
            'sim-overlay-pill',
            'sim-overlay-interactive',
            isTp ? 'sim-overlay-pill--tp' : 'sim-overlay-pill--sl',
            isHovered ? 'is-hovered' : '',
            item.isDragging ? 'is-dragging' : '',
            item.isInvalid ? 'is-invalid' : '',
            item.isSaving ? 'is-saving' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
          onPointerEnter={() => setHoveredKey(item.key)}
          onPointerLeave={() => setHoveredKey((prev) => (prev === item.key ? null : prev))}
          onPointerDown={stopCanvasPointer}
          onMouseDown={stopCanvasPointer}
          onClick={stopCanvasPointer}
          onDoubleClick={stopCanvasDblClick}
        >
          <div
            className={`sim-ov-drag-handle${!canMutate ? ' is-readonly' : ''}`}
            title={
              !canMutate
                ? replayLockTitle
                : isTp
                  ? '上下拖动调整挂单止盈价'
                  : '上下拖动调整挂单止损价'
            }
            onPointerDown={(e) =>
              startPointerDrag(e, dragKind, order.id, 'line', originalPrice, item.price)
            }
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            <span
              className={`sim-ov-cap ${
                item.isInvalid
                  ? 'sim-ov-cap--invalid'
                  : isTp
                    ? 'sim-ov-cap--tp'
                    : 'sim-ov-cap--sl'
              }`}
            >
              <GripIcon />
              {prefix}
              {isTp ? 'TP' : 'SL'}
            </span>

            {item.isInvalid ? (
              <span className="sim-ov-warn-msg">
                <span>{dragValidation.reason}</span>
                <span className="sim-ov-warn-tag">松手取消</span>
              </span>
            ) : (
              <span className="sim-ov-seg">
                <span className="sim-ov-price">{formatPrice(item.price, precision)}</span>
                <span className="sim-ov-sep">|</span>
                <span className={`sim-ov-pnl sim-ov-pnl--${pnlTone}`}>
                  {formatSignedUsdt(netPnl)}
                </span>
                {rMultiple != null && (
                  <span className={`sim-ov-sub sim-ov-pnl--${pnlTone}`}>
                    ({formatSignedR(rMultiple)})
                  </span>
                )}
              </span>
            )}
          </div>

          {!item.isDragging && (
            <button
              type="button"
              className="sim-ov-btn sim-ov-btn--close"
              disabled={isGlobalBusy || !canMutate}
              title={!canMutate ? replayLockTitle : isTp ? '清除挂单止盈' : '清除挂单止损'}
              aria-label={isTp ? '清除挂单止盈' : '清除挂单止损'}
              onPointerDown={stopCanvasPointer}
              onMouseDown={stopCanvasPointer}
              onDoubleClick={stopCanvasDblClick}
              onClick={(e) => {
                e.stopPropagation();
                if (isGlobalBusy || !canMutate) return;
                void runMutation(item.key, () =>
                  interaction.onUpdateOrder(
                    order.id,
                    isTp ? { tpPrice: null } : { slPrice: null }
                  )
                );
              }}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      );
    }

    // 6. Pre-order draft preview pills (read-only)
    const draft = interaction.draft;
    if (!draft) return null;

    if (item.kind === 'draft-limit') {
      const isStopDraft = draft.orderType === 'STOP';
      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={`sim-overlay-pill sim-overlay-pill--draft ${
            isStopDraft ? 'sim-overlay-pill--draft-stop' : 'sim-overlay-pill--draft-limit'
          }`}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
        >
          <span>
            预估{isStopDraft ? '突破' : '限价'}
            {draft.side === 'LONG' ? '多' : '空'}
          </span>
          <span>{formatPrice(item.price, precision)}</span>
        </div>
      );
    }

    if (item.kind === 'draft-tp' || item.kind === 'draft-sl') {
      const isTp = item.kind === 'draft-tp';
      const openFeeRate = draft.orderType === 'LIMIT' ? feeMaker : interaction.feeTaker;
      const closeFeeRate = interaction.feeTaker;
      const netPnl = computeOrderNetPnlAt(
        draft.side,
        draft.entryPrice,
        draft.quantity,
        item.price,
        openFeeRate,
        closeFeeRate
      );
      const risk = resolveOrderRisk(
        draft.side,
        draft.entryPrice,
        draft.quantity,
        draft.slPrice,
        openFeeRate,
        closeFeeRate
      );
      const rMultiple = risk != null && risk > 0 ? netPnl / risk : null;

      return (
        <div
          key={`pill-${item.key}`}
          ref={bindPillRef(item.key)}
          className={`sim-overlay-pill sim-overlay-pill--draft ${
            isTp ? 'sim-overlay-pill--draft-tp' : 'sim-overlay-pill--draft-sl'
          }`}
          style={{ display: 'none' }}
          data-sim-pill={item.key}
        >
          <span>预估 {isTp ? 'TP' : 'SL'}</span>
          <span>{formatPrice(item.price, precision)}</span>
          <span className="sim-ov-sep">·</span>
          <span>{formatSignedUsdt(netPnl)}</span>
          {rMultiple != null && <span>({formatSignedR(rMultiple)})</span>}
        </div>
      );
    }

    return null;
  };

  return (
    <div
      className={[
        'sim-overlay-root',
        isActiveDrag ? 'is-dragging' : '',
        dragState?.armed ? 'is-armed' : '',
        hasQuickOrder ? 'has-price-axis-add' : '',
        hasActiveDrawingTool ? 'has-drawing-tool' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-theme={themeMode}
      data-sim-overlay="true"
    >
      <div ref={clipRef} className="sim-overlay-clip">
        <svg ref={svgRef} className="sim-overlay-svg" aria-hidden="true">
          {scene.zones.map((zone) => (
            <rect
              key={zone.key}
              ref={bindZoneRef(zone.key)}
              display="none"
              className={[
                'sim-overlay-zone',
                `sim-overlay-zone--${zone.tone}`,
                zone.active ? 'is-active' : '',
                zone.invalid ? 'is-invalid' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            />
          ))}

          {scene.lines.map((item) => (
            <g key={`svg-${item.key}`}>
              <line
                ref={bindLineRef(item.key)}
                display="none"
                stroke={item.stroke}
                strokeWidth={item.strokeWidth}
                strokeDasharray={item.dashArray}
                opacity={item.opacity ?? 1}
              />
              {item.anchorTimeMs != null && (
                <circle
                  ref={bindDotRef(item.key)}
                  display="none"
                  r={3.2}
                  fill={item.stroke}
                  stroke={isLight ? '#ffffff' : '#131722'}
                  strokeWidth={1.3}
                />
              )}
              <path
                ref={bindConnectorRef(item.key)}
                display="none"
                fill="none"
                stroke={item.stroke}
                strokeWidth={1}
                opacity={0.55}
              />
            </g>
          ))}
        </svg>

        {scene.lines.map(renderDraggableHitline)}

        {dragState?.armed && (
          <div
            className="sim-overlay-armed-backdrop sim-overlay-interactive"
            onPointerMove={(e) => {
              e.stopPropagation();
              const nextPrice = getPriceFromClientY(e.clientY);
              if (nextPrice === null) return;
              const session = dragRef.current;
              if (!session || !session.armed || nextPrice === session.price) return;
              const updated = { ...session, price: nextPrice };
              dragRef.current = updated;
              setDragState(updated);
            }}
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (e.button === 2) {
                cancelDrag();
                return;
              }
              if (e.button !== 0) return;
              const session = dragRef.current;
              if (!session || !session.armed) return;
              const finalPrice = getPriceFromClientY(e.clientY) ?? session.price;
              const check = validateDrag({ ...session, price: finalPrice }, interactionRef.current);
              if (!check.valid) {
                toast.warning(check.reason ?? '价格位置不合法', 2000);
                return;
              }
              dragRef.current = null;
              setDragState(null);
              commitDrag(session, finalPrice);
            }}
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              cancelDrag();
            }}
          />
        )}

        {scene.lines.map(renderPill)}

        {dragState?.armed && (
          <div
            className="sim-overlay-banner sim-overlay-interactive"
            onPointerDown={stopCanvasPointer}
            onMouseDown={stopCanvasPointer}
            onClick={stopCanvasPointer}
            onDoubleClick={stopCanvasDblClick}
          >
            <span>
              移动鼠标定位{dragLabelName(dragState.kind)} · 单击图面确认（也可按住按钮上下拖动）
            </span>
            <button
              type="button"
              className="sim-overlay-banner-cancel"
              onClick={(e) => {
                e.stopPropagation();
                cancelDrag();
              }}
            >
              取消 (Esc)
            </button>
          </div>
        )}
      </div>

      {/* Right price-axis live drag price badge */}
      <div
        ref={axisBadgeRef}
        className={`sim-overlay-axis-badge sim-overlay-axis-badge--${axisBadgeTone}`}
        style={{ display: 'none' }}
        data-active-drag-key={activeDragKey ?? undefined}
      >
        {isActiveDrag && dragState ? formatPrice(dragState.price, precision) : ''}
      </div>
    </div>
  );
});
