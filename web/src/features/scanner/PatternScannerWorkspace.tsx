import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bell,
  Clock,
  PanelLeftClose,
  PanelLeftOpen,
  Radar,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  fetchScannerState,
  triggerScannerRun,
  updateScannerConfig,
  type ScannerDirection,
  type ScannerPatternType,
  type ScannerSignal,
  type ScannerStage,
  type ScannerState,
  type ScannerTimeframe,
} from '@/api/scanner-api';
import { ApiError } from '@/api/http';
import {
  fetchChartCandles,
  fetchEarlierCandles,
  fetchLaterCandles,
} from '@/api/market-api';
import { ChartCanvas } from '@/chart/ChartCanvas';
import { mergeCandleWindow } from '@/chart/candle-retention';
import {
  createCandleEdgeLoadGuard,
  recordEarlierCandleLoad,
  recordLaterCandleLoad,
  resetCandleEdgeLoadGuard,
  shouldAttemptEarlierCandleLoad,
  shouldAttemptLaterCandleLoad,
} from '@/chart/candle-edge-load-guard';
import { formatPrice, candlePricePrecision } from '@/chart/chart-price';
import { formatChartTime } from '@/chart/chart-time';
import type { SystemMarker } from '@/chart/system-marker';
import type { Candlestick } from '@/domain/candle';
import {
  REVIEW_TIMEFRAMES,
  TIMEFRAME_DISPLAY_MAP,
  type ReviewTimeframe,
} from '@/domain/timeframe';
import type { DrawingToolState } from '@/features/drawings/drawing-types';
import { toast } from '@/ui/feedback/toast';
import '@/styles/scanner.css';

const SCANNER_FILTER_TIMEFRAMES: { value: ScannerTimeframe; label: string }[] = [
  { value: '60', label: '1h' },
  { value: '240', label: '4h' },
  { value: 'D', label: '1d' },
];

const PATTERN_OPTIONS: { value: 'all' | ScannerPatternType; label: string }[] = [
  { value: 'all', label: '全部模式' },
  { value: 'trend_continuation', label: '强趋势延续' },
  { value: 'key_level_reversal', label: '关键位反转' },
  { value: 'post_reaction_pullback', label: '反应后回调' },
];

function formatQuoteVolume(volume?: number): string {
  if (!volume || !Number.isFinite(volume)) return '-';
  if (volume >= 1e9) return `$${(volume / 1e9).toFixed(2)}B`;
  if (volume >= 1e6) return `$${(volume / 1e6).toFixed(1)}M`;
  if (volume >= 1e3) return `$${(volume / 1e3).toFixed(0)}K`;
  return `$${volume.toFixed(0)}`;
}

