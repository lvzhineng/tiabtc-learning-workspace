import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { ChartView } from './chart-view';
import { formatPrice } from './chart-price';
import type {
  SimChartInteraction,
  SimOverlayPosition,
} from '@/features/sim-trading/sim-types';
import {
  clampPrecision,
  computePositionNetPnlAt,
  formatSignedUsdt,
  roundPrice,
  stopCanvasDblClick,
  stopCanvasPointer,
} from './sim-overlay-helpers';

export interface SimPriceAxisMenuProps {
  chart: ChartView;
  price: number;
  anchorX: number;
  anchorY: number;
  interaction: SimChartInteraction;
  themeMode?: 'dark' | 'light';
  onClose: () => void;
}

type PriceZone = 'below' | 'above' | 'near';

interface QuickOrderAction {
  key: string;
  title: string;
  enTag: string;
  subtitle: string;
  side: 'LONG' | 'SHORT';
  orderType: 'MARKET' | 'LIMIT' | 'STOP';
  price: number;
  tone: 'long' | 'short';
  isStop: boolean;
  disabled: boolean;
}

interface PositionTpSlAction {
  key: string;
  position: SimOverlayPosition;
  kind: 'tp' | 'sl';
  estNetPnl: number;
}

const EDGE_PAD_PX = 8;
const MENU_GAP_X = 14;

function formatCompactUsdt(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 0 : abs >= 100 ? 1 : 2;
  const formatted = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  }).format(value);
  return formatted;
}

function formatDiffPct(targetPrice: number, markPrice: number): {
  text: string;
  tone: 'up' | 'down' | 'flat';
} {
  const pct = ((targetPrice - markPrice) / markPrice) * 100;
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.005) {
    return { text: '0.00%', tone: 'flat' };
  }
  return {
    text: `${pct > 0 ? '+' : '-'}${Math.abs(pct).toFixed(2)}%`,
    tone: pct > 0 ? 'up' : 'down',
  };
}

