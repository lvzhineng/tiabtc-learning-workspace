import { useMemo, type ReactNode } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  Layers,
  MessageSquare,
  Tags,
  TrendingUp,
  X,
} from 'lucide-react';
import { BehaviorAnalyticsCard } from './BehaviorAnalyticsCard';
import { EquityCurveChart } from './EquityCurveChart';
import { TagAnalyticsCard } from './TagAnalyticsCard';
import { SymbolLeaderboardCard } from './SymbolLeaderboardCard';
import { TradingCalendarHeatmap } from './TradingCalendarHeatmap';
import type { ReviewPosition } from '@/api/position-review-api';
import { summarizePositions } from '@/features/position-review/position-stats';
import type { SymbolCountOption } from '@/ui/symbol-count-options';
import { positionStatisticsCurrency, isExnessUsdPosition, EXNESS_USD_STATISTICS_HINT, type ReviewCurrency } from '@/features/position-review/position-review-types';
import '@/styles/position-dashboard.css';

export type DashboardKpi = ReturnType<typeof summarizePositions> & {
  durationText: string;
};

export interface CommonDashboardLayoutProps {
  currency?: ReviewCurrency;
  moneyCurrency?: string;
  moneyCurrencies?: string[];
  onMoneyCurrencyChange?: (currency: string) => void;
  moneyPositions?: ReviewPosition[];
  title: string;
  subtitle: ReactNode;

  dateRange: string;
  onDateRangeChange: (range: any) => void;
  dateRangeOptions: readonly string[];
  dateRangeLabels?: Record<string, string>;

  symbolFilter: string;
  onSymbolFilterChange: (sym: string) => void;
  symbolOptions: SymbolCountOption[];

  sideFilter: string;
  onSideFilterChange: (side: any) => void;

  tagFilter: string;
  onTagFilterChange: (tag: string) => void;
  tags: { id: number | string; name: string }[];

  kpi: DashboardKpi;
  performancePositions: ReviewPosition[];
  calendarPositions: ReviewPosition[];
  selectedCalendarDate: string | null;
  onSelectCalendarDate: (date: string | null) => void;
  anchorEndMs?: number;

  extraHeader?: ReactNode;
  comparisonSlot?: ReactNode;

  journalSlot: ReactNode;
  journalTitle?: string;
  journalSubtitle?: string;
}

function signed(value: number, digits = 2): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function DashboardCardHeader({
  icon,
  tone,
  title,
  extra,
}: {
  icon: ReactNode;
  tone: 'blue' | 'amber' | 'cyan' | 'green' | 'violet';
  title: string;
  extra?: ReactNode;
}) {
  return (
    <div className="posdash-card-header">
      <h3 className="posdash-card-title">
        <span className={`posdash-card-icon ${tone}`}>{icon}</span>
        {title}
      </h3>
      {extra != null && <span className="posdash-card-extra">{extra}</span>}
    </div>
  );
}