function formatCountdown(targetMs: number | undefined, nowMs: number): string {
  if (!targetMs || !Number.isFinite(targetMs)) return '--';
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatRecencyLabel(sig: ScannerSignal): string {
  const barsAgo = sig.details.barsAgo;
  if (sig.stage === 'pre_alert' || barsAgo === -1) return '盘中';
  if (barsAgo === 0) return '刚收盘';
  if (typeof barsAgo === 'number' && barsAgo > 0) return `${barsAgo}根前`;
  return '';
}

function scoreTierClass(score: number): string {
  if (score >= 84) return 'tier-top';
  if (score >= 75) return 'tier-mid';
  return 'tier-base';
}

function snapTimestampToCandles(candles: Candlestick[], targetMs: number): number {
  if (candles.length === 0) return targetMs;
  let best = candles[0].timestampMs;
  let bestDiff = Math.abs(best - targetMs);
  for (const bar of candles) {
    const diff = Math.abs(bar.timestampMs - targetMs);
    if (diff < bestDiff) {
      best = bar.timestampMs;
      bestDiff = diff;
    }
  }
  return best;
}

export const PatternScannerWorkspace = memo(function PatternScannerWorkspace({
  themeMode = 'dark',
  onOpenInReview,
}: {
  themeMode?: 'dark' | 'light';
  onOpenInReview: (signal: ScannerSignal) => void;
}) {
  const [scannerState, setScannerState] = useState<ScannerState | null>(null);
  const [loadingState, setLoadingState] = useState(true);
  const [stateError, setStateError] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [stageFilter, setStageFilter] = useState<'all' | ScannerStage>('all');
  const [timeframeFilter, setTimeframeFilter] = useState<'all' | ScannerTimeframe>('all');
  const [patternFilter, setPatternFilter] = useState<'all' | ScannerPatternType>('all');
  const [directionFilter, setDirectionFilter] = useState<'all' | ScannerDirection>('all');
  const [search, setSearch] = useState('');

  const [selectedSignalId, setSelectedSignalId] = useState<string>('');
  const [chartTimeframe, setChartTimeframe] = useState<ReviewTimeframe>('240');
  const [focusRevision, setFocusRevision] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [candles, setCandles] = useState<Candlestick[]>([]);
  const [loadedChartKey, setLoadedChartKey] = useState<string>('');
  const [chartLoading, setChartLoading] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);
  const [chartWarning, setChartWarning] = useState<string | null>(null);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  const [isLoadingLater, setIsLoadingLater] = useState(false);

  const wasRunningRef = useRef(false);
  const edgeGuardRef = useRef(createCandleEdgeLoadGuard());
  const earlierReqRef = useRef<AbortController | null>(null);
  const laterReqRef = useRef<AbortController | null>(null);

  const loadState = useCallback(async (silent = false) => {
    if (!silent) setLoadingState(true);
    try {
      const next = await fetchScannerState();
      setScannerState(next);
      setStateError(null);
      if (wasRunningRef.current && !next.progress.running) {
        if (next.progress.lastError) {
          toast.warning(next.progress.lastError);
        } else {
          toast.success(`形态雷达扫描完成，共命中 ${next.signals.length} 个结构`);
        }
      }
      wasRunningRef.current = next.progress.running;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '读取形态雷达状态失败';
      setStateError(msg);
    } finally {
      if (!silent) setLoadingState(false);
    }
  }, []);

  useEffect(() => {
    void loadState(false);
  }, [loadState]);

  useEffect(() => {
    const running = Boolean(scannerState?.progress.running);
    const intervalMs = running ? 1500 : 30000;
    const timer = window.setInterval(() => {
      void loadState(true);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [scannerState?.progress.running, loadState]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if (e.key === '[') {
        const target = e.target as HTMLElement | null;
        if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName.toUpperCase())) return;
        e.preventDefault();
        setSidebarCollapsed((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const signals = useMemo(() => scannerState?.signals ?? [], [scannerState]);

  const stageCounts = useMemo(() => {
    let confirmed = 0;
    let preAlert = 0;
    for (const sig of signals) {
      if (sig.stage === 'confirmed') confirmed += 1;
      else preAlert += 1;
    }
    return { all: signals.length, confirmed, pre_alert: preAlert };
  }, [signals]);

  const filteredSignals = useMemo(() => {
    const query = search.trim().toUpperCase();
    return signals.filter((sig) => {
      if (stageFilter !== 'all' && sig.stage !== stageFilter) return false;
      if (timeframeFilter !== 'all' && sig.timeframe !== timeframeFilter) return false;
      if (patternFilter !== 'all' && sig.patternType !== patternFilter) return false;
      if (directionFilter !== 'all' && sig.direction !== directionFilter) return false;
      if (query && !sig.symbol.includes(query)) return false;
      return true;
    });
  }, [signals, stageFilter, timeframeFilter, patternFilter, directionFilter, search]);

  const selectedSignal = useMemo(() => {
    if (filteredSignals.length === 0) return null;
    return filteredSignals.find((item) => item.id === selectedSignalId) ?? filteredSignals[0];
  }, [filteredSignals, selectedSignalId]);

  const handleSelectSignal = useCallback((sig: ScannerSignal) => {
    setSelectedSignalId(sig.id);
    setChartTimeframe(sig.timeframe);
    setFocusRevision((rev) => rev + 1);
  }, []);

  useEffect(() => {
    if (selectedSignal) {
      setChartTimeframe(selectedSignal.timeframe);
    }
  }, [selectedSignal?.id]);

  const activeChartKey = selectedSignal ? `${selectedSignal.symbol}:${chartTimeframe}` : '';
  const displayedCandles = loadedChartKey === activeChartKey ? candles : [];

  // Fetch candles when selected symbol or chart timeframe changes
  useEffect(() => {
    earlierReqRef.current?.abort();
    laterReqRef.current?.abort();
    earlierReqRef.current = null;
    laterReqRef.current = null;
    resetCandleEdgeLoadGuard(edgeGuardRef.current);
    setIsLoadingEarlier(false);
    setIsLoadingLater(false);

    if (!selectedSignal) {
      setCandles([]);
      setLoadedChartKey('');
      setChartError(null);
      setChartWarning(null);
      return;
    }

    const requestKey = `${selectedSignal.symbol}:${chartTimeframe}`;
    const controller = new AbortController();
    setCandles([]);
    setLoadedChartKey('');
    setChartLoading(true);
    setChartError(null);
    setChartWarning(null);

    fetchChartCandles(selectedSignal.symbol, chartTimeframe, Date.now(), controller.signal)
      .then((batch) => {
        if (controller.signal.aborted) return;
        setCandles(batch.candles);
        setLoadedChartKey(requestKey);
        setChartWarning(batch.warning);
        if (batch.candles.length === 0) {
          setChartError(`暂无 ${selectedSignal.symbol} 的 Bybit K 线数据`);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadedChartKey(requestKey);
        setChartError(err instanceof Error ? err.message : 'K 线加载失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setChartLoading(false);
      });

    return () => controller.abort();
  }, [selectedSignal?.symbol, chartTimeframe]);

  const loadEarlier = useCallback(() => {
    if (!selectedSignal || displayedCandles.length === 0 || isLoadingEarlier) return;
    const oldestMs = displayedCandles[0].timestampMs;
    if (!shouldAttemptEarlierCandleLoad(edgeGuardRef.current, oldestMs)) return;

    earlierReqRef.current?.abort();
    const controller = new AbortController();
    earlierReqRef.current = controller;
    setIsLoadingEarlier(true);

    fetchEarlierCandles(selectedSignal.symbol, chartTimeframe, oldestMs, 500, controller.signal)
      .then((batch) => {
        if (controller.signal.aborted) return;
        if (batch.candles.length > 0) {
          setCandles((prev) => mergeCandleWindow(prev, batch.candles, 'before'));
        }
        recordEarlierCandleLoad(edgeGuardRef.current, oldestMs, batch.candles, Boolean(batch.warning));
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          recordEarlierCandleLoad(edgeGuardRef.current, oldestMs, [], true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoadingEarlier(false);
      });
  }, [selectedSignal, displayedCandles, isLoadingEarlier, chartTimeframe]);

  const loadLater = useCallback(() => {
    if (!selectedSignal || displayedCandles.length === 0 || isLoadingLater) return;
    const latestMs = displayedCandles[displayedCandles.length - 1].timestampMs;
    if (!shouldAttemptLaterCandleLoad(edgeGuardRef.current, latestMs)) return;

    laterReqRef.current?.abort();
    const controller = new AbortController();
    laterReqRef.current = controller;
    setIsLoadingLater(true);

    fetchLaterCandles(selectedSignal.symbol, chartTimeframe, latestMs, 500, undefined, controller.signal)
      .then((batch) => {
        if (controller.signal.aborted) return;
        if (batch.candles.length > 0) {
          setCandles((prev) => mergeCandleWindow(prev, batch.candles, 'after'));
        }
        recordLaterCandleLoad(
          edgeGuardRef.current,
          latestMs,
          chartTimeframe,
          batch.candles,
          Boolean(batch.warning)
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          recordLaterCandleLoad(
            edgeGuardRef.current,
            latestMs,
            chartTimeframe,
            [],
            true
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoadingLater(false);
      });
  }, [selectedSignal, displayedCandles, isLoadingLater, chartTimeframe]);

  const handleManualScan = async () => {
    try {
      const next = await triggerScannerRun({ forceRefreshUniverse: false });
      wasRunningRef.current = next.progress.running;
      setScannerState(next);
      toast.info('已启动 Bybit Top 100 形态扫描...');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.warning('形态雷达正在扫描中，请稍后再试');
        void loadState(true);
        return;
      }
      toast.error(err instanceof Error ? err.message : '启动扫描失败');
    }
  };

  const handleToggleAuto = async () => {
    if (!scannerState) return;
    try {
      const next = await updateScannerConfig(!scannerState.autoEnabled);
      setScannerState(next);
      toast.success(next.autoEnabled ? '已开启按收盘自动扫描' : '已暂停按收盘自动扫描');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新自动扫描开关失败');
    }
  };

  const displayedPrecision = useMemo(() => candlePricePrecision(displayedCandles), [displayedCandles]);

  const referenceDrawings = useMemo<DrawingToolState[]>(() => {
    if (!selectedSignal) return [];
    const levels = selectedSignal.details.referenceLevels;
    const resolved =
      levels && levels.length > 0
        ? levels
        : [
            {
              label: '关键位',
              price: selectedSignal.keyLevel,
              color: selectedSignal.direction === 'long' ? '#22c55e' : '#ef4444',
            },
          ];
    return resolved.map((lvl, index) => ({
      id: `scanner-ref-${selectedSignal.id}-${index}`,
      videoId: '__scanner__',
      symbol: selectedSignal.symbol,
      interval: chartTimeframe,
      toolType: 'HorizontalLine',
      points: [{ timestampMs: selectedSignal.anchorTimeMs, price: lvl.price }],
      text: `${lvl.label} ${formatPrice(lvl.price, displayedPrecision)}`,
      color: lvl.color || '#38bdf8',
      lineWidth: index === 0 ? 2 : 1,
      extra: { lineStyle: index === 0 ? 'solid' : 'dashed' },
    }));
  }, [selectedSignal, chartTimeframe, displayedPrecision]);

  const systemMarkers = useMemo<SystemMarker[]>(() => {
    if (!selectedSignal || displayedCandles.length === 0) return [];
    const firstTs = displayedCandles[0].timestampMs;
    const lastTs = displayedCandles[displayedCandles.length - 1].timestampMs;
    const markers: SystemMarker[] = [];

    if (selectedSignal.anchorTimeMs >= firstTs && selectedSignal.anchorTimeMs <= lastTs) {
      const anchorTs = snapTimestampToCandles(displayedCandles, selectedSignal.anchorTimeMs);
      markers.push({
        time: anchorTs,
        position: selectedSignal.direction === 'short' ? 'aboveBar' : 'belowBar',
        color: '#38bdf8',
        shape: 'circle',
        text: '关键锚点',
      });
    }

    const sigTs = snapTimestampToCandles(
      displayedCandles,
      Math.min(selectedSignal.signalTimeMs, lastTs)
    );
    markers.push({
      time: sigTs,
      position: selectedSignal.direction === 'long' ? 'belowBar' : 'aboveBar',
      color:
        selectedSignal.stage === 'pre_alert'
          ? '#f59e0b'
          : selectedSignal.direction === 'long'
            ? '#22c55e'
            : '#ef4444',
      shape: selectedSignal.direction === 'long' ? 'arrowUp' : 'arrowDown',
      text:
        selectedSignal.stage === 'pre_alert'
          ? '盘中预警'
          : selectedSignal.direction === 'long'
            ? '多头信号K'
            : '空头信号K',
    });

    return markers;
  }, [selectedSignal, displayedCandles]);

  const isNativeTimeframe = Boolean(selectedSignal && chartTimeframe === selectedSignal.timeframe);

  const focusRangeMs = useMemo(() => {
    if (!selectedSignal || !isNativeTimeframe || displayedCandles.length === 0) return null;
    const firstTs = displayedCandles[0].timestampMs;
    const lastTs = displayedCandles[displayedCandles.length - 1].timestampMs;
    const from = Math.max(firstTs, Math.min(selectedSignal.anchorTimeMs, selectedSignal.signalTimeMs));
    const to = Math.min(lastTs, Math.max(selectedSignal.anchorTimeMs, selectedSignal.signalTimeMs));
    return { from: Math.min(from, to), to: Math.max(from, to) };
  }, [selectedSignal, isNativeTimeframe, displayedCandles]);

  const focusTimeMs = useMemo(() => {
    if (!selectedSignal || isNativeTimeframe || displayedCandles.length === 0) return null;
    const firstTs = displayedCandles[0].timestampMs;
    const lastTs = displayedCandles[displayedCandles.length - 1].timestampMs;
    return Math.max(firstTs, Math.min(selectedSignal.signalTimeMs, lastTs));
  }, [selectedSignal, isNativeTimeframe, displayedCandles]);

  const progress = scannerState?.progress;
  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0;

  return (
    <div className={`scanner-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
      <aside className="scanner-sidebar">
        <div className="scanner-sidebar-header">
          <div className="scanner-title-row">
            <div className="scanner-title-group">
              <Radar size={16} color="var(--accent-blue)" />
              <h2>形态雷达</h2>
              <span className="scanner-universe-pill">
                Bybit Top {scannerState?.universeCount ?? 100}
              </span>
            </div>
            <div className="scanner-header-actions">
              <button
                type="button"
                className="scanner-scan-btn"
                onClick={handleManualScan}
                disabled={Boolean(progress?.running) || Boolean(scannerState?.offlineMode)}
                title={scannerState?.offlineMode ? '请先在设置中关闭离线模式' : '立即扫描 1h / 4h / 1d'}
              >
                <RefreshCw size={13} className={progress?.running ? 'spin' : ''} />
                <span>{progress?.running ? '扫描中' : '立即扫描'}</span>
              </button>
              <button
                type="button"
                className="bitlang-sidebar-toggle-btn"
                onClick={() => setSidebarCollapsed(true)}
                title="收起左侧面板 ([)"
                aria-label="收起左侧面板"
              >
                <PanelLeftClose size={14} />
              </button>
            </div>
          </div>

          <div className="scanner-auto-row">
            <button
              type="button"
              className={`scanner-auto-toggle${scannerState?.autoEnabled ? ' active' : ''}`}
              onClick={handleToggleAuto}
              disabled={!scannerState}
            >
              <Bell size={12} />
              <span>收盘自动扫描：{scannerState?.autoEnabled ? '已开启' : '已暂停'}</span>
            </button>
            <span title="距离下一个 1h 收盘自动扫描">
              <Clock size={11} style={{ verticalAlign: '-1px', marginRight: 3 }} />
              1h {formatCountdown(scannerState?.nextCloseTimesMs?.['60'], nowMs)}
            </span>
          </div>

          {progress?.running && (
            <div className="scanner-progress-box">
              <div className="scanner-progress-meta">
                <span>{progress.currentSymbol || '扫描中...'}</span>
                <span>
                  {progress.completed}/{progress.total} ({progressPct}%)
                </span>
              </div>
              <div className="scanner-progress-track">
                <div className="scanner-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          )}

          {(stateError || scannerState?.offlineMode || progress?.lastError) && (
            <div
              className={`scanner-status-note${stateError || scannerState?.offlineMode ? ' error' : ''}`}
            >
              {stateError ||
                (scannerState?.offlineMode
                  ? '当前处于离线模式，请关闭后再进行在线扫描'
                  : progress?.lastError)}
            </div>
          )}
        </div>

        <div className="scanner-filters">
          <div className="scanner-stage-tabs" role="tablist" aria-label="信号阶段">
            {(
              [
                { key: 'all', label: `全部 (${stageCounts.all})` },
                { key: 'confirmed', label: `已确认 (${stageCounts.confirmed})` },
                { key: 'pre_alert', label: `预警 (${stageCounts.pre_alert})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={stageFilter === tab.key}
                className={`scanner-stage-tab${stageFilter === tab.key ? ' active' : ''}`}
                onClick={() => setStageFilter(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="scanner-filter-row">
            <button
              type="button"
              className={`scanner-chip${timeframeFilter === 'all' ? ' active' : ''}`}
              onClick={() => setTimeframeFilter('all')}
            >
              全周期
            </button>
            {SCANNER_FILTER_TIMEFRAMES.map((tf) => (
              <button
                key={tf.value}
                type="button"
                className={`scanner-chip${timeframeFilter === tf.value ? ' active' : ''}`}
                onClick={() => setTimeframeFilter(tf.value)}
              >
                {tf.label}
              </button>
            ))}
            <button
              type="button"
              className={`scanner-chip${directionFilter === 'long' ? ' active' : ''}`}
              onClick={() =>
                setDirectionFilter((cur) => (cur === 'long' ? 'all' : 'long'))
              }
            >
              做多
            </button>
            <button
              type="button"
              className={`scanner-chip${directionFilter === 'short' ? ' active' : ''}`}
              onClick={() =>
                setDirectionFilter((cur) => (cur === 'short' ? 'all' : 'short'))
              }
            >
              做空
            </button>
          </div>

          <div className="scanner-filter-row">
            {PATTERN_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`scanner-chip${patternFilter === opt.value ? ' active' : ''}`}
                onClick={() => setPatternFilter(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="scanner-search-box">
            <Search size={13} />
            <input
              type="text"
              className="scanner-search-input"
              placeholder="搜索合约代码（如 SOL、ETH）..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="清除搜索"
                style={{
                  position: 'absolute',
                  right: 6,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--text-muted)',
                  cursor: 'pointer',
                  padding: 2,
                }}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        {loadingState && !scannerState ? (
          <div className="scanner-empty">
            <RefreshCw size={18} className="spin" />
            <span>正在加载雷达状态...</span>
          </div>
        ) : filteredSignals.length === 0 ? (
          <div className="scanner-empty">
            <Radar size={24} />
            <span>
              {signals.length === 0
                ? '暂无扫描结果，点击右上角「立即扫描」或等待整点收盘自动触发。'
                : '当前筛选条件下没有匹配的结构信号。'}
            </span>
          </div>
        ) : (
          <div className="scanner-list">
            {filteredSignals.map((sig) => {
              const isSelected = selectedSignal?.id === sig.id;
              return (
                <button
                  key={sig.id}
                  type="button"
                  className={`scanner-card${isSelected ? ' selected' : ''}`}
                  onClick={() => handleSelectSignal(sig)}
                >
                  <div className="scanner-card-top">
                    <div className="scanner-card-symbol">
                      <span>{sig.symbol}</span>
                      <span className="scanner-tf-badge">{sig.timeframeLabel}</span>
                      <span className={`scanner-dir-badge ${sig.direction}`}>
                        {sig.direction === 'long' ? '做多' : '做空'}
                      </span>
                    </div>
                    <span className={`scanner-score-badge ${scoreTierClass(sig.score)}`}>
                      {sig.score.toFixed(1)}分
                    </span>
                  </div>

                  <div className="scanner-card-tags">
                    <span className={`scanner-stage-badge ${sig.stage}`}>
                      {sig.stageLabel}
                    </span>
                    <span className="scanner-pattern-badge">{sig.patternLabel}</span>
                    {formatRecencyLabel(sig) && (
                      <span className="scanner-recency-badge">
                        {formatRecencyLabel(sig)}
                        {typeof sig.details.distanceAtr === 'number'
                          ? ` · 距位 ${sig.details.distanceAtr.toFixed(2)}ATR`
                          : ''}
                      </span>
                    )}
                  </div>

                  <div className="scanner-card-summary">{sig.summary}</div>

                  <div className="scanner-card-meta">
                    <span>{formatChartTime(sig.signalTimeMs, sig.timeframe)}</span>
                    <span>24h额 {formatQuoteVolume(sig.details.quoteVolume)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </aside>

      <section className="scanner-main">
        {sidebarCollapsed && (
          <button
            type="button"
            className="bitlang-sidebar-toggle-btn bitlang-sidebar-expand-float"
            onClick={() => setSidebarCollapsed(false)}
            title="展开左侧面板 ([)"
            aria-label="展开左侧面板"
          >
            <PanelLeftOpen size={14} />
          </button>
        )}

        {selectedSignal ? (
          <>
            <header className="scanner-chart-header">
              <div className="scanner-chart-summary">
                <span className="scanner-chart-symbol">{selectedSignal.symbol}</span>
                <span className={`scanner-dir-badge ${selectedSignal.direction}`}>
                  {selectedSignal.direction === 'long' ? '做多' : '做空'}
                </span>
                <span className={`scanner-stage-badge ${selectedSignal.stage}`}>
                  {selectedSignal.stageLabel}
                </span>
                <span className="scanner-pattern-badge">{selectedSignal.patternLabel}</span>
                <span className="scanner-chart-desc">{selectedSignal.summary}</span>
              </div>

              <div className="scanner-chart-actions">
                <div className="scanner-tf-switcher" role="group" aria-label="切换图表周期">
                  {REVIEW_TIMEFRAMES.map((tf) => {
                    const isNative = selectedSignal.timeframe === tf;
                    return (
                      <button
                        key={tf}
                        type="button"
                        className={`scanner-tf-btn${chartTimeframe === tf ? ' active' : ''}${isNative ? ' is-native' : ''}`}
                        onClick={() => {
                          setChartTimeframe(tf);
                          setFocusRevision((rev) => rev + 1);
                        }}
                        title={isNative ? '该信号识别周期' : `切换到 ${TIMEFRAME_DISPLAY_MAP[tf]}`}
                      >
                        {TIMEFRAME_DISPLAY_MAP[tf]}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  className="scanner-open-review-btn"
                  onClick={() => onOpenInReview(selectedSignal)}
                >
                  <span>在行情复盘中打开</span>
                  <ArrowUpRight size={13} />
                </button>
              </div>
            </header>

            <div className="scanner-chart-area">
              <ChartCanvas
                candles={displayedCandles}
                symbol={selectedSignal.symbol}
                interval={chartTimeframe}
                pricePrecision={displayedPrecision}
                viewportContextKey={`${selectedSignal.id}:${chartTimeframe}`}
                themeMode={themeMode}
                focusRangeMs={focusRangeMs}
                focusTimeMs={focusTimeMs}
                focusAnchorRatio={isNativeTimeframe ? undefined : 0.78}
                focusRevision={focusRevision}
                systemMarkers={systemMarkers}
                referenceDrawings={referenceDrawings}
                onLoadEarlier={loadEarlier}
                isLoadingEarlier={isLoadingEarlier}
                onLoadLater={loadLater}
                isLoadingLater={isLoadingLater}
                indicatorScope="perpetual"
                showVolume
              />

              {((chartLoading && displayedCandles.length === 0) || chartError) && (
                <div className={`scanner-chart-overlay-msg${chartError ? ' error' : ''}`}>
                  {chartLoading && displayedCandles.length === 0 && (
                    <RefreshCw size={16} className="spin" />
                  )}
                  <span>
                    {chartError ||
                      `正在加载 ${selectedSignal.symbol} (${TIMEFRAME_DISPLAY_MAP[chartTimeframe]}) K 线...`}
                  </span>
                </div>
              )}

              {chartWarning && !chartError && (
                <div className="bitlang-chart-status warning">{chartWarning}</div>
              )}
            </div>
          </>
        ) : (
          <div className="scanner-empty">
            <Radar size={32} />
            <span>从左侧选择一条形态信号，或点击「立即扫描」发现 Bybit Top 100 标准价格行为结构。</span>
          </div>
        )}
      </section>
    </div>
  );
});