export const SimPriceAxisMenu = memo(function SimPriceAxisMenu({
  chart,
  price,
  anchorX,
  anchorY,
  interaction,
  themeMode = 'dark',
  onClose,
}: SimPriceAxisMenuProps) {
  const quickOrder = interaction.quickOrder;
  const menuRef = useRef<HTMLDivElement>(null);
  const guideRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [prefillMode, setPrefillMode] = useState<'primary' | 'alt'>('primary');
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: Math.max(EDGE_PAD_PX, anchorX - 280),
    top: Math.max(EDGE_PAD_PX, anchorY - 24),
    ready: false,
  });

  const precision = clampPrecision(interaction.pricePrecision);
  const tick = Math.pow(10, -precision);
  const targetPrice = useMemo(() => roundPrice(price, precision), [price, precision]);
  const markPrice =
    interaction.markPrice != null &&
    Number.isFinite(interaction.markPrice) &&
    interaction.markPrice > 0
      ? interaction.markPrice
      : null;

  const zone: PriceZone = useMemo(() => {
    if (markPrice == null) return 'near';
    const halfTick = tick * 0.5;
    if (targetPrice < markPrice - halfTick) return 'below';
    if (targetPrice > markPrice + halfTick) return 'above';
    return 'near';
  }, [targetPrice, markPrice, tick]);

  // Reset prefill toggle whenever target price or zone changes.
  useEffect(() => {
    setPrefillMode('primary');
    setSubmittingKey(null);
  }, [targetPrice, zone, anchorX, anchorY]);

  // Keep the subtle target price guide line synced to chart viewport coordinates.
  const syncGuideLine = useCallback(() => {
    const guide = guideRef.current;
    if (!guide) return;
    const pane = chart.paneSize();
    if (pane.width <= 0 || pane.height <= 0) {
      guide.style.display = 'none';
      return;
    }
    const coordY = chart.priceToCoordinate(targetPrice);
    const y = coordY !== null && Number.isFinite(coordY) ? coordY : anchorY;
    if (y < pane.y || y > pane.y + pane.height) {
      guide.style.display = 'none';
      return;
    }
    guide.style.display = 'block';
    guide.style.left = `${Math.round(pane.x)}px`;
    guide.style.width = `${Math.round(pane.width)}px`;
    guide.style.transform = `translate3d(0, ${Math.round(y)}px, 0)`;
  }, [chart, targetPrice, anchorY]);

  useLayoutEffect(() => {
    syncGuideLine();
    chart.subscribeVisibleLogicalRangeChange(syncGuideLine);
    return () => {
      chart.unsubscribeVisibleLogicalRangeChange(syncGuideLine);
    };
  }, [chart, syncGuideLine]);

  // Measure actual menu dimensions and clamp within chart.plot bounds.
  const updateMenuPosition = useCallback(() => {
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const plotRect = chart.plot.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const plotW = plotRect.width;
    const plotH = plotRect.height;
    const menuW = menuRect.width || 276;
    const menuH = menuRect.height || 220;
    if (plotW <= 0 || plotH <= 0) return;

    const preferredLeft = anchorX - menuW - MENU_GAP_X;
    const clampedLeft = Math.max(
      EDGE_PAD_PX,
      Math.min(plotW - menuW - EDGE_PAD_PX, preferredLeft)
    );
    const preferredTop = anchorY - 24;
    const clampedTop = Math.max(
      EDGE_PAD_PX,
      Math.min(plotH - menuH - EDGE_PAD_PX, preferredTop)
    );
    setMenuPos((prev) =>
      prev.ready &&
      Math.abs(prev.left - clampedLeft) < 0.5 &&
      Math.abs(prev.top - clampedTop) < 0.5
        ? prev
        : { left: clampedLeft, top: clampedTop, ready: true }
    );
  }, [chart, anchorX, anchorY]);

  useLayoutEffect(() => {
    updateMenuPosition();
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const observer = new ResizeObserver(updateMenuPosition);
    observer.observe(menuEl);
    observer.observe(chart.plot);
    return () => observer.disconnect();
  }, [chart, updateMenuPosition]);

  // Block native wheel events on menu from reaching TradeCanvas zoom handler.
  useEffect(() => {
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      const canScroll = menuEl.scrollHeight > menuEl.clientHeight + 1;
      if (!canScroll) {
        event.preventDefault();
      }
    };
    menuEl.addEventListener('wheel', onWheel, { passive: false });
    return () => menuEl.removeEventListener('wheel', onWheel);
  }, []);

  // Move focus into the menu on mount and restore previous focus when closed.
  useEffect(() => {
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const firstItem = menuEl.querySelector<HTMLElement>(
      '[role="menuitem"]:not(:disabled)'
    );
    (firstItem ?? menuEl).focus({ preventScroll: true });

    return () => {
      const active = document.activeElement;
      const focusWasInMenu =
        !active || active === document.body || menuEl.contains(active);
      if (focusWasInMenu && previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  // Dismiss on Escape, outside click, or right-click.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    let attachMouseTimer: number | null = null;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      onCloseRef.current();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    // Defer mousedown binding to next tick so the opening mousedown on TradeCanvas's "+" button never self-closes.
    attachMouseTimer = window.setTimeout(() => {
      attachMouseTimer = null;
      window.addEventListener('mousedown', handleOutsideMouseDown, true);
    }, 0);

    return () => {
      if (attachMouseTimer !== null) {
        window.clearTimeout(attachMouseTimer);
      }
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('mousedown', handleOutsideMouseDown, true);
    };
  }, []);

  const handleMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        const menuEl = menuRef.current;
        if (!menuEl) return;
        const focusable = Array.from(
          menuEl.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        );
        if (focusable.length === 0) return;
        const currentIndex = focusable.indexOf(document.activeElement as HTMLElement);
        const nextIndex = event.shiftKey
          ? currentIndex <= 0
            ? focusable.length - 1
            : currentIndex - 1
          : currentIndex >= focusable.length - 1 || currentIndex < 0
            ? 0
            : currentIndex + 1;
        focusable[nextIndex].focus({ preventScroll: true });
        return;
      }

      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        event.preventDefault();
        event.stopPropagation();
        const menuEl = menuRef.current;
        if (!menuEl) return;
        const items = Array.from(
          menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')
        );
        if (items.length === 0) return;

        if (event.key === 'Home') {
          items[0].focus({ preventScroll: true });
          return;
        }
        if (event.key === 'End') {
          items[items.length - 1].focus({ preventScroll: true });
          return;
        }

        const currentIndex = items.indexOf(document.activeElement as HTMLElement);
        const nextIndex =
          event.key === 'ArrowDown'
            ? currentIndex >= 0
              ? (currentIndex + 1) % items.length
              : 0
            : currentIndex >= 0
              ? (currentIndex - 1 + items.length) % items.length
              : items.length - 1;
        items[nextIndex].focus({ preventScroll: true });
        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (event.key === ' ' || event.code === 'Space') {
        event.stopPropagation();
        if (!(event.target instanceof HTMLButtonElement)) {
          event.preventDefault();
        }
        return;
      }

      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        /^[1-7]$/.test(event.key)
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    []
  );

  const positionActions = useMemo<PositionTpSlAction[]>(() => {
    if (
      !quickOrder?.replayActive ||
      markPrice == null ||
      zone === 'near' ||
      interaction.positions.length === 0
    ) {
      return [];
    }
    const sorted = [...interaction.positions].sort((a, b) => b.openedAtMs - a.openedAtMs);
    const items: PositionTpSlAction[] = [];
    for (const pos of sorted) {
      const isLong = pos.side === 'LONG';
      const tpSideOk = isLong ? targetPrice > markPrice : targetPrice < markPrice;
      const tpSlClear =
        pos.slPrice == null ||
        !Number.isFinite(pos.slPrice) ||
        pos.slPrice <= 0 ||
        (isLong ? targetPrice > pos.slPrice : targetPrice < pos.slPrice);

      if (tpSideOk && tpSlClear) {
        items.push({
          key: `tp:${pos.id}`,
          position: pos,
          kind: 'tp',
          estNetPnl: computePositionNetPnlAt(pos, targetPrice, interaction.feeTaker),
        });
        continue;
      }

      const slSideOk = isLong ? targetPrice < markPrice : targetPrice > markPrice;
      const slLiqClear =
        !Number.isFinite(pos.liqPrice) ||
        pos.liqPrice <= 0 ||
        (isLong ? targetPrice > pos.liqPrice : targetPrice < pos.liqPrice);
      const slTpClear =
        pos.tpPrice == null ||
        !Number.isFinite(pos.tpPrice) ||
        pos.tpPrice <= 0 ||
        (isLong ? targetPrice < pos.tpPrice : targetPrice > pos.tpPrice);

      if (slSideOk && slLiqClear && slTpClear) {
        items.push({
          key: `sl:${pos.id}`,
          position: pos,
          kind: 'sl',
          estNetPnl: computePositionNetPnlAt(pos, targetPrice, interaction.feeTaker),
        });
      }
    }
    return items;
  }, [quickOrder?.replayActive, markPrice, zone, interaction.positions, targetPrice, interaction.feeTaker]);

  if (!quickOrder) return null;

  const isBusy = Boolean(interaction.busy) || submittingKey !== null;
  const safeMargin = Number.isFinite(quickOrder.margin) ? quickOrder.margin : 0;
  const safeLeverage =
    Number.isFinite(quickOrder.leverage) && quickOrder.leverage > 0
      ? Math.round(quickOrder.leverage)
      : 1;
  const safeAvailable = Number.isFinite(quickOrder.availableBalance)
    ? quickOrder.availableBalance
    : 0;
  const marginText = formatCompactUsdt(safeMargin);
  const specText = safeMargin > 0 ? `${marginText} U · ${safeLeverage}x` : '未设保证金';
  const safeFeeMaker =
    quickOrder.feeMaker != null && Number.isFinite(quickOrder.feeMaker)
      ? Math.max(0, quickOrder.feeMaker)
      : 0.0002;
  const estMakerFee = safeMargin * safeLeverage * safeFeeMaker;
  const estTakerFee = safeMargin * safeLeverage * Math.max(0, interaction.feeTaker);
  const missingMargin = safeMargin <= 0;
  const limitInsufficient = !missingMargin && safeMargin + estMakerFee > safeAvailable + 1e-6;
  const takerInsufficient = !missingMargin && safeMargin + estTakerFee > safeAvailable + 1e-6;

  let balanceHint: string | null = null;
  if (missingMargin) {
    balanceHint = '当前保证金为 0，请点击下方「填入面板预览」设置仓位';
  } else if (safeMargin > safeAvailable + 1e-6) {
    balanceHint = `可用余额不足（可用 ${formatCompactUsdt(safeAvailable)} U），可填入面板调整仓位`;
  } else if (limitInsufficient || takerInsufficient) {
    balanceHint = `余额不足以覆盖保证金与手续费（可用 ${formatCompactUsdt(safeAvailable)} U）`;
  }

  const quickActions: QuickOrderAction[] =
    quickOrder.replayActive && markPrice != null
      ? zone === 'below'
        ? [
            {
              key: 'buy-limit',
              title: '买入限价',
              enTag: 'Buy Limit',
              subtitle: '回调接多',
              side: 'LONG',
              orderType: 'LIMIT',
              price: targetPrice,
              tone: 'long',
              isStop: false,
              disabled: isBusy || missingMargin || limitInsufficient,
            },
            {
              key: 'sell-stop',
              title: '卖出突破',
              enTag: 'Sell Stop',
              subtitle: '跌破追空',
              side: 'SHORT',
              orderType: 'STOP',
              price: targetPrice,
              tone: 'short',
              isStop: true,
              disabled: isBusy || missingMargin || takerInsufficient,
            },
          ]
        : zone === 'above'
          ? [
              {
                key: 'sell-limit',
                title: '卖出限价',
                enTag: 'Sell Limit',
                subtitle: '反弹做空',
                side: 'SHORT',
                orderType: 'LIMIT',
                price: targetPrice,
                tone: 'short',
                isStop: false,
                disabled: isBusy || missingMargin || limitInsufficient,
              },
              {
                key: 'buy-stop',
                title: '买入突破',
                enTag: 'Buy Stop',
                subtitle: '突破追多',
                side: 'LONG',
                orderType: 'STOP',
                price: targetPrice,
                tone: 'long',
                isStop: true,
                disabled: isBusy || missingMargin || takerInsufficient,
              },
            ]
          : [
              {
                key: 'market-long',
                title: '市价做多',
                enTag: 'Market Long',
                subtitle: '按现价开多',
                side: 'LONG',
                orderType: 'MARKET',
                price: markPrice,
                tone: 'long',
                isStop: false,
                disabled: isBusy || missingMargin || takerInsufficient,
              },
              {
                key: 'market-short',
                title: '市价做空',
                enTag: 'Market Short',
                subtitle: '按现价开空',
                side: 'SHORT',
                orderType: 'MARKET',
                price: markPrice,
                tone: 'short',
                isStop: false,
                disabled: isBusy || missingMargin || takerInsufficient,
              },
            ]
      : [];

  const prefillOptions: {
    primary: { label: string; side: 'LONG' | 'SHORT'; orderType: 'LIMIT' | 'STOP' };
    alt: { label: string; side: 'LONG' | 'SHORT'; orderType: 'LIMIT' | 'STOP' };
  } =
    zone === 'below'
      ? {
          primary: { label: '限价多', side: 'LONG', orderType: 'LIMIT' },
          alt: { label: '突破空', side: 'SHORT', orderType: 'STOP' },
        }
      : zone === 'above'
        ? {
            primary: { label: '限价空', side: 'SHORT', orderType: 'LIMIT' },
            alt: { label: '突破多', side: 'LONG', orderType: 'STOP' },
          }
        : {
            primary: { label: '限价多', side: 'LONG', orderType: 'LIMIT' },
            alt: { label: '限价空', side: 'SHORT', orderType: 'LIMIT' },
          };

  const selectedPrefill = prefillMode === 'alt' ? prefillOptions.alt : prefillOptions.primary;
  const diffInfo = markPrice != null ? formatDiffPct(targetPrice, markPrice) : null;

  const handleQuickAction = async (action: QuickOrderAction) => {
    if (action.disabled) return;
    setSubmittingKey(action.key);
    try {
      await quickOrder.onQuickPlaceOrder({
        side: action.side,
        orderType: action.orderType,
        price: action.price,
      });
      onClose();
    } catch {
      // Error toast is already handled by useSimTrading.
      setSubmittingKey(null);
    }
  };

  const handlePositionTpSl = async (item: PositionTpSlAction) => {
    if (isBusy) return;
    setSubmittingKey(item.key);
    try {
      await interaction.onUpdatePositionTpSl(
        item.position.id,
        item.kind === 'tp' ? { tpPrice: targetPrice } : { slPrice: targetPrice }
      );
      onClose();
    } catch {
      // Error toast is already handled by useSimTrading.
      setSubmittingKey(null);
    }
  };

  return (
    <>
      <div
        ref={guideRef}
        className="sim-price-axis-guide"
        data-theme={themeMode}
        style={{ display: 'none' }}
        aria-hidden="true"
      />
      <div
        ref={menuRef}
        className="sim-price-axis-menu sim-overlay-interactive"
        data-theme={themeMode}
        data-sim-price-axis-menu="true"
        role="menu"
        tabIndex={-1}
        aria-label="价格轴快捷下单菜单"
        style={{
          transform: `translate3d(${Math.round(menuPos.left)}px, ${Math.round(menuPos.top)}px, 0)`,
          opacity: menuPos.ready ? 1 : 0,
        }}
        onKeyDown={handleMenuKeyDown}
        onBlur={(event) => {
          const nextTarget = event.relatedTarget as Node | null;
          if (nextTarget && !menuRef.current?.contains(nextTarget)) {
            onCloseRef.current();
          }
        }}
        onPointerDown={stopCanvasPointer}
        onMouseDown={stopCanvasPointer}
        onClick={stopCanvasPointer}
        onDoubleClick={stopCanvasDblClick}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }}
      >
        <div className="sim-pam-header">
          <div className="sim-pam-price-row">
            <span className="sim-pam-at">@</span>
            <span className="sim-pam-price">{formatPrice(targetPrice, precision)}</span>
            {diffInfo && (
              <span className={`sim-pam-diff sim-pam-diff--${diffInfo.tone}`}>
                {diffInfo.text}
              </span>
            )}
          </div>
          <button
            type="button"
            className="sim-pam-close"
            title="关闭 (Esc)"
            aria-label="关闭价格轴菜单"
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M2.2 2.2L7.8 7.8M7.8 2.2L2.2 7.8" />
            </svg>
          </button>
        </div>

        {!quickOrder.replayActive ? (
          <div className="sim-pam-empty">
            <div className="sim-pam-empty-title">回放模式下支持点击价格轴下单</div>
            <div className="sim-pam-empty-desc">
              进入回放后即可在此直接挂限价单、突破单或设置持仓止盈止损
            </div>
            <button
              type="button"
              className="sim-pam-start-btn"
              data-sim-pam-action="start-replay"
              onClick={(event) => {
                event.stopPropagation();
                quickOrder.onStartReplay();
                onClose();
              }}
            >
              从当前位置开始回放
            </button>
          </div>
        ) : markPrice == null ? (
          <div className="sim-pam-empty">
            <div className="sim-pam-empty-desc">正在等待当前品种回放报价加载…</div>
          </div>
        ) : (
          <>
            {quickOrder.sizingMode === 'risk' && (
              <div
                className="sim-pam-notice"
                role="note"
                data-sim-pam-risk-notice="true"
              >
                当前为以损定仓模式：快捷下单将按固定保证金
                {safeMargin > 0 ? `（${marginText} U）` : ''}
                且不含止损；如需以损定仓请点「填入面板预览」
              </div>
            )}

            <div className="sim-pam-section">
              {quickActions.map((action) => (
                <button
                  key={action.key}
                  type="button"
                  role="menuitem"
                  className={[
                    'sim-pam-item',
                    `sim-pam-item--${action.tone}`,
                    action.isStop ? 'sim-pam-item--stop' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-sim-pam-action={action.key}
                  disabled={action.disabled}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleQuickAction(action);
                  }}
                >
                  <span className="sim-pam-item-left">
                    <span className={`sim-pam-dot sim-pam-dot--${action.tone}`} aria-hidden="true" />
                    <span className="sim-pam-item-text">
                      <span className="sim-pam-item-title-line">
                        <span className="sim-pam-item-title">{action.title}</span>
                        <span
                          className={`sim-pam-en-tag ${action.isStop ? 'sim-pam-en-tag--stop' : ''}`}
                        >
                          {action.enTag}
                        </span>
                      </span>
                      <span className="sim-pam-item-sub">{action.subtitle}</span>
                    </span>
                  </span>
                  <span className="sim-pam-spec">
                    {submittingKey === action.key ? '提交中…' : specText}
                  </span>
                </button>
              ))}

              {balanceHint && (
                <div className="sim-pam-warn" role="status">
                  {balanceHint}
                </div>
              )}
            </div>

            {positionActions.length > 0 && (
              <div className="sim-pam-section sim-pam-section--divided">
                <div className="sim-pam-section-label">当前持仓联动</div>
                {positionActions.map((item) => {
                  const isLong = item.position.side === 'LONG';
                  const isTp = item.kind === 'tp';
                  const pnlTone =
                    item.estNetPnl > 0.0005
                      ? 'pos'
                      : item.estNetPnl < -0.0005
                        ? 'neg'
                        : 'flat';
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      className={`sim-pam-item sim-pam-item--${isTp ? 'tp' : 'sl'}`}
                      data-sim-pam-action={`set-pos-${item.kind}`}
                      disabled={isBusy}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handlePositionTpSl(item);
                      }}
                    >
                      <span className="sim-pam-item-left">
                        <span className={`sim-pam-badge sim-pam-badge--${isTp ? 'tp' : 'sl'}`}>
                          {isTp ? 'TP' : 'SL'}
                        </span>
                        <span className="sim-pam-item-text">
                          <span className="sim-pam-item-title-line">
                            <span className="sim-pam-item-title">
                              {isTp ? '设为持仓止盈 (TP)' : '设为持仓止损 (SL)'}
                            </span>
                          </span>
                          <span className="sim-pam-item-sub">
                            {isLong ? '多单' : '空单'} {item.position.leverage}x · 均价{' '}
                            {formatPrice(item.position.entryPrice, precision)}
                          </span>
                        </span>
                      </span>
                      <span className={`sim-pam-pnl sim-pam-pnl--${pnlTone}`}>
                        {submittingKey === item.key ? '更新中…' : formatSignedUsdt(item.estNetPnl)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="sim-pam-footer">
              <div className="sim-pam-prefill-bar">
                <span className="sim-pam-prefill-label">填入方向</span>
                <div className="sim-pam-prefill-pills" role="group" aria-label="预填委托类型">
                  <button
                    type="button"
                    className={`sim-pam-pill-toggle ${prefillMode === 'primary' ? 'is-active' : ''}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPrefillMode('primary');
                    }}
                  >
                    {prefillOptions.primary.label}
                  </button>
                  <button
                    type="button"
                    className={`sim-pam-pill-toggle ${prefillMode === 'alt' ? 'is-active' : ''} ${
                      prefillOptions.alt.orderType === 'STOP' ? 'is-stop' : ''
                    }`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPrefillMode('alt');
                    }}
                  >
                    {prefillOptions.alt.label}
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="sim-pam-prefill-btn"
                data-sim-pam-action="prefill-panel"
                disabled={isBusy}
                onClick={(event) => {
                  event.stopPropagation();
                  quickOrder.onPrefillOrder({
                    side: selectedPrefill.side,
                    orderType: selectedPrefill.orderType,
                    price: targetPrice,
                  });
                  onClose();
                }}
              >
                <span>填入面板预览（配止盈/止损）</span>
                <span className="sim-pam-prefill-tag">{selectedPrefill.label}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
});