export function CommonDashboardLayout(props: CommonDashboardLayoutProps) {
  const {
    currency = 'USDT',
    moneyCurrency,
    moneyCurrencies,
    onMoneyCurrencyChange,
    moneyPositions: suppliedMoneyPositions,
    title,
    subtitle,
    dateRange,
    onDateRangeChange,
    dateRangeOptions,
    dateRangeLabels = { '7d': '7 天', '30d': '30 天', '90d': '90 天', all: '全部' },
    symbolFilter,
    onSymbolFilterChange,
    symbolOptions,
    sideFilter,
    onSideFilterChange,
    tagFilter,
    onTagFilterChange,
    tags,
    kpi,
    performancePositions,
    calendarPositions,
    selectedCalendarDate,
    onSelectCalendarDate,
    anchorEndMs,
    extraHeader,
    comparisonSlot,
    journalSlot,
    journalTitle = '交易复盘日记',
    journalSubtitle = '入场依据与心得沉淀',
  } = props;

  const decided = kpi.winCount + kpi.lossCount;
  const lossRate = decided > 0 ? 100 - kpi.winRate : 0;
  const totalSymbolCount = symbolOptions.reduce(
    (total, option) => total + option.count,
    0
  );
  const groupedMoneyPositions = useMemo(() => {
    const groups = new Map<string, ReviewPosition[]>();
    for (const position of performancePositions) {
      const unit = positionStatisticsCurrency(position);
      const group = groups.get(unit);
      if (group) group.push(position);
      else groups.set(unit, [position]);
    }
    return [...groups.entries()].map(([unit, positions]) => ({
      currency: unit,
      positions,
      stats: summarizePositions(positions),
    }));
  }, [performancePositions]);
  const effectiveMoneyCurrency = moneyCurrency || currency;
  const selectedMoneyPositions = suppliedMoneyPositions ?? groupedMoneyPositions.find((group) => group.currency === effectiveMoneyCurrency)?.positions ?? [];
  const moneyStats = useMemo(() => summarizePositions(selectedMoneyPositions), [selectedMoneyPositions]);
  const hasFees = selectedMoneyPositions.some((position) => position.openFee != null || position.closeFee != null);
  const hasFunding = selectedMoneyPositions.some((position) => position.funding != null);
  const includesExnessUsd = performancePositions.some(isExnessUsdPosition);
  const selectedHasSwap = selectedMoneyPositions.some((position) => position.venue === 'exness' || position.venue === 'gate-cfd');
  const selectedHasFunding = selectedMoneyPositions.some((position) => position.venue !== 'exness' && position.venue !== 'gate-cfd');
  const holdingFeeLabel = selectedHasSwap ? (selectedHasFunding ? '资金费 / 隔夜费' : '隔夜费')
    : effectiveMoneyCurrency === 'USDT' ? '资金费' : '费用';
  const isProfit = moneyStats.totalPnl >= 0;
  const displayedMoneyGroups = groupedMoneyPositions.length > 0
    ? groupedMoneyPositions
    : [{ currency, positions: [], stats: summarizePositions([]) }];

  return (
    <div className="posdash-container">
      <header className="posdash-header">
        <div className="posdash-header-top">
          <div className="posdash-title-group">
            <div className="posdash-title-icon">
              <Activity size={18} />
            </div>
            <div className="posdash-title-text">
              <h2>{title}</h2>
              <span>{subtitle}</span>
            </div>
          </div>
          {extraHeader && <div className="posdash-header-actions">{extraHeader}</div>}
        </div>

        <div className="posdash-filters" role="group" aria-label="看板筛选">
          <div className="posdash-filter-field">
            <span className="posdash-filter-label">时间</span>
            <div className="posdash-segmented-group" role="group" aria-label="统计时间范围">
              {dateRangeOptions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`posdash-segmented-btn ${dateRange === item ? 'active' : ''}`}
                  aria-pressed={dateRange === item}
                  onClick={() => onDateRangeChange(item)}
                >
                  {dateRangeLabels[item] || item}
                </button>
              ))}
            </div>
          </div>

          {onMoneyCurrencyChange && (moneyCurrencies?.length ?? 0) > 0 && (
            <div className="posdash-filter-field">
              <span className="posdash-filter-label">金额币种</span>
              <select
                aria-label="金额统计币种"
                title="只切换金额类指标；交易列表、胜率和日历仍包含全部币种"
                className="posdash-select"
                value={effectiveMoneyCurrency}
                onChange={(event) => onMoneyCurrencyChange(event.target.value)}
              >
                {(moneyCurrencies ?? []).map((unit) => (
                  <option key={unit} value={unit}>
                    {unit === '未标注币种' ? '文件原值（未标注币种）' : unit}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="posdash-filter-field">
            <span className="posdash-filter-label">方向</span>
            <div className="posdash-segmented-group" role="group" aria-label="交易方向">
              <button
                type="button"
                className={`posdash-segmented-btn ${sideFilter === 'all' ? 'active' : ''}`}
                aria-pressed={sideFilter === 'all'}
                aria-label="全部方向"
                onClick={() => onSideFilterChange('all')}
              >
                全部
              </button>
              <button
                type="button"
                className={`posdash-segmented-btn ${sideFilter === 'long' ? 'active' : ''}`}
                aria-pressed={sideFilter === 'long'}
                onClick={() => onSideFilterChange('long')}
              >
                做多
              </button>
              <button
                type="button"
                className={`posdash-segmented-btn ${sideFilter === 'short' ? 'active' : ''}`}
                aria-pressed={sideFilter === 'short'}
                onClick={() => onSideFilterChange('short')}
              >
                做空
              </button>
            </div>
          </div>

          <div className="posdash-filter-field">
            <span className="posdash-filter-label">交易对</span>
            <select
              aria-label="看板交易对"
              value={symbolFilter}
              onChange={(e) => onSymbolFilterChange(e.target.value)}
              className="posdash-select"
            >
              <option value="all">全部交易对（{totalSymbolCount}条）</option>
              {symbolOptions.map(({ symbol, count }) => (
                <option key={symbol} value={symbol}>
                  {symbol}（{count}条）
                </option>
              ))}
            </select>
          </div>

          <div className="posdash-filter-field">
            <span className="posdash-filter-label">标签</span>
            <select
              aria-label="看板策略标签"
              value={tagFilter}
              onChange={(e) => onTagFilterChange(e.target.value)}
              className="posdash-select"
            >
              <option value="all">全部策略标签</option>
              {tags.map((tag) => (
                <option key={tag.id} value={String(tag.id)}>
                  {tag.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>

      <section className="posdash-kpi-grid">
        <div className={`posdash-kpi-card hero ${isProfit ? 'profit-glow' : 'loss-glow'}`}>
          <div className="posdash-kpi-header">
            <span className="posdash-kpi-title" title={includesExnessUsd ? EXNESS_USD_STATISTICS_HINT : '按币种分别累计，不将不同币种相加'}>累计盈亏 · 分币种</span>
          </div>
          <div className="posdash-currency-breakdown" title={includesExnessUsd ? EXNESS_USD_STATISTICS_HINT : undefined}>
            {displayedMoneyGroups.map((group) => (
              <span key={group.currency} className={`posdash-currency-total ${group.stats.totalPnl >= 0 ? 'posrev-profit' : 'posrev-loss'}`}>
                {signed(group.stats.totalPnl)} <small>{group.currency === '未标注币种' ? '文件原值（未标注币种）' : group.currency}</small>
              </span>
            ))}
          </div>
          <span className="posdash-kpi-footnote">净盈亏未提供时，按可用的已实现利润累计</span>
        </div>

        <div className="posdash-kpi-card">
          <div className="posdash-kpi-header">
            <span className="posdash-kpi-title">胜率</span>
          </div>
          <div className={`posdash-kpi-value ${kpi.winRate >= 50 ? 'posrev-profit' : 'posrev-loss'}`}>
            {kpi.winRate.toFixed(1)}
            <span className="posdash-currency-unit">%</span>
          </div>
          <div className="posdash-side-ratio-track" aria-hidden="true">
            <div className="posdash-side-bar win" style={{ width: `${kpi.winRate}%` }} />
            <div className="posdash-side-bar loss" style={{ width: `${lossRate}%` }} />
          </div>
          <div className="posdash-kpi-sub">
            <span>
              <strong className="posrev-profit">{kpi.winCount}</strong> 胜 ·{' '}
              <strong className="posrev-loss">{kpi.lossCount}</strong> 负 · 已平 {kpi.closedCount}/{kpi.count}
            </span>
          </div>
        </div>

        <div className="posdash-kpi-card">
          <div className="posdash-kpi-header">
            <span className="posdash-kpi-title">盈亏比 (PF) / 赔率</span>
          </div>
          <div className="posdash-kpi-value">
            {moneyStats.profitFactor != null ? moneyStats.profitFactor.toFixed(2) : '--'}
            {moneyStats.payoffRatio != null ? (
              <span className="posdash-currency-unit" title={`均盈 +${moneyStats.avgWin.toFixed(2)} / 均亏 -${moneyStats.avgLoss.toFixed(2)}`}>
                {' '}· 赔率 {moneyStats.payoffRatio.toFixed(2)}
              </span>
            ) : null}
          </div>
          <div className="posdash-kpi-sub">
            <span>
              单笔期望{' '}
              <strong className={moneyStats.expectancy >= 0 ? 'posrev-profit' : 'posrev-loss'}>
                {signed(moneyStats.expectancy)} {effectiveMoneyCurrency}
              </strong>
            </span>
          </div>
        </div>

        <div className="posdash-kpi-card">
          <div className="posdash-kpi-header">
            <span className="posdash-kpi-title">平均持仓</span>
          </div>
          <div className="posdash-kpi-value">{kpi.durationText}</div>
          <div className="posdash-side-ratio-track" aria-hidden="true">
            <div className="posdash-side-bar long" style={{ width: `${kpi.longRatio}%` }} />
            <div className="posdash-side-bar short" style={{ width: `${kpi.shortRatio}%` }} />
          </div>
          <div className="posdash-kpi-sub posdash-kpi-sub-split">
            <span className="posdash-side-subtext long">多 {kpi.longCount} · {kpi.longRatio}%</span>
            <span className="posdash-side-subtext short">空 {kpi.shortCount} · {kpi.shortRatio}%</span>
          </div>
        </div>

        <div className="posdash-kpi-card">
          <div className="posdash-kpi-header">
            <span className="posdash-kpi-title">手续费 / 持仓费用</span>
          </div>
          <div className="posdash-kpi-value posdash-kpi-value-muted">
            {hasFees ? (-Math.abs(moneyStats.totalFee)).toFixed(2) : '—'}
            <span className="posdash-currency-unit">{effectiveMoneyCurrency}</span>
          </div>
          <div className="posdash-kpi-sub">
            <span>
              {holdingFeeLabel}{' '}
              <strong className={moneyStats.totalFunding >= 0 ? 'posrev-profit' : 'posrev-loss'}>
                {hasFunding ? signed(moneyStats.totalFunding) : '—'} {effectiveMoneyCurrency}
              </strong>
              {moneyStats.feeDragRatio != null && hasFees ? (
                <> · 占毛利 {moneyStats.feeDragRatio.toFixed(1)}%</>
              ) : null}
            </span>
          </div>
        </div>
      </section>

      <section className="posdash-risk-strip" aria-label="核心风险极值">
        <div className="posdash-risk-item">
          <span>单笔最大盈 / 亏</span>
          <strong>
            <em className="posrev-profit">+{moneyStats.maxWin.toFixed(2)}</em>
            {' / '}
            <em className="posrev-loss">-{moneyStats.maxLoss.toFixed(2)}</em> {effectiveMoneyCurrency}
          </strong>
        </div>
        <div className="posdash-risk-item">
          <span>均盈 / 均亏</span>
          <strong>
            <em className="posrev-profit">+{moneyStats.avgWin.toFixed(2)}</em>
            {' / '}
            <em className="posrev-loss">-{moneyStats.avgLoss.toFixed(2)}</em> {effectiveMoneyCurrency}
          </strong>
        </div>
        <div className="posdash-risk-item">
          <span>最大连胜 / 连亏</span>
          <strong>
            <em className="posrev-profit">{moneyStats.maxWinStreak} 连胜</em>
            {' / '}
            <em className="posrev-loss">
              {moneyStats.maxLossStreak} 连亏
              {moneyStats.maxConsecutiveLossAmount > 0
                ? ` (-${moneyStats.maxConsecutiveLossAmount.toFixed(2)} ${effectiveMoneyCurrency})`
                : ''}
            </em>
          </strong>
        </div>
        <div className="posdash-risk-item">
          <span>多空胜率与盈亏</span>
          <strong>
            <em className={moneyStats.longPnl >= 0 ? 'posrev-profit' : 'posrev-loss'}>
              多 {moneyStats.longWinRate.toFixed(0)}% ({signed(moneyStats.longPnl)})
            </em>
            {' · '}
            <em className={moneyStats.shortPnl >= 0 ? 'posrev-profit' : 'posrev-loss'}>
              空 {moneyStats.shortWinRate.toFixed(0)}% ({signed(moneyStats.shortPnl)})
            </em>
          </strong>
        </div>
      </section>

      {comparisonSlot}

      <section className="posdash-section-grid posdash-grid-main">
        <div className="posdash-card">
          <DashboardCardHeader
            icon={<TrendingUp size={14} />}
            tone="blue"
            title="累计盈亏 / 已实现利润"
            extra={`${effectiveMoneyCurrency} · 按平仓顺序累加`}
          />
          <EquityCurveChart currency={effectiveMoneyCurrency} positions={selectedMoneyPositions} />
        </div>

        <div className="posdash-card">
          <DashboardCardHeader
            icon={<Calendar size={14} />}
            tone="cyan"
            title="盈亏日历"
            extra="近 12 周 · 点击格子筛选日记"
          />
          <TradingCalendarHeatmap
            currency={effectiveMoneyCurrency}
            positions={calendarPositions}
            selectedDate={selectedCalendarDate}
            onSelectDate={onSelectCalendarDate}
            anchorEndMs={anchorEndMs}
          />
        </div>
      </section>

      <section className="posdash-card">
        <DashboardCardHeader
          icon={<BarChart3 size={14} />}
          tone="violet"
          title="交易行为与归因切片"
          extra={`${effectiveMoneyCurrency} · 按北京时间开仓切片`}
        />
        <BehaviorAnalyticsCard currency={effectiveMoneyCurrency} positions={selectedMoneyPositions} />
      </section>

      <section className="posdash-section-grid posdash-grid-even">
        <div className="posdash-card">
          <DashboardCardHeader
            icon={<Tags size={14} />}
            tone="amber"
            title="策略标签表现"
            extra="支持按笔数 / 盈亏 / 胜率排序"
          />
          <TagAnalyticsCard currency={effectiveMoneyCurrency} positions={performancePositions} tags={tags as any} />
        </div>

        <div className="posdash-card">
          <DashboardCardHeader
            icon={<Layers size={14} />}
            tone="green"
            title="交易对贡献榜"
            extra="支持按笔数 / 盈亏 / 胜率排序"
          />
          <SymbolLeaderboardCard currency={effectiveMoneyCurrency} positions={performancePositions} />
        </div>
      </section>

      <section className="posdash-card posdash-journal-section">
        <DashboardCardHeader
          icon={<MessageSquare size={14} />}
          tone="violet"
          title={journalTitle}
          extra={
            selectedCalendarDate ? (
              <button
                type="button"
                className="posdash-date-filter-chip"
                onClick={() => onSelectCalendarDate(null)}
                title="清除日期筛选"
              >
                <Calendar size={11} />
                {selectedCalendarDate}
                <X size={11} />
              </button>
            ) : (
              journalSubtitle
            )
          }
        />
        {journalSlot}
      </section>
    </div>
  );
}
