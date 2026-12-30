import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ChevronDown,
  ChevronRight,
  PanelRightClose,
  Play,
  RotateCcw,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  StickyNote,
} from 'lucide-react';
import { formatPrice } from '@/chart/chart-price';
import { confirmDialog } from '@/ui/feedback/confirm';
import { toast } from '@/ui/feedback/toast';
import {
  MAX_SIM_LEVERAGE,
  MIN_SIM_LEVERAGE,
  computeIsolatedLiqPrice,
  computeOrderPreview,
  formatSimUsdt,
  toFixedPriceStr,
} from './sim-math';
import type {
  SimAccountMetrics,
  SimMarket,
  SimOrderDraft,
  SimOrderType,
  SimQuoteSource,
  SimSide,
  SimStateResponse,
  SimUpdateSettingsPayload,
} from './sim-types';
import type { PlaceSimOrderInput } from './useSimTrading';

export type SimSizingMode = 'margin' | 'risk';

export interface SimPrefillRequest {
  side: SimSide;
  orderType: 'LIMIT' | 'STOP';
  price: number;
  rev: number;
}

interface SimTradingPanelProps {
  market: SimMarket;
  quoteSource: SimQuoteSource;
  symbol: string;
  pricePrecision: number;
  replayActive: boolean;
  onStartReplayFromCurrentPosition: () => void;
  state: SimStateResponse | null;
  metrics: SimAccountMetrics | null;
  currentMarkPrice: number | null;
  loading: boolean;
  busy: boolean;
  mutating?: boolean;
  leverage: number;
  onLeverageChange: (next: number) => void;
  orderType: SimOrderType;
  onOrderTypeChange: (next: SimOrderType) => void;
  sizingMode: SimSizingMode;
  onSizingModeChange: (mode: SimSizingMode) => void;
  initialMargin?: number;
  onQuickMarginChange?: (margin: number) => void;
  prefillRequest?: SimPrefillRequest | null;
  onConsumePrefill?: () => void;
  onPlaceOrder: (input: PlaceSimOrderInput) => Promise<unknown>;
  onResetAccount: () => Promise<unknown>;
  onUpdateSettings: (payload: SimUpdateSettingsPayload) => Promise<unknown>;
  onCollapse: () => void;
  onDraftChange?: (draft: SimOrderDraft | null) => void;
}

const LEVERAGE_PRESETS = [5, 10, 20, 50, 100] as const;
const MARGIN_PCT_PRESETS = [10, 25, 50, 100] as const;
const RISK_PCT_PRESETS = [0.5, 1, 2, 3] as const;

function formatQty(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 100) return value.toFixed(2);
  if (value >= 1) return value.toFixed(4);
  return value.toFixed(6);
}

function quoteSourceBadgeMeta(
  market: SimMarket,
  quoteSource: SimQuoteSource
): { label: string; className: string } {
  if (market === 'perpetual') {
    return { label: 'Bybit 永续', className: 'sim-badge sim-badge-perp' };
  }
  if (quoteSource === 'exness') {
    return { label: 'Exness Bid', className: 'sim-badge sim-badge-exness' };
  }
  return { label: 'Gate CFD', className: 'sim-badge sim-badge-cfd' };
}

