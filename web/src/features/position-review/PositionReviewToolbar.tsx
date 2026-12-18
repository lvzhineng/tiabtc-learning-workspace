import { memo } from 'react';
import { ReviewQueueButton } from '@/features/review-workspace/ReviewQueueButton';
import {
  ChevronDown,
  ChevronUp,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { PositionTag } from '@/api/position-review-api';
import type { PositionVenue } from './position-review-types';
import { formatShanghaiTime } from '@/domain/formatters';
import type { SymbolCountOption } from '@/ui/symbol-count-options';

export type DateRangeFilter = '1d' | '3d' | '7d' | '30d' | '90d' | 'all';
export type SideFilter = 'all' | 'long' | 'short';
export type StatusFilter = 'all' | 'open' | 'closed';
export type ResultFilter = 'all' | 'profit' | 'loss';
export type SortField = 'entryTimeMs' | 'netPnl' | 'roi' | 'duration';

interface PositionReviewToolbarProps {
  syncing: boolean;
  configured: boolean;
  syncedAt: string | null;
  isSyncStale: boolean;
  error: string | null;
  onSync: () => void;
  onManageAccounts: () => void;

  // Filter states & setters
  search: string;
  onSearchChange: (value: string) => void;
  side: SideFilter;
  onSideChange: (side: SideFilter) => void;
  result: ResultFilter;
  onResultChange: (result: ResultFilter) => void;
  status: StatusFilter;
  onStatusChange: (status: StatusFilter) => void;
  noNote: boolean;
  onNoNoteChange: (val: boolean) => void;
  hasNote: boolean;
  onHasNoteChange: (val: boolean) => void;
  noTag: boolean;
  onNoTagChange: (val: boolean) => void;
  hasTag: boolean;
  onHasTagChange: (val: boolean) => void;
  venueFilter: 'all' | PositionVenue;
  onVenueFilterChange: (venue: 'all' | PositionVenue) => void;

  dateRange: DateRangeFilter;
  onDateRangeChange: (range: DateRangeFilter) => void;
  symbolFilter: string;
  onSymbolFilterChange: (symbol: string) => void;
  symbolOptions: SymbolCountOption[];

  sortField: SortField;
  onSortFieldChange: (field: SortField) => void;
  descending: boolean;
  onDescendingChange: (desc: boolean) => void;

  showMoreFilters: boolean;
  onToggleMoreFilters: () => void;

  tagFilter: string;
  onTagFilterChange: (tagId: string) => void;
  tags: PositionTag[];
  hasActiveFilters?: boolean;
  onResetFilters?: () => void;
}

export const PositionReviewToolbar = memo(function PositionReviewToolbar(
  props: PositionReviewToolbarProps
) {
  const {
    syncing,
    configured,
    syncedAt,
    isSyncStale,
    error,
    onSync,
    onManageAccounts,
    search,
    onSearchChange,
    side,
    onSideChange,
    result,
    onResultChange,
    status,
    onStatusChange,
    noNote,
    onNoNoteChange,
    hasNote,
    onHasNoteChange,
    noTag,
    onNoTagChange,
    hasTag,
    onHasTagChange,
    venueFilter,
    onVenueFilterChange,
    dateRange,
    onDateRangeChange,
    symbolFilter,
    onSymbolFilterChange,
    symbolOptions,
    sortField,
    onSortFieldChange,
    descending,
    onDescendingChange,
    showMoreFilters,
    onToggleMoreFilters,
    tagFilter,
    onTagFilterChange,
    tags,
    hasActiveFilters,
    onResetFilters,
  } = props;

  const activeDrawerCount =
    (side !== 'all' ? 1 : 0) +
    (result !== 'all' ? 1 : 0) +
    (status !== 'all' ? 1 : 0) +
    (noNote ? 1 : 0) +
    (hasNote ? 1 : 0) +
    (noTag ? 1 : 0) +
    (hasTag ? 1 : 0) +
    (venueFilter !== 'all' ? 1 : 0) +
    (symbolFilter !== 'all' ? 1 : 0) +
    (tagFilter !== 'all' ? 1 : 0);

  const activeSummaryPills: Array<{ key: string; label: string; clear: () => void }> = [];
  if (side !== 'all') {
    activeSummaryPills.push({
      key: 'side',
      label: side === 'long' ? '做多' : '做空',
      clear: () => onSideChange('all'),
    });
  }
  if (result !== 'all') {
    activeSummaryPills.push({
      key: 'result',
      label: result === 'profit' ? '盈利' : '亏损',
      clear: () => onResultChange('all'),
    });
  }
  if (status === 'open') {
    activeSummaryPills.push({
      key: 'status',
      label: '持仓中',
      clear: () => onStatusChange('all'),
    });
  }
  if (venueFilter !== 'all') {
    const venueMap: Record<string, string> = {
      bitget: 'Bitget',
      gate: 'Gate 永续',
      'gate-cfd': 'Gate CFD',
      exness: 'Exness',
    };
    activeSummaryPills.push({
      key: 'venue',
      label: venueMap[venueFilter] || venueFilter,
      clear: () => onVenueFilterChange('all'),
    });
  }
  if (symbolFilter !== 'all') {
    activeSummaryPills.push({
      key: 'symbol',
      label: symbolFilter,
      clear: () => onSymbolFilterChange('all'),
    });
  }
  if (tagFilter !== 'all') {
    const tagName = tags.find((t) => String(t.id) === tagFilter)?.name;
    if (tagName) {
      activeSummaryPills.push({
        key: 'tag',
        label: `#${tagName}`,
        clear: () => onTagFilterChange('all'),
      });
    }
  }
  if (hasNote) {
    activeSummaryPills.push({ key: 'hasNote', label: '有备注', clear: () => onHasNoteChange(false) });
  }
  if (hasTag) {
    activeSummaryPills.push({ key: 'hasTag', label: '已打标', clear: () => onHasTagChange(false) });
  }
  if (noNote && !noTag) {
    activeSummaryPills.push({ key: 'noNote', label: '未备注', clear: () => onNoNoteChange(false) });
  }
  if (noTag && !noNote) {
    activeSummaryPills.push({ key: 'noTag', label: '未打标', clear: () => onNoTagChange(false) });
  }

  return (
    <div className="bitlang-sidebar-filters posrev-toolbar">
      <div className="bitlang-filter-row">
        <button
          type="button"
          onClick={onSync}
          disabled={syncing || !configured}
          title={!configured ? '请先在账户管理中连接账户' : syncedAt
            ? `上次同步 ${formatShanghaiTime(Date.parse(syncedAt))}${isSyncStale ? '；已超过24小时' : ''}` : '手动同步历史交易与当前持仓'}
        >
          <RefreshCw size={14} className={syncing ? 'spin' : ''} />
          {syncing ? '同步中' : '同步'}
        </button>
        <button type="button" onClick={onManageAccounts}>
          <KeyRound size={14} />
          账户管理
        </button>
      </div>

      {error && <details className="posrev-error posrev-operation-warning"><summary>账户操作有提示 · 查看详情</summary><p>{error}</p></details>}

      <label className="bitlang-search">
        <Search size={14} />
        <input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="搜索交易对、备注或标签"
        />
        {search && (
          <button
            type="button"
            className="posrev-search-clear"
            onClick={() => onSearchChange('')}
            aria-label="清空搜索"
          >
            <X size={12} />
          </button>
        )}
      </label>

      <div className="posrev-compact-bar">
        <ReviewQueueButton noNote={noNote} noTag={noTag} onChange={(enabled) => {
          onNoNoteChange(enabled);
          onNoTagChange(enabled);
          if (enabled) {
            onHasNoteChange(false);
            onHasTagChange(false);
          }
        }} />
        <select
          aria-label="时间范围"
          value={dateRange}
          onChange={(e) => onDateRangeChange(e.target.value as DateRangeFilter)}
        >
          <option value="all">全部时间</option>
          <option value="1d">近 1 天</option>
          <option value="3d">近 3 天</option>
          <option value="7d">近 7 天</option>
          <option value="30d">近 30 天</option>
          <option value="90d">近 90 天</option>
        </select>
        <button
          type="button"
          className={`posrev-filter-toggle ${showMoreFilters || activeDrawerCount > 0 ? 'active' : ''}`}
          onClick={onToggleMoreFilters}
          aria-expanded={showMoreFilters}
        >
          <SlidersHorizontal size={12} />
          <span>筛选</span>
          {activeDrawerCount > 0 && <em className="posrev-filter-badge">{activeDrawerCount}</em>}
        </button>
      </div>

      <div className="bitlang-filter-row">
        <select
          aria-label="排序字段"
          value={sortField}
          onChange={(e) => onSortFieldChange(e.target.value as SortField)}
        >
          <option value="entryTimeMs">按开仓时间</option>
          <option value="netPnl">按净盈亏</option>
          <option value="roi">按收益率</option>
          <option value="duration">按持仓时长</option>
        </select>
        <button
          type="button"
          onClick={() => onDescendingChange(!descending)}
        >
          {descending ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          {descending ? '降序' : '升序'}
        </button>
      </div>

      {!showMoreFilters && activeSummaryPills.length > 0 && (
        <div className="posrev-active-pills">
          {activeSummaryPills.map((pill) => (
            <button key={pill.key} type="button" className="posrev-active-pill" onClick={pill.clear}>
              <span>{pill.label}</span>
              <X size={10} />
            </button>
          ))}
          {hasActiveFilters && onResetFilters && (
            <button type="button" className="posrev-active-reset" onClick={onResetFilters}>
              重置
            </button>
          )}
        </div>
      )}

      {showMoreFilters && (
        <div className="posrev-filter-drawer">
          <div className="bitlang-filter-row">
            <select
              aria-label="仓位交易对"
              value={symbolFilter}
              onChange={(e) => onSymbolFilterChange(e.target.value)}
            >
              <option value="all">全部交易对（{symbolOptions.reduce((sum, item) => sum + item.count, 0)}）</option>
              {symbolOptions.map((item) => (
                <option key={item.symbol} value={item.symbol}>
                  {item.symbol}（{item.count}）
                </option>
              ))}
            </select>
            <select
              aria-label="策略标签筛选"
              value={tagFilter}
              onChange={(e) => onTagFilterChange(e.target.value)}
            >
              <option value="all">全部标签</option>
              {tags.map((tag) => (
                <option key={tag.id} value={String(tag.id)}>
                  {tag.name}
                </option>
              ))}
            </select>
          </div>

          <div className="posrev-filter-group">
            <span className="posrev-filter-group-label">方向 / 结果</span>
            <div className="review-filter-chips">
              <button type="button" className={side === 'long' ? 'active' : ''} onClick={() => onSideChange(side === 'long' ? 'all' : 'long')}>多</button>
              <button type="button" className={side === 'short' ? 'active' : ''} onClick={() => onSideChange(side === 'short' ? 'all' : 'short')}>空</button>
              <button type="button" className={result === 'profit' ? 'active' : ''} onClick={() => onResultChange(result === 'profit' ? 'all' : 'profit')}>盈</button>
              <button type="button" className={result === 'loss' ? 'active' : ''} onClick={() => onResultChange(result === 'loss' ? 'all' : 'loss')}>亏</button>
              <button type="button" className={status === 'open' ? 'active' : ''} onClick={() => onStatusChange(status === 'open' ? 'all' : 'open')}>持仓中</button>
            </div>
          </div>

          <div className="posrev-filter-group">
            <span className="posrev-filter-group-label">复盘标注</span>
            <div className="review-filter-chips">
              <button type="button" className={noNote ? 'active' : ''} onClick={() => { onNoNoteChange(!noNote); if (!noNote) onHasNoteChange(false); }}>未备注</button>
              <button type="button" className={hasNote ? 'active' : ''} onClick={() => { onHasNoteChange(!hasNote); if (!hasNote) onNoNoteChange(false); }}>有备注</button>
              <button type="button" className={noTag ? 'active' : ''} onClick={() => { onNoTagChange(!noTag); if (!noTag) onHasTagChange(false); }}>未打标</button>
              <button type="button" className={hasTag ? 'active' : ''} onClick={() => { onHasTagChange(!hasTag); if (!hasTag) onNoTagChange(false); }}>已打标</button>
            </div>
          </div>

          <div className="posrev-filter-group">
            <span className="posrev-filter-group-label">平台</span>
            <div className="review-filter-chips">
              <button type="button" className={venueFilter === 'bitget' ? 'active' : ''} onClick={() => onVenueFilterChange(venueFilter === 'bitget' ? 'all' : 'bitget')}>Bitget</button>
              <button type="button" className={venueFilter === 'gate' ? 'active' : ''} onClick={() => onVenueFilterChange(venueFilter === 'gate' ? 'all' : 'gate')}>Gate 永续</button>
              <button type="button" className={venueFilter === 'gate-cfd' ? 'active' : ''} onClick={() => onVenueFilterChange(venueFilter === 'gate-cfd' ? 'all' : 'gate-cfd')}>Gate CFD</button>
              <button type="button" className={venueFilter === 'exness' ? 'active' : ''} onClick={() => onVenueFilterChange(venueFilter === 'exness' ? 'all' : 'exness')}>Exness</button>
            </div>
          </div>

          {hasActiveFilters && onResetFilters && (
            <button type="button" className="posrev-drawer-reset" onClick={onResetFilters}>
              <RotateCcw size={12} /> 清空全部筛选
            </button>
          )}
        </div>
      )}
    </div>
  );
});
