import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Pencil,
  Trash2,
  X,
} from 'lucide-react';
import { formatChartTime } from '@/chart/chart-time';
import { formatPrice } from '@/chart/chart-price';
import { confirmDialog } from '@/ui/feedback/confirm';
import { toast } from '@/ui/feedback/toast';
import {
  computePositionRMultiple,
  computePositionRoePct,
  computeUnrealizedPnl,
  simMarkKey,
} from './sim-math';
import type {
  SimAccountMetrics,
  SimCloseReason,
  SimEquityPoint,
  SimMarket,
  SimModifyPositionPayload,
  SimPosition,
  SimSavedRecord,
  SimStateResponse,
  SimUpdateRecordPayload,
} from './sim-types';
import type { CloseSimPositionOptions } from './useSimTrading';

export type SimDrawerTab = 'positions' | 'orders' | 'history' | 'stats' | 'records';

export interface SimNavigateTarget {
  market: SimMarket;
  symbol: string;
  timeMs?: number | null;
  inspectRecordId?: string | null;
}

interface SimTradingDrawerProps {
  currentMarket: SimMarket;
  currentSymbol: string;
  currentPricePrecision: number;
  state: SimStateResponse | null;
  metrics: SimAccountMetrics | null;
  markPricesByKey: Record<string, number>;
  busy: boolean;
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

function formatU(value: number, signed = false): string {
  if (!Number.isFinite(value)) return '0.00';
  const sign = signed && value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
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

function formatCreatedAtBeijing(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return formatChartTime(parsed);
}

function countSignificantDecimals(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const text = Math.abs(value)
    .toFixed(8)
    .replace(/\.?0+$/, '');
  return text.split('.')[1]?.length ?? 0;
}

function formatSimPrice(
  value: number | null | undefined,
  symbol: string,
  currentSymbol: string,
  currentPricePrecision: number
): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const rawDecimals = countSignificantDecimals(value);
  let digits: number;
  if (symbol === currentSymbol) {
    digits = Math.min(8, Math.max(currentPricePrecision, rawDecimals));
  } else {
    const abs = Math.abs(value);
    if (abs >= 100) digits = Math.max(2, Math.min(4, rawDecimals));
    else if (abs >= 1) digits = Math.max(2, Math.min(6, rawDecimals));
    else digits = Math.max(4, Math.min(8, rawDecimals));
  }
  return formatPrice(value, digits);
}

function formatPlainNumberInput(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '';
  const fixed = value.toFixed(10).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

function isPartiallyClosed(pos: Pick<SimPosition, 'quantity' | 'initialQuantity'>): boolean {
  return pos.initialQuantity > 0 && pos.quantity < pos.initialQuantity - 1e-9;
}

function SimEquityCurveSvg({
  points,
  initialBalance,
  currentEquity,
}: {
  points: readonly SimEquityPoint[];
  initialBalance: number;
  currentEquity?: number;
}) {
  const series = useMemo(() => {
    const vals = points
      .map((p) => p.equity)
      .filter((v) => Number.isFinite(v));
    if (vals.length === 0) {
      vals.push(initialBalance);
    }
    if (
      currentEquity != null &&
      Number.isFinite(currentEquity) &&
      Math.abs(vals[vals.length - 1] - currentEquity) > 0.01
    ) {
      vals.push(currentEquity);
    }
    if (vals.length === 1) {
      vals.push(vals[0]);
    }
    return vals;
  }, [points, initialBalance, currentEquity]);

  const width = 560;
  const height = 136;
  const padLeft = 58;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 16;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const minVal = Math.min(initialBalance, ...series);
  const maxVal = Math.max(initialBalance, ...series);
  const rawSpan = maxVal - minVal;
  const padSpan = rawSpan > 1 ? rawSpan * 0.14 : Math.max(100, initialBalance * 0.02);
  const yMin = minVal - padSpan;
  const yMax = maxVal + padSpan;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const toX = (idx: number) =>
    padLeft + (series.length <= 1 ? 0 : (idx / (series.length - 1)) * plotW);
  const toY = (val: number) =>
    padTop + ((yMax - val) / ySpan) * plotH;

  const linePath = series
    .map((v, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(v).toFixed(1)}`)
    .join(' ');
  const baseY = toY(initialBalance);
  const lastVal = series[series.length - 1];
  const isUp = lastVal >= initialBalance;
  const strokeColor = isUp ? 'var(--accent-green)' : 'var(--accent-red)';
  const areaPath = `${linePath} L ${toX(series.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${toX(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  return (
    <svg
      className="sim-curve-svg"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label="模拟账户资金曲线"
    >
      <defs>
        <linearGradient id="simCurveGradUp" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent-green)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--accent-green)" stopOpacity="0.01" />
        </linearGradient>
        <linearGradient id="simCurveGradDown" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent-red)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--accent-red)" stopOpacity="0.01" />
        </linearGradient>
      </defs>

      {/* Grid lines */}
      {[yMax, initialBalance, yMin].map((tick, idx) => {
        const y = toY(tick);
        return (
          <g key={idx}>
            <line
              x1={padLeft}
              x2={width - padRight}
              y1={y}
              y2={y}
              stroke={idx === 1 ? 'var(--border-active)' : 'var(--border-subtle)'}
              strokeDasharray={idx === 1 ? '4 4' : undefined}
              strokeWidth={1}
            />
            <text
              x={padLeft - 6}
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

      {/* Baseline reference */}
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
      <path
        d={areaPath}
        fill={isUp ? 'url(#simCurveGradUp)' : 'url(#simCurveGradDown)'}
      />
      <path
        d={linePath}
        fill="none"
        stroke={strokeColor}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle
        cx={toX(series.length - 1)}
        cy={toY(lastVal)}
        r={3.5}
        fill={strokeColor}
        stroke="var(--bg-dark-800)"
        strokeWidth={1.5}
      />
    </svg>
  );
}

export function SimTradingDrawer({
  currentMarket,
  currentSymbol,
  currentPricePrecision,
  state,
  metrics,
  markPricesByKey,
  busy,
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

  // Inline TP/SL edit state for open positions
  const [editingTpSlId, setEditingTpSlId] = useState<string | null>(null);
  const [editTpVal, setEditTpVal] = useState('');
  const [editSlVal, setEditSlVal] = useState('');

  // Inline note edit state for closed positions
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteVal, setEditNoteVal] = useState('');

  // Saved record detail edit state
  const [recordTitleInput, setRecordTitleInput] = useState('');
  const [recordNoteInput, setRecordNoteInput] = useState('');

  const dragStartYRef = useRef(0);
  const dragStartHeightRef = useRef(drawerHeight);

  useEffect(() => {
    if (!inspectedRecord) return;
    setRecordTitleInput(inspectedRecord.title);
    setRecordNoteInput(inspectedRecord.summaryNote);
  }, [inspectedRecord]);

  // Drag-to-resize handler
  useEffect(() => {
    if (!dragging) return;
    const handlePointerMove = (e: MouseEvent) => {
      const delta = dragStartYRef.current - e.clientY;
      const nextHeight = Math.max(
        MIN_DRAWER_HEIGHT,
        Math.min(MAX_DRAWER_HEIGHT, Math.round(dragStartHeightRef.current + delta))
      );
      onDrawerHeightChange(nextHeight);
    };
    const handlePointerUp = () => setDragging(false);
    window.addEventListener('mousemove', handlePointerMove);
    window.addEventListener('mouseup', handlePointerUp);
    return () => {
      window.removeEventListener('mousemove', handlePointerMove);
      window.removeEventListener('mouseup', handlePointerUp);
    };
  }, [dragging, onDrawerHeightChange]);

  const openPositions = state?.openPositions ?? [];
  const pendingOrders = state?.pendingOrders ?? [];
  const closedPositions = state?.closedPositions ?? [];
  const savedRecords = state?.savedRecords ?? [];

  const handleTabClick = (tab: SimDrawerTab) => {
    onActiveTabChange(tab);
    if (!drawerOpen) onToggleOpen();
  };

  const startEditTpSl = (pos: SimPosition) => {
    setEditingTpSlId(pos.id);
    setEditTpVal(formatPlainNumberInput(pos.tpPrice));
    setEditSlVal(formatPlainNumberInput(pos.slPrice));
  };

  const saveEditTpSl = async (pos: SimPosition) => {
    const tp = editTpVal.trim() === '' ? null : Number(editTpVal);
    const sl = editSlVal.trim() === '' ? null : Number(editSlVal);
    if (tp !== null && (!Number.isFinite(tp) || tp <= 0)) {
      toast.error('止盈价必须大于 0');
      return;
    }
    if (sl !== null && (!Number.isFinite(sl) || sl <= 0)) {
      toast.error('止损价必须大于 0');
      return;
    }
    try {
      await onModifyPosition(pos.id, { tpPrice: tp, slPrice: sl });
      setEditingTpSlId(null);
      toast.success('止盈止损已更新');
    } catch {
      // handled by hook
    }
  };

  const startEditNote = (pos: SimPosition) => {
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

  return (
    <section
      className={`sim-drawer${drawerOpen ? '' : ' is-collapsed'}`}
      style={{ height: drawerOpen ? drawerHeight : 34 }}
      aria-label="模拟交易持仓与记录"
      onKeyDown={stopInputKeys}
    >
      {drawerOpen && (
        <div
          className={`sim-drawer-resize-handle${dragging ? ' is-dragging' : ''}`}
          onMouseDown={(e) => {
            e.preventDefault();
            dragStartYRef.current = e.clientY;
            dragStartHeightRef.current = drawerHeight;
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
            className="sim-mini-btn"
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
          {activeTab === 'positions' && (
            openPositions.length === 0 ? (
              <div className="sim-empty-state">
                <span>当前无持仓</span>
                <small>在右侧模拟交易面板输入参数并提交市价或限价单。</small>
              </div>
            ) : (
              <div className="sim-table-wrap">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th>市场 / 品种</th>
                      <th>方向</th>
                      <th>保证金</th>
                      <th>开仓价</th>
                      <th>标记价</th>
                      <th>强平价</th>
                      <th>未实现盈亏</th>
                      <th>止盈 / 止损</th>
                      <th className="sim-col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openPositions.map((pos) => {
                      const mark = markPricesByKey[simMarkKey(pos.market, pos.symbol)];
                      const uPnl = computeUnrealizedPnl(pos, mark);
                      const roe = computePositionRoePct(pos, mark);
                      const isCurrent =
                        pos.market === currentMarket && pos.symbol === currentSymbol;
                      const isEditing = editingTpSlId === pos.id;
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
                                  symbol: pos.symbol,
                                  timeMs: pos.openedAtMs,
                                })
                              }
                              title="点击定位到该品种及开仓位置"
                            >
                              <span
                                className={`sim-badge ${
                                  pos.market === 'cfd'
                                    ? 'sim-badge-cfd'
                                    : 'sim-badge-perp'
                                }`}
                              >
                                {pos.market === 'cfd' ? 'CFD' : '永续'}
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
                          <td className="sim-mono">{formatU(pos.margin)} U</td>
                          <td className="sim-mono">
                            {formatSimPrice(pos.entryPrice, pos.symbol, currentSymbol, currentPricePrecision)}
                          </td>
                          <td className="sim-mono">
                            {mark ? formatSimPrice(mark, pos.symbol, currentSymbol, currentPricePrecision) : '请打开回放'}
                          </td>
                          <td className="sim-mono" style={{ color: 'var(--accent-orange)' }}>
                            {formatSimPrice(pos.liqPrice, pos.symbol, currentSymbol, currentPricePrecision)}
                          </td>
                          <td
                            className={`sim-mono ${
                              uPnl > 0 ? 'sim-pos' : uPnl < 0 ? 'sim-neg' : ''
                            }`}
                          >
                            {mark ? `${formatU(uPnl, true)} U (${roe > 0 ? '+' : ''}${roe.toFixed(1)}%)` : '—'}
                          </td>
                          <td>
                            {isEditing ? (
                              <div className="sim-inline-edit">
                                <input
                                  type="number"
                                  step="any"
                                  className="sim-inline-input sim-mono"
                                  value={editTpVal}
                                  onChange={(e) => setEditTpVal(e.target.value)}
                                  placeholder="止盈"
                                  aria-label="编辑止盈价"
                                />
                                <input
                                  type="number"
                                  step="any"
                                  className="sim-inline-input sim-mono"
                                  value={editSlVal}
                                  onChange={(e) => setEditSlVal(e.target.value)}
                                  placeholder="止损"
                                  aria-label="编辑止损价"
                                />
                                <button
                                  type="button"
                                  className="sim-mini-btn is-primary"
                                  onClick={() => void saveEditTpSl(pos)}
                                  disabled={busy}
                                  title="保存"
                                >
                                  <Check size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="sim-mini-btn"
                                  onClick={() => setEditingTpSlId(null)}
                                  title="取消"
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            ) : (
                              <div className="sim-inline-edit">
                                <span className="sim-mono">
                                  <span className="sim-pos">
                                    {pos.tpPrice != null
                                      ? formatSimPrice(pos.tpPrice, pos.symbol, currentSymbol, currentPricePrecision)
                                      : '—'}
                                  </span>
                                  {' / '}
                                  <span className="sim-neg">
                                    {pos.slPrice != null
                                      ? formatSimPrice(pos.slPrice, pos.symbol, currentSymbol, currentPricePrecision)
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
                          <td className="sim-col-actions">
                            <div className="sim-row-actions">
                              <button
                                type="button"
                                className="sim-mini-btn"
                                disabled={busy || !mark}
                                onClick={() => void onClosePosition(pos.id, { ratio: 0.25 }).catch(() => {})}
                              >
                                25%
                              </button>
                              <button
                                type="button"
                                className="sim-mini-btn"
                                disabled={busy || !mark}
                                onClick={() => void onClosePosition(pos.id, { ratio: 0.5 }).catch(() => {})}
                              >
                                50%
                              </button>
                              <button
                                type="button"
                                className="sim-mini-btn is-danger"
                                disabled={busy || !mark}
                                onClick={() => void onClosePosition(pos.id, { ratio: 1 }).catch(() => {})}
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
            )
          )}

          {/* TAB 2: PENDING ORDERS */}
          {activeTab === 'orders' && (
            pendingOrders.length === 0 ? (
              <div className="sim-empty-state">
                <span>当前无限价挂单</span>
                <small>在下单面板切换到「限价单」可挂入待撮合委托。</small>
              </div>
            ) : (
              <div className="sim-table-wrap">
                <table className="sim-table">
                  <thead>
                    <tr>
                      <th>市场 / 品种</th>
                      <th>方向</th>
                      <th>委托价</th>
                      <th>保证金</th>
                      <th>止盈 / 止损</th>
                      <th>下单时间</th>
                      <th className="sim-col-actions">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pendingOrders.map((ord) => (
                      <tr key={ord.id}>
                        <td>
                          <button
                            type="button"
                            className="sim-symbol-link"
                            onClick={() =>
                              onNavigateTarget({
                                market: ord.market,
                                symbol: ord.symbol,
                                timeMs: ord.createdAtMs,
                              })
                            }
                          >
                            <span
                              className={`sim-badge ${
                                ord.market === 'cfd'
                                  ? 'sim-badge-cfd'
                                  : 'sim-badge-perp'
                              }`}
                            >
                              {ord.market === 'cfd' ? 'CFD' : '永续'}
                            </span>
                            <span>{ord.symbol}</span>
                          </button>
                        </td>
                        <td>
                          <span
                            className={`sim-badge ${
                              ord.side === 'LONG'
                                ? 'sim-badge-long'
                                : 'sim-badge-short'
                            }`}
                          >
                            {ord.side === 'LONG' ? '限价多' : '限价空'} {ord.leverage}x
                          </span>
                        </td>
                        <td className="sim-mono">
                          {formatSimPrice(ord.limitPrice, ord.symbol, currentSymbol, currentPricePrecision)}
                        </td>
                        <td className="sim-mono">{formatU(ord.margin)} U</td>
                        <td className="sim-mono">
                          <span className="sim-pos">
                            {ord.tpPrice != null
                              ? formatSimPrice(ord.tpPrice, ord.symbol, currentSymbol, currentPricePrecision)
                              : '—'}
                          </span>
                          {' / '}
                          <span className="sim-neg">
                            {ord.slPrice != null
                              ? formatSimPrice(ord.slPrice, ord.symbol, currentSymbol, currentPricePrecision)
                              : '—'}
                          </span>
                        </td>
                        <td className="sim-mono sim-muted">
                          {formatChartTime(ord.createdAtMs)}
                        </td>
                        <td className="sim-col-actions">
                          <button
                            type="button"
                            className="sim-mini-btn is-danger"
                            disabled={busy}
                            onClick={() => void onCancelOrder(ord.id).catch(() => {})}
                          >
                            撤单
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {/* TAB 3: CLOSED TRADES HISTORY */}
          {activeTab === 'history' && (
            closedPositions.length === 0 ? (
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
                      <th>市场 / 品种</th>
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
                              <span
                                className={`sim-badge ${
                                  pos.market === 'cfd'
                                    ? 'sim-badge-cfd'
                                    : 'sim-badge-perp'
                                }`}
                              >
                                {pos.market === 'cfd' ? 'CFD' : '永续'}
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
                            {formatSimPrice(pos.entryPrice, pos.symbol, currentSymbol, currentPricePrecision)} →{' '}
                            {pos.exitPrice != null
                              ? formatSimPrice(pos.exitPrice, pos.symbol, currentSymbol, currentPricePrecision)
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
                            {formatU(totalFee)} U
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
                            {formatU(pos.realizedPnl, true)} U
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
                                    if (e.key === 'Enter') void saveEditNote(pos.id);
                                    if (e.key === 'Escape') setEditingNoteId(null);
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
            )
          )}

          {/* TAB 4: STATS & EQUITY CURVE */}
          {activeTab === 'stats' && (
            <div className="sim-stats-layout">
              <div className="sim-kpi-grid">
                <div className="sim-kpi-card">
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
                    {formatU(metrics?.totalPnl ?? 0, true)} U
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
                  <small className="sim-mono">
                    均盈 {formatU(metrics?.avgWin ?? 0)} / 均亏{' '}
                    {formatU(metrics?.avgLoss ?? 0)}
                  </small>
                </div>
                <div className="sim-kpi-card">
                  <span title="按成交时的账户余额和当前净值计算，不含逐根 K 线的浮盈浮亏历史">最大回撤（成交点）</span>
                  <strong className="sim-mono sim-neg">
                    -{(metrics?.maxDrawdownPct ?? 0).toFixed(2)}%
                  </strong>
                  <small className="sim-mono">
                    -{formatU(metrics?.maxDrawdownAmount ?? 0)} U
                  </small>
                </div>
                <div className="sim-kpi-card">
                  <span>累计手续费</span>
                  <strong className="sim-mono">
                    {formatU(metrics?.totalFees ?? 0)} U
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
                  <span>资金曲线（初始 {formatU(state?.account.initialBalance ?? 10000)} U）</span>
                  <strong className="sim-mono">
                    当前 {formatU(metrics?.equity ?? 10000)} U
                  </strong>
                </div>
                <div className="sim-curve-svg-wrap">
                  <SimEquityCurveSvg
                    points={state?.equityCurve ?? []}
                    initialBalance={state?.account.initialBalance ?? 10000}
                    currentEquity={metrics?.equity}
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 5: SAVED RECORDS */}
          {activeTab === 'records' && (
            inspectedRecord ? (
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
                      disabled={busy}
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
                    disabled={busy}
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
                        {formatU(inspectedRecord.finalEquity)} U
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
                        {formatU(inspectedRecord.realizedPnl, true)} U (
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
                        {formatU(inspectedRecord.totalFees)} U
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
                        {formatU(inspectedRecord.initialBalance)} →{' '}
                        {formatU(inspectedRecord.finalEquity)} U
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
                          <th>市场 / 品种</th>
                          <th>方向</th>
                          <th>开仓 → 平仓</th>
                          <th>净盈亏 / R</th>
                          <th>原因</th>
                          <th>备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        {inspectedRecord.trades.map((trade) => {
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
                                  <span
                                    className={`sim-badge ${
                                      trade.market === 'cfd'
                                        ? 'sim-badge-cfd'
                                        : 'sim-badge-perp'
                                    }`}
                                  >
                                    {trade.market === 'cfd' ? 'CFD' : '永续'}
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
                                {formatSimPrice(trade.entryPrice, trade.symbol, currentSymbol, currentPricePrecision)} →{' '}
                                {trade.exitPrice != null
                                  ? formatSimPrice(trade.exitPrice, trade.symbol, currentSymbol, currentPricePrecision)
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
                                {formatU(trade.realizedPnl, true)} U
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
                      <strong>{formatU(rec.finalEquity)} U</strong>
                      <span
                        className={
                          rec.realizedPnl > 0
                            ? 'sim-pos'
                            : rec.realizedPnl < 0
                              ? 'sim-neg'
                              : 'sim-muted'
                        }
                      >
                        {formatU(rec.realizedPnl, true)} U ({rec.returnPct > 0 ? '+' : ''}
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
            )
          )}
        </div>
      )}
    </section>
  );
}