export function SimTradingPanel({
  market,
  quoteSource,
  symbol,
  pricePrecision,
  replayActive,
  onStartReplayFromCurrentPosition,
  state,
  metrics,
  currentMarkPrice,
  loading,
  busy,
  mutating,
  leverage,
  onLeverageChange,
  orderType,
  onOrderTypeChange,
  sizingMode,
  onSizingModeChange,
  initialMargin,
  onQuickMarginChange,
  prefillRequest,
  onConsumePrefill,
  onPlaceOrder,
  onResetAccount,
  onUpdateSettings,
  onCollapse,
  onDraftChange,
}: SimTradingPanelProps) {
  const [side, setSide] = useState<SimSide>('LONG');
  const [limitPriceInput, setLimitPriceInput] = useState('');
  const hasValidInitialMargin =
    initialMargin != null && Number.isFinite(initialMargin) && initialMargin > 0;
  const defaultedInitialMarginRef = useRef(!hasValidInitialMargin);
  const onQuickMarginChangeRef = useRef(onQuickMarginChange);
  onQuickMarginChangeRef.current = onQuickMarginChange;
  const [marginInput, setMarginInput] = useState(() =>
    hasValidInitialMargin ? String(initialMargin) : '500'
  );

  useEffect(() => {
    if (defaultedInitialMarginRef.current) {
      onQuickMarginChangeRef.current?.(500);
    }
  }, []);
  const [riskInput, setRiskInput] = useState('100');
  const [tpInput, setTpInput] = useState('');
  const [slInput, setSlInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [noteExpanded, setNoteExpanded] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const [makerPctInput, setMakerPctInput] = useState('0.02');
  const [takerPctInput, setTakerPctInput] = useState('0.055');
  const [defaultLevInput, setDefaultLevInput] = useState('10');

  const accountFeeMaker = state?.account.feeMaker;
  const accountFeeTaker = state?.account.feeTaker;
  const accountDefaultLeverage = state?.account.defaultLeverage;

  // Sync settings popover fields only when opening or when setting values themselves change
  useEffect(() => {
    if (
      !showSettings ||
      accountFeeMaker == null ||
      accountFeeTaker == null ||
      accountDefaultLeverage == null
    ) {
      return;
    }
    setMakerPctInput(String(Number((accountFeeMaker * 100).toFixed(4))));
    setTakerPctInput(String(Number((accountFeeTaker * 100).toFixed(4))));
    setDefaultLevInput(String(Math.round(accountDefaultLeverage)));
  }, [accountFeeMaker, accountFeeTaker, accountDefaultLeverage, showSettings]);

  const lastAppliedPrefillRevRef = useRef<number | null>(null);
  const pendingPrefillPriceRef = useRef<string | null>(null);
  const prefilledLimit = useRef(false);
  const lastSymbolKeyRef = useRef(`${market}:${quoteSource}:${symbol}`);

  useEffect(() => {
    const nextKey = `${market}:${quoteSource}:${symbol}`;
    if (lastSymbolKeyRef.current === nextKey) return;
    lastSymbolKeyRef.current = nextKey;
    prefilledLimit.current = false;
    pendingPrefillPriceRef.current = null;
    setTpInput('');
    setSlInput('');
    setLimitPriceInput('');
    setNoteInput('');
  }, [market, quoteSource, symbol]);

  useEffect(() => {
    if (!prefillRequest) return;
    if (lastAppliedPrefillRevRef.current === prefillRequest.rev) return;
    lastAppliedPrefillRevRef.current = prefillRequest.rev;

    const nextPrice = prefillRequest.price;
    const formatted = toFixedPriceStr(nextPrice, pricePrecision);
    pendingPrefillPriceRef.current = formatted;
    prefilledLimit.current = true;
    setSide(prefillRequest.side);
    if (orderType !== prefillRequest.orderType) {
      onOrderTypeChange(prefillRequest.orderType);
    }
    setLimitPriceInput(formatted);

    const nextLiq = computeIsolatedLiqPrice(
      prefillRequest.side,
      nextPrice,
      leverage
    );
    setSlInput((prev) => {
      if (prev.trim() === '') return prev;
      const val = Number(prev);
      if (!Number.isFinite(val) || val <= 0) return '';
      const valid =
        prefillRequest.side === 'LONG'
          ? val < nextPrice && val > nextLiq
          : val > nextPrice && val < nextLiq;
      return valid ? prev : '';
    });
    setTpInput((prev) => {
      if (prev.trim() === '') return prev;
      const val = Number(prev);
      if (!Number.isFinite(val) || val <= 0) return '';
      const valid =
        prefillRequest.side === 'LONG' ? val > nextPrice : val < nextPrice;
      return valid ? prev : '';
    });
    onConsumePrefill?.();
  }, [
    prefillRequest,
    orderType,
    onOrderTypeChange,
    onConsumePrefill,
    pricePrecision,
    leverage,
  ]);

  // Seed only once so clearing the field while editing does not restore the old price.
  useEffect(() => {
    if (orderType === 'MARKET') {
      if (!pendingPrefillPriceRef.current) {
        prefilledLimit.current = false;
      }
      return;
    }
    if (pendingPrefillPriceRef.current) {
      pendingPrefillPriceRef.current = null;
      prefilledLimit.current = true;
      return;
    }
    if (
      !prefilledLimit.current &&
      currentMarkPrice != null &&
      currentMarkPrice > 0
    ) {
      prefilledLimit.current = true;
      setLimitPriceInput(toFixedPriceStr(currentMarkPrice, pricePrecision));
    }
  }, [market, quoteSource, symbol, orderType, currentMarkPrice, pricePrecision]);

  const isPendingPriceOrder = orderType === 'LIMIT' || orderType === 'STOP';
  const parsedLimitPrice = Number(limitPriceInput);
  const effectiveEntryPrice = isPendingPriceOrder
    ? Number.isFinite(parsedLimitPrice) && parsedLimitPrice > 0
      ? parsedLimitPrice
      : 0
    : currentMarkPrice ?? 0;

  const parsedMargin = Number(marginInput);
  const parsedRisk = Number(riskInput);
  const parsedTp = tpInput.trim() === '' ? null : Number(tpInput);
  const parsedSl = slInput.trim() === '' ? null : Number(slInput);

  const feeRate =
    orderType === 'LIMIT'
      ? state?.account.feeMaker ?? 0.0002
      : state?.account.feeTaker ?? 0.00055;

  const closeFeeRate = state?.account.feeTaker ?? 0.00055;
  const availableBalance = metrics?.availableBalance ?? state?.account.balance ?? 0;
  const equity = metrics?.equity ?? state?.account.balance ?? 10000;

  const preview = useMemo(
    () =>
      computeOrderPreview({
        side,
        orderType,
        markPrice: currentMarkPrice,
        entryPrice: effectiveEntryPrice,
        leverage,
        margin: sizingMode === 'margin' ? parsedMargin : undefined,
        riskAmount: sizingMode === 'risk' ? parsedRisk : undefined,
        slPrice: parsedSl,
        tpPrice: parsedTp,
        feeRate,
        closeFeeRate,
        availableBalance,
      }),
    [
      side,
      orderType,
      currentMarkPrice,
      effectiveEntryPrice,
      leverage,
      sizingMode,
      parsedMargin,
      parsedRisk,
      parsedSl,
      parsedTp,
      feeRate,
      closeFeeRate,
      availableBalance,
    ]
  );

  const updateMarginInput = (nextValue: string) => {
    setMarginInput(nextValue);
    if (sizingMode === 'margin') {
      const parsed = Number(nextValue);
      onQuickMarginChange?.(Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
    }
  };

  // Expose live order draft to ChartWorkspace for pre-order interactive preview lines
  useEffect(() => {
    if (!onDraftChange) return;
    const stopDirectionInvalid =
      orderType === 'STOP' &&
      currentMarkPrice != null &&
      currentMarkPrice > 0 &&
      (side === 'LONG'
        ? effectiveEntryPrice <= currentMarkPrice
        : effectiveEntryPrice >= currentMarkPrice);
    if (
      !replayActive ||
      effectiveEntryPrice <= 0 ||
      preview.quantity <= 0 ||
      stopDirectionInvalid
    ) {
      onDraftChange(null);
      return;
    }
    const validDraftSl =
      parsedSl != null &&
      Number.isFinite(parsedSl) &&
      parsedSl > 0 &&
      (side === 'LONG'
        ? parsedSl < effectiveEntryPrice && parsedSl > preview.liqPrice
        : parsedSl > effectiveEntryPrice && parsedSl < preview.liqPrice)
        ? parsedSl
        : null;
    const validDraftTp =
      parsedTp != null &&
      Number.isFinite(parsedTp) &&
      parsedTp > 0 &&
      (side === 'LONG'
        ? parsedTp > effectiveEntryPrice
        : parsedTp < effectiveEntryPrice)
        ? parsedTp
        : null;
    onDraftChange({
      side,
      orderType,
      entryPrice: effectiveEntryPrice,
      quantity: preview.quantity,
      tpPrice: validDraftTp,
      slPrice: validDraftSl,
      liqPrice: preview.liqPrice,
    });
  }, [
    onDraftChange,
    replayActive,
    side,
    orderType,
    currentMarkPrice,
    effectiveEntryPrice,
    preview.quantity,
    preview.liqPrice,
    parsedTp,
    parsedSl,
  ]);

  useEffect(() => () => onDraftChange?.(null), [onDraftChange]);

  const handleSideChange = (nextSide: SimSide) => {
    if (nextSide === side) return;
    setSide(nextSide);
    if (effectiveEntryPrice > 0) {
      if (
        parsedSl != null &&
        Number.isFinite(parsedSl) &&
        (nextSide === 'LONG'
          ? parsedSl >= effectiveEntryPrice
          : parsedSl <= effectiveEntryPrice)
      ) {
        setSlInput('');
      }
      if (
        parsedTp != null &&
        Number.isFinite(parsedTp) &&
        (nextSide === 'LONG'
          ? parsedTp <= effectiveEntryPrice
          : parsedTp >= effectiveEntryPrice)
      ) {
        setTpInput('');
      }
    }
  };

  const applyMarginPercent = (pct: number) => {
    // Account for estimated taker/maker open fee so 100% stays within available balance
    const feeFactor = 1 + leverage * feeRate;
    const raw = (availableBalance * (pct / 100)) / feeFactor;
    const val = Math.max(0, Math.floor(raw * 100) / 100);
    updateMarginInput(val > 0 ? String(val) : '0');
  };

  const applyRiskPercent = (pct: number) => {
    const val = Math.max(0, Math.round(equity * (pct / 100) * 100) / 100);
    setRiskInput(val > 0 ? String(val) : '0');
  };

  const applySlPercent = (pct: number) => {
    if (effectiveEntryPrice <= 0) return;
    const target =
      side === 'LONG'
        ? effectiveEntryPrice * (1 - pct / 100)
        : effectiveEntryPrice * (1 + pct / 100);
    setSlInput(toFixedPriceStr(target, pricePrecision));
  };

  const applyTpPercent = (pct: number) => {
    if (effectiveEntryPrice <= 0) return;
    const target =
      side === 'LONG'
        ? effectiveEntryPrice * (1 + pct / 100)
        : effectiveEntryPrice * (1 - pct / 100);
    setTpInput(toFixedPriceStr(target, pricePrecision));
  };

  const applyTpRMultiple = (rMultiple: number) => {
    if (effectiveEntryPrice <= 0 || parsedSl == null || !Number.isFinite(parsedSl)) {
      toast.info('请先设置有效止损价后再按 R 倍数计算止盈');
      return;
    }
    const dist =
      side === 'LONG'
        ? effectiveEntryPrice - parsedSl
        : parsedSl - effectiveEntryPrice;
    if (dist <= 0) {
      toast.info('止损价方向无效，无法计算目标 R 倍数');
      return;
    }
    const riskPerUnit =
      dist + effectiveEntryPrice * feeRate + parsedSl * closeFeeRate;
    const sign = side === 'LONG' ? 1 : -1;
    const target =
      (effectiveEntryPrice * (1 + sign * feeRate) + sign * riskPerUnit * rMultiple) /
      (1 - sign * closeFeeRate);
    if (target <= 0) return;
    setTpInput(toFixedPriceStr(target, pricePrecision));
  };

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !replayActive ||
      !state ||
      currentMarkPrice == null ||
      !preview.valid ||
      busy ||
      loading
    ) {
      return;
    }
    const trimmedNote = noteInput.trim();
    try {
      await onPlaceOrder({
        side,
        orderType,
        leverage,
        margin: preview.margin,
        ...(orderType === 'MARKET'
          ? { price: effectiveEntryPrice }
          : { limitPrice: effectiveEntryPrice }),
        ...(orderType === 'STOP' ? { markPrice: currentMarkPrice } : {}),
        tpPrice: parsedTp,
        slPrice: parsedSl,
        riskAmount:
          sizingMode === 'risk' && Number.isFinite(parsedRisk) && parsedRisk > 0
            ? parsedRisk
            : preview.estimatedLoss,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      const orderTypeLabel =
        orderType === 'MARKET' ? '市价' : orderType === 'STOP' ? '突破' : '限价';
      toast.success(
        `${orderTypeLabel}${side === 'LONG' ? '做多' : '做空'} ${symbol} 已提交`
      );
      if (orderType === 'LIMIT' || orderType === 'STOP') {
        prefilledLimit.current = true;
        setLimitPriceInput('');
      }
      setTpInput('');
      setSlInput('');
      setNoteInput('');
      setNoteExpanded(false);
    } catch {
      // useSimTrading already displays toast.error
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const maker = Number(makerPctInput) / 100;
    const taker = Number(takerPctInput) / 100;
    const defLev = Number(defaultLevInput);
    if (
      !Number.isFinite(maker) ||
      maker < 0 ||
      maker > 0.05 ||
      !Number.isFinite(taker) ||
      taker < 0 ||
      taker > 0.05
    ) {
      toast.error('手续费率需在 0% 到 5% 之间');
      return;
    }
    if (
      !Number.isInteger(defLev) ||
      defLev < MIN_SIM_LEVERAGE ||
      defLev > MAX_SIM_LEVERAGE
    ) {
      toast.error(
        `默认杠杆需为 ${MIN_SIM_LEVERAGE}x 到 ${MAX_SIM_LEVERAGE}x 之间的整数`
      );
      return;
    }
    try {
      await onUpdateSettings({
        feeMaker: maker,
        feeTaker: taker,
        defaultLeverage: defLev,
      });
      onLeverageChange(defLev);
      setShowSettings(false);
      toast.success('模拟交易参数已保存');
    } catch {
      // handled by hook
    }
  };

  const handleResetClick = async () => {
    const confirmed = await confirmDialog({
      title: '重置模拟账户',
      message:
        '确认将模拟账户重置为 10,000 USDT？当前所有未平持仓、挂单、本次历史与资金曲线将被清空（已保存的历史记录会保留）。',
      confirmText: '确认重置',
      cancelText: '取消',
      isDanger: true,
    });
    if (!confirmed) return;
    try {
      await onResetAccount();
      toast.success('模拟账户已重置为 10,000 USDT');
    } catch {
      // handled by hook
    }
  };

  const stopKeyboardShortcutLeak = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
        target.isContentEditable)
    ) {
      e.stopPropagation();
    }
  };

  const totalPnl = metrics?.totalPnl ?? 0;
  const returnPct = metrics?.returnPct ?? 0;
  const sourceBadge = quoteSourceBadgeMeta(market, quoteSource);
  const clampedLeverage = Math.min(MAX_SIM_LEVERAGE, Math.max(MIN_SIM_LEVERAGE, leverage));
  const sliderPct =
    ((clampedLeverage - MIN_SIM_LEVERAGE) / (MAX_SIM_LEVERAGE - MIN_SIM_LEVERAGE)) * 100;

  return (
    <aside
      className="sim-panel"
      aria-label="模拟交易下单面板"
      onKeyDown={stopKeyboardShortcutLeak}
    >
      <header className="sim-panel-header">
        <div className="sim-panel-title">
          <SlidersHorizontal size={14} color="var(--accent-blue)" />
          <span>模拟交易</span>
          <span className={sourceBadge.className}>{sourceBadge.label}</span>
        </div>
        <div className="sim-panel-header-actions">
          <button
            type="button"
            className={`sim-icon-btn${showSettings ? ' is-active' : ''}`}
            onClick={() => setShowSettings((prev) => !prev)}
            title="手续费与默认杠杆设置"
            aria-label="模拟交易设置"
            aria-expanded={showSettings}
          >
            <Settings size={14} />
          </button>
          <button
            type="button"
            className="sim-icon-btn is-danger"
            onClick={() => void handleResetClick()}
            disabled={(mutating ?? busy) || loading || !state}
            title="重置模拟账户为 10,000 USDT"
            aria-label="重置模拟账户"
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="sim-icon-btn"
            onClick={onCollapse}
            title="收起下单面板"
            aria-label="收起下单面板"
          >
            <PanelRightClose size={14} />
          </button>
        </div>
      </header>

      {/* Account Summary Card — compact without duplicate save button */}
      <div className="sim-account-card">
        <div className="sim-account-top">
          <div className="sim-account-equity-block">
            <div className="sim-account-equity-label">账户净值</div>
            <div className="sim-account-equity-value sim-mono">
              {loading && !metrics ? (
                '加载中…'
              ) : (
                <>
                  <span>{formatSimUsdt(equity)}</span>
                  <small className="sim-account-equity-unit">USDT</small>
                </>
              )}
            </div>
          </div>
          <div
            className={`sim-account-pnl-pill sim-mono ${
              totalPnl > 0 ? 'is-pos' : totalPnl < 0 ? 'is-neg' : 'is-flat'
            }`}
          >
            {formatSimUsdt(totalPnl, true)} U ({returnPct > 0 ? '+' : ''}
            {returnPct.toFixed(2)}%)
          </div>
        </div>

        <div className="sim-account-grid">
          <div className="sim-account-stat">
            <span>可用保证金</span>
            <strong className="sim-mono">{formatSimUsdt(availableBalance)} U</strong>
          </div>
          <div className="sim-account-stat">
            <span>未实现盈亏</span>
            <strong
              className={`sim-mono ${
                (metrics?.unrealizedPnl ?? 0) > 0
                  ? 'sim-pos'
                  : (metrics?.unrealizedPnl ?? 0) < 0
                    ? 'sim-neg'
                    : ''
              }`}
            >
              {formatSimUsdt(metrics?.unrealizedPnl ?? 0, true)} U
            </strong>
          </div>
        </div>

        {!!metrics?.unpricedSymbols.length && (
          <div className="sim-preview-error" role="status">
            净值暂未计入 {metrics.unpricedSymbols.join('、')} 的浮动盈亏，请打开对应回放获取报价。
          </div>
        )}
      </div>

      {/* Inline Settings Popover */}
      {showSettings && (
        <form
          className="sim-settings-popover"
          onSubmit={(e) => void handleSaveSettings(e)}
        >
          <div className="sim-settings-popover-head">
            <span>交易参数设置</span>
          </div>
          <div className="sim-settings-grid">
            <label className="sim-settings-field">
              <span>Maker %</span>
              <input
                type="number"
                step="0.005"
                min="0"
                max="5"
                className="ui-input sim-mono"
                value={makerPctInput}
                onChange={(e) => setMakerPctInput(e.target.value)}
              />
            </label>
            <label className="sim-settings-field">
              <span>Taker %</span>
              <input
                type="number"
                step="0.005"
                min="0"
                max="5"
                className="ui-input sim-mono"
                value={takerPctInput}
                onChange={(e) => setTakerPctInput(e.target.value)}
              />
            </label>
            <label className="sim-settings-field">
              <span>默认杠杆</span>
              <input
                type="number"
                step="1"
                min={MIN_SIM_LEVERAGE}
                max={MAX_SIM_LEVERAGE}
                className="ui-input sim-mono"
                value={defaultLevInput}
                onChange={(e) => setDefaultLevInput(e.target.value)}
              />
            </label>
          </div>
          <div className="sim-settings-actions">
            <button
              type="button"
              className="sim-mini-btn"
              onClick={() => setShowSettings(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="sim-mini-btn is-primary"
              disabled={busy}
            >
              保存
            </button>
          </div>
        </form>
      )}

      {/* Body: Replay Prompt or Order Form (with sticky footer) */}
      <div className="sim-panel-body">
        {!replayActive ? (
          <div className="sim-panel-scroll">
            <div className="sim-replay-prompt">
              <div className="sim-replay-prompt-title">
                <ShieldAlert size={16} color="var(--accent-blue)" />
                <span>请在自由回放中下单</span>
              </div>
              <p>
                为杜绝未来函数偏差，10,000 USDT 模拟交易仅在回放模式下允许下单与撮合。开始回放后，可用{' '}
                <code>→</code> 逐根推进 K 线检验入场、止盈与止损。
              </p>
              <button
                type="button"
                className="ui-btn ui-btn-primary sim-replay-prompt-btn"
                onClick={onStartReplayFromCurrentPosition}
              >
                <Play size={13} />
                <span>从当前位置开始回放</span>
              </button>
            </div>
          </div>
        ) : (
          <form
            className="sim-order-form"
            onSubmit={(e) => void handleSubmitOrder(e)}
          >
            <div className="sim-panel-scroll">
              {/* Current Symbol & Mark */}
              <div className="sim-symbol-strip">
                <div className="sim-symbol-strip-left">
                  <strong className="sim-mono">{symbol}</strong>
                  <span className="sim-isolated-tag">逐仓</span>
                </div>
                <span className="sim-symbol-strip-mark sim-mono">
                  {currentMarkPrice != null
                    ? formatPrice(currentMarkPrice, pricePrecision)
                    : '—'}
                </span>
              </div>

              {/* LONG / SHORT */}
              <div className="sim-segmented sim-segmented-side" role="group" aria-label="交易方向">
                <button
                  type="button"
                  className={`sim-seg-btn is-long${side === 'LONG' ? ' is-active' : ''}`}
                  onClick={() => handleSideChange('LONG')}
                >
                  做多 LONG
                </button>
                <button
                  type="button"
                  className={`sim-seg-btn is-short${side === 'SHORT' ? ' is-active' : ''}`}
                  onClick={() => handleSideChange('SHORT')}
                >
                  做空 SHORT
                </button>
              </div>

              {/* MARKET / LIMIT / STOP */}
              <div className="sim-segmented sim-segmented-3" role="group" aria-label="委托类型">
                <button
                  type="button"
                  className={`sim-seg-btn${orderType === 'MARKET' ? ' is-active' : ''}`}
                  onClick={() => onOrderTypeChange('MARKET')}
                >
                  市价
                </button>
                <button
                  type="button"
                  className={`sim-seg-btn${orderType === 'LIMIT' ? ' is-active' : ''}`}
                  onClick={() => onOrderTypeChange('LIMIT')}
                >
                  限价
                </button>
                <button
                  type="button"
                  className={`sim-seg-btn is-stop${orderType === 'STOP' ? ' is-active' : ''}`}
                  onClick={() => onOrderTypeChange('STOP')}
                >
                  突破
                </button>
              </div>

              {/* Limit / Stop Trigger Price */}
              {isPendingPriceOrder && (
                <div className="sim-field">
                  <div className="sim-field-head">
                    <span>{orderType === 'STOP' ? '触发价格' : '委托价格'}</span>
                    {currentMarkPrice != null && (
                      <button
                        type="button"
                        className="sim-text-action"
                        onClick={() =>
                          setLimitPriceInput(
                            toFixedPriceStr(currentMarkPrice, pricePrecision)
                          )
                        }
                      >
                        填入现价
                      </button>
                    )}
                  </div>
                  <div className="sim-input-wrap sim-input-wrap-plain">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      className="ui-input sim-mono"
                      value={limitPriceInput}
                      onChange={(e) => setLimitPriceInput(e.target.value)}
                      placeholder={
                        orderType === 'STOP'
                          ? side === 'LONG'
                            ? '高于现价触发追多'
                            : '低于现价触发追空'
                          : '输入限价'
                      }
                      aria-label={orderType === 'STOP' ? '突破触发价格' : '委托限价'}
                    />
                  </div>
                </div>
              )}

              {/* Leverage */}
              <div className="sim-field">
                <div className="sim-field-head">
                  <span>杠杆倍数</span>
                  <span className="sim-leverage-value sim-mono">{clampedLeverage}x</span>
                </div>
                <div className="sim-leverage-row">
                  <input
                    type="range"
                    min={MIN_SIM_LEVERAGE}
                    max={MAX_SIM_LEVERAGE}
                    step={1}
                    className={`sim-leverage-slider ${side === 'LONG' ? 'is-long' : 'is-short'}`}
                    style={{ '--slider-pct': `${sliderPct}%` } as CSSProperties}
                    value={clampedLeverage}
                    aria-label="杠杆倍数"
                    onChange={(e) => onLeverageChange(Number(e.target.value))}
                  />
                </div>
                <div className="sim-chip-row">
                  {LEVERAGE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`sim-chip sim-mono${clampedLeverage === preset ? ' is-active' : ''}`}
                      onClick={() => onLeverageChange(preset)}
                    >
                      {preset}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Sizing Mode Toggle */}
              <div className="sim-field">
                <div className="sim-segmented" role="group" aria-label="仓位计算方式">
                  <button
                    type="button"
                    className={`sim-seg-btn${sizingMode === 'margin' ? ' is-active' : ''}`}
                    onClick={() => onSizingModeChange('margin')}
                  >
                    按保证金
                  </button>
                  <button
                    type="button"
                    className={`sim-seg-btn${sizingMode === 'risk' ? ' is-active' : ''}`}
                    onClick={() => onSizingModeChange('risk')}
                  >
                    以损定仓
                  </button>
                </div>

                {sizingMode === 'margin' ? (
                  <>
                    <div className="sim-input-wrap">
                      <input
                        type="number"
                        step="any"
                        min="0"
                        className="ui-input sim-mono"
                        value={marginInput}
                        onChange={(e) => updateMarginInput(e.target.value)}
                        placeholder="投入保证金"
                        aria-label="保证金金额"
                      />
                      <span className="sim-input-unit">U</span>
                    </div>
                    <div className="sim-chip-row">
                      {MARGIN_PCT_PRESETS.map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          className="sim-chip sim-mono"
                          onClick={() => applyMarginPercent(pct)}
                        >
                          {pct}%
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="sim-field-head">
                      <span>止损预算（含手续费）</span>
                      <span className="sim-muted">跳空可能超出</span>
                    </div>
                    <div className="sim-input-wrap">
                      <input
                        type="number"
                        step="any"
                        min="0"
                        className="ui-input sim-mono"
                        value={riskInput}
                        onChange={(e) => setRiskInput(e.target.value)}
                        placeholder="愿意承担亏损金额"
                        aria-label="单笔风险金额"
                      />
                      <span className="sim-input-unit">U</span>
                    </div>
                    <div className="sim-chip-row">
                      {RISK_PCT_PRESETS.map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          className="sim-chip sim-mono"
                          onClick={() => applyRiskPercent(pct)}
                        >
                          {pct}%
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              {/* Compact Professional SL / TP Block */}
              <div className="sim-tpsl-box">
                <div className="sim-field">
                  <div className="sim-field-head">
                    <span className="sim-tpsl-label">
                      <span className="sim-dot sim-dot-sl" />
                      止损 (SL){sizingMode === 'risk' ? ' · 必填' : ''}
                    </span>
                    <div className="sim-field-head-right">
                      {preview.estimatedLoss != null && preview.estimatedLoss > 0 && (
                        <span className="sim-tpsl-est sim-neg sim-mono">
                          -{formatSimUsdt(preview.estimatedLoss)} U
                        </span>
                      )}
                      {slInput && (
                        <button
                          type="button"
                          className="sim-text-action"
                          onClick={() => setSlInput('')}
                        >
                          清空
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="sim-input-wrap">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      className="ui-input sim-mono"
                      value={slInput}
                      onChange={(e) => setSlInput(e.target.value)}
                      placeholder={side === 'LONG' ? '低于入场价' : '高于入场价'}
                      aria-label="止损价格"
                    />
                    <span className="sim-input-unit sim-neg">SL</span>
                  </div>
                  <div className="sim-chip-row">
                    {[1, 2, 3].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        className="sim-chip sim-mono"
                        onClick={() => applySlPercent(pct)}
                        disabled={effectiveEntryPrice <= 0}
                      >
                        {side === 'LONG' ? `-${pct}%` : `+${pct}%`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="sim-tpsl-divider" />

                <div className="sim-field">
                  <div className="sim-field-head">
                    <span className="sim-tpsl-label">
                      <span className="sim-dot sim-dot-tp" />
                      止盈 (TP)
                    </span>
                    <div className="sim-field-head-right">
                      {preview.estimatedProfit != null && preview.estimatedProfit > 0 && (
                        <span className="sim-tpsl-est sim-pos sim-mono">
                          +{formatSimUsdt(preview.estimatedProfit)} U
                          {preview.rrRatio != null ? ` · ${preview.rrRatio.toFixed(2)}R` : ''}
                        </span>
                      )}
                      {tpInput && (
                        <button
                          type="button"
                          className="sim-text-action"
                          onClick={() => setTpInput('')}
                        >
                          清空
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="sim-input-wrap">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      className="ui-input sim-mono"
                      value={tpInput}
                      onChange={(e) => setTpInput(e.target.value)}
                      placeholder={side === 'LONG' ? '高于入场价' : '低于入场价'}
                      aria-label="止盈价格"
                    />
                    <span className="sim-input-unit sim-pos">TP</span>
                  </div>
                  <div className="sim-chip-row">
                    <button
                      type="button"
                      className="sim-chip sim-mono"
                      onClick={() => applyTpPercent(1)}
                      disabled={effectiveEntryPrice <= 0}
                    >
                      {side === 'LONG' ? '+1%' : '-1%'}
                    </button>
                    <button
                      type="button"
                      className="sim-chip sim-mono"
                      onClick={() => applyTpPercent(2)}
                      disabled={effectiveEntryPrice <= 0}
                    >
                      {side === 'LONG' ? '+2%' : '-2%'}
                    </button>
                    <button
                      type="button"
                      className="sim-chip sim-mono"
                      onClick={() => applyTpRMultiple(2)}
                      disabled={effectiveEntryPrice <= 0 || !slInput}
                    >
                      2R
                    </button>
                    <button
                      type="button"
                      className="sim-chip sim-mono"
                      onClick={() => applyTpRMultiple(3)}
                      disabled={effectiveEntryPrice <= 0 || !slInput}
                    >
                      3R
                    </button>
                  </div>
                </div>
              </div>

              {/* Collapsible Entry Note */}
              <div className="sim-note-collapsible">
                <button
                  type="button"
                  className={`sim-note-toggle${noteExpanded || noteInput ? ' is-open' : ''}`}
                  onClick={() => setNoteExpanded((prev) => !prev)}
                  aria-expanded={noteExpanded}
                >
                  {noteExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <StickyNote size={11} />
                  <span>入场备注（可选）</span>
                  {!noteExpanded && noteInput.trim() && (
                    <span className="sim-note-toggle-preview">{noteInput.trim()}</span>
                  )}
                </button>
                {noteExpanded && (
                  <textarea
                    className="sim-note-textarea"
                    rows={2}
                    maxLength={300}
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    placeholder="记录入场信号、结构位置或风控计划…"
                    aria-label="入场备注"
                  />
                )}
              </div>

              {/* Live Order Preview */}
              <div className="sim-preview-card">
                <div className="sim-preview-row">
                  <span>保证金 / 名义价值</span>
                  <strong className="sim-mono">
                    {formatSimUsdt(preview.margin)} / {formatSimUsdt(preview.notional)} U
                  </strong>
                </div>
                <div className="sim-preview-row">
                  <span>下单数量</span>
                  <strong className="sim-mono">{formatQty(preview.quantity)}</strong>
                </div>
                <div className="sim-preview-row">
                  <span>
                    预估开仓手续费 ({orderType === 'LIMIT' ? 'Maker' : 'Taker'})
                  </span>
                  <strong className="sim-mono">{formatSimUsdt(preview.openFee)} U</strong>
                </div>
                <div className="sim-preview-row">
                  <span>预估强平价</span>
                  <strong className="sim-mono sim-warn">
                    {preview.liqPrice > 0
                      ? formatPrice(preview.liqPrice, pricePrecision)
                      : '—'}
                  </strong>
                </div>
                {(preview.rrRatio != null ||
                  preview.estimatedProfit != null ||
                  preview.estimatedLoss != null) && (
                  <>
                    <div className="sim-preview-row">
                      <span>盈亏比 (R:R)</span>
                      <strong className="sim-mono">
                        {preview.rrRatio != null
                          ? `1 : ${preview.rrRatio.toFixed(2)}`
                          : '—'}
                      </strong>
                    </div>
                    <div className="sim-preview-row">
                      <span>预估盈 / 亏（扣费）</span>
                      <strong className="sim-mono">
                        <span className="sim-pos">
                          {preview.estimatedProfit != null && preview.estimatedProfit > 0
                            ? `+${formatSimUsdt(preview.estimatedProfit)}`
                            : '—'}
                        </span>
                        {' / '}
                        <span className="sim-neg">
                          {preview.estimatedLoss != null
                            ? `-${formatSimUsdt(preview.estimatedLoss)}`
                            : '—'}
                        </span>
                        {' U'}
                      </strong>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Sticky Submit Footer */}
            <div className="sim-panel-footer">
              {preview.error && (
                <div className="sim-preview-error" role="status">
                  {preview.error}
                </div>
              )}
              <button
                type="submit"
                className={`sim-submit-btn ${side === 'LONG' ? 'is-long' : 'is-short'}`}
                disabled={
                  !state ||
                  currentMarkPrice == null ||
                  !preview.valid ||
                  busy ||
                  loading
                }
              >
                {busy
                  ? '提交中…'
                  : side === 'LONG'
                    ? orderType === 'MARKET'
                      ? '模拟做多 (市价)'
                      : orderType === 'STOP'
                        ? '模拟挂突破多单'
                        : '模拟挂多单 (限价)'
                    : orderType === 'MARKET'
                      ? '模拟做空 (市价)'
                      : orderType === 'STOP'
                        ? '模拟挂突破空单'
                        : '模拟挂空单 (限价)'}
              </button>
            </div>
          </form>
        )}
      </div>
    </aside>
  );
}
