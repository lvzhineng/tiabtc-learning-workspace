import { TradingSessionControl } from '@/chart/TradingSessionControl';
import { CopyRecordLink, useRecordLink } from '@/features/review-workspace/RecordLink';
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  BarChart2,
  LayoutDashboard,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  fetchPositionReviewState,
  fetchExnessImportStatus,
  fetchVenueCacheAudit,
  savePositionReviewCredentials,
  syncPositionReview,
} from '@/api/position-review-api';
import { ReviewPagination } from '@/ui/navigation/ReviewPagination';
import { PositionReviewToolbar } from './PositionReviewToolbar';
import { PositionReviewCredentialsModal } from './PositionReviewCredentialsModal';
import { PositionAccountDrawer } from './PositionAccountDrawer';
import {
  REVIEW_TIMEFRAMES,
  TIMEFRAME_DISPLAY_MAP,
  suggestReviewTimeframe,
  type ReviewTimeframe,
} from '@/domain/timeframe';
import {
  scrollReviewRowIntoView,
  useReviewListKeyboard,
} from '@/features/review-workspace/useReviewListKeyboard';
import { PositionDashboardWorkspace } from '@/features/position-dashboard/PositionDashboardWorkspace';
import { toast } from '@/ui/feedback/toast';
import { writeLocalUiState } from '@/ui/persistence/local-ui-state';
import { buildSymbolCountOptions } from '@/ui/symbol-count-options';
import type {
  PositionReviewCredentialInput,
  PositionReviewState,
  PositionReviewVenues,
  PositionTag,
  PositionVenue,
  ReviewPosition,
  ReviewVenue,
} from './position-review-types';
import { positionKey, positionPnl, positionStatisticsCurrency, positionCurrencyLabel, venueLabel, isExnessUsdPosition, EXNESS_USD_STATISTICS_HINT } from './position-review-types';
import { summarizePositions } from './position-stats';
import {
  EXNESS_GROUP_WINDOW_SECONDS,
  groupReviewPositions,
  summarizeReviewRow,
  type PositionReviewRow,
} from './position-review-groups';
import { PositionReviewChart } from './PositionReviewChart';
import { PositionReviewPanel } from './PositionReviewPanel';
import { ExnessMarketConnectionPanel } from './ExnessMarketConnectionPanel';
import type { ExnessMarketConnectionState } from '@/api/exness-market-api';
import {
  DATE_RANGE_MS_MAP,
  POSITION_REVIEW_UI_STORAGE_KEY,
  loadPositionReviewUiState,
  type DateRangeFilter,
  type ResultFilter,
  type SideFilter,
  type SortField,
  type StatusFilter,
  type VenueFilter,
} from './position-review-ui-state';
import {
  calculatePositionRoi,
  formatHoldingDuration,
  formatNumber,
  formatRoi,
  formatShanghaiTime,
  roiDisplayTitle,
} from './position-review-format';
import '@/styles/bitlang.css';
import '@/styles/position-review.css';

const PAGE_SIZE = 80;
const SYNC_STALE_MS = 24 * 60 * 60 * 1000;
const GROUP_ENTRY_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

interface PositionReviewWorkspaceProps {
  themeMode?: 'dark' | 'light';
}

function timeframeLabel(timeframe: ReviewTimeframe): string {
  return TIMEFRAME_DISPLAY_MAP[timeframe];
}

function matchesSelectedId(
  position: ReviewPosition,
  selectedId: string | null
): boolean {
  if (!selectedId) return false;
  return (
    positionKey(position) === selectedId || position.positionId === selectedId
  );
}

interface PositionReviewListItemProps {
  row: PositionReviewRow;
  isActive: boolean;
  showOpenHeader: boolean;
  showClosedHeader: boolean;
  tags: PositionTag[];
  onSelect: (key: string) => void;
}

const PositionReviewListItem = memo(function PositionReviewListItem({
  row,
  isActive,
  showOpenHeader,
  showClosedHeader,
  tags,
  onSelect,
}: PositionReviewListItemProps) {
  const item = row.members[0];
  const pnl = row.pnl;
  const roi = calculatePositionRoi(item);

  return (
    <div>
      {showOpenHeader && <div className="review-list-section">持仓中</div>}
      {showClosedHeader && <div className="review-list-section">已平仓</div>}
      <button
        type="button"
        data-review-id={row.key}
        className={`bitlang-trade-row posrev-trade-row ${isActive ? 'active' : ''}`}
        onClick={() => onSelect(row.key)}
      >
        <div className="posrev-row-top">
          <div className="posrev-row-sym">
            <strong>
              {item.venue === 'exness' ? item.unifiedSymbol : item.chartSymbol}
            </strong>
            <span className={`posrev-exchange-badge ${item.venue}`}>
              {venueLabel(item.venue)}
            </span>
            <span className={`posrev-side-badge ${item.side}`}>
              {item.side === 'long' ? '多' : '空'}
              {item.leverage ? ` ${Math.round(item.leverage)}x` : ''}
            </span>
            {row.members.length > 1 && (
              <span className="posrev-group-count" title={`同账户、同品种、同方向，首笔开仓后 ${EXNESS_GROUP_WINDOW_SECONDS} 秒内合并`}>
                {row.members.length} 笔合并
              </span>
            )}
            {row.openCount > 0 && (
              <span className="posrev-open-badge">
                {row.members.length > 1 ? `${row.openCount} 笔持仓中` : '持仓中'}
              </span>
            )}
          </div>
          <span className="posrev-row-time">
            {formatShanghaiTime(row.entryTimeMs)}
          </span>
        </div>

        <div className="posrev-row-bottom">
          <div className="posrev-row-meta">
            <span className="posrev-duration" title="持仓时长">
              ⏱ {formatHoldingDuration(row.entryTimeMs, row.exitTimeMs)}
            </span>
            {row.tagIds.length > 0 && (
              <div className="posrev-tag-pills">
                {row.tagIds.slice(0, 2).map((tagId) => {
                  const tag = tags.find((entry) => entry.id === tagId);
                  if (!tag) return null;
                  return (
                    <span
                      key={tag.id}
                      className="posrev-tag-pill"
                      style={{ borderColor: tag.color, color: tag.color }}
                    >
                      {tag.name}
                    </span>
                  );
                })}
                {row.tagIds.length > 2 && (
                  <span className="posrev-tag-pill-more">
                    +{row.tagIds.length - 2}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="posrev-row-pnl">
            <strong className={pnl >= 0 ? 'profit' : 'loss'}
              title={item.venue === 'exness' && !item.currency ? '历史文件金额，币种待 Exness API 核对' : undefined}>
              {item.venue === 'gate-cfd' && item.netPnl == null ? '—' : `${pnl >= 0 ? '+' : ''}${formatNumber(pnl)}`} {positionCurrencyLabel(item)}
            </strong>
            {roi != null && (
              <span
                className={`posrev-roi ${roi >= 0 ? 'profit' : 'loss'}`}
                title={roiDisplayTitle(roi)}
              >
                {formatRoi(roi)}
              </span>
            )}
          </div>
        </div>
      </button>
    </div>
  );
});

export function PositionReviewWorkspace({
  themeMode = 'dark',
}: PositionReviewWorkspaceProps) {
  const [initialUiState] = useState(loadPositionReviewUiState);
  const [configured, setConfigured] = useState(false);
  const [venues, setVenues] = useState<PositionReviewVenues>({
    bitget: false,
    gate: false,
  });
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [syncedAtByVenue, setSyncedAtByVenue] = useState<Partial<Record<PositionVenue, string | null>>>({});
  const [balanceTotal, setBalanceTotal] = useState<number | null>(null);
  const [cfdBalanceTotal, setCfdBalanceTotal] = useState<number | null>(null);
  const [exnessBalance, setExnessBalance] = useState<{ total: number | null; currency: string | null } | null>(null);
  const [positions, setPositions] = useState<ReviewPosition[]>([]);
  const [tags, setTags] = useState<PositionTag[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAccounts, setShowAccounts] = useState(false);
  const [savingVenue, setSavingVenue] = useState<ReviewVenue | null>(null);
  const [auditingCache, setAuditingCache] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [exnessImport, setExnessImport] = useState<PositionReviewState['exnessImport']>();
  const [exnessMarket, setExnessMarket] = useState<ExnessMarketConnectionState>({ configured: false, currency: null, marketKey: null });
  const [exnessSyncSupported, setExnessSyncSupported] = useState(false);
  const [exnessConnecting, setExnessConnecting] = useState(false);
  const exnessDetailsRef = useRef<HTMLDetailsElement>(null);
  const [exnessMarketRevision, setExnessMarketRevision] = useState(0);
  const [checkingFiles, setCheckingFiles] = useState(false);
  const importedAtRef = useRef<string | null>(null);
  const importCheckPendingRef = useRef(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      if (e.key === '[') {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName.toUpperCase())
        ) {
          return;
        }
        e.preventDefault();
        setSidebarCollapsed((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const [search, setSearch] = useState(initialUiState.search);
  const deferredSearch = useDeferredValue(search);
  const [dateRange, setDateRange] = useState<DateRangeFilter>(
    initialUiState.dateRange
  );
  const [symbolFilter, setSymbolFilter] = useState(initialUiState.symbolFilter);
  const [venueFilter, setVenueFilter] = useState<VenueFilter>(
    initialUiState.venueFilter
  );
  const [side, setSide] = useState<SideFilter>(initialUiState.side);
  const [status, setStatus] = useState<StatusFilter>(initialUiState.status);
  const [result, setResult] = useState<ResultFilter>(initialUiState.result);
  const [tagFilter, setTagFilter] = useState(initialUiState.tagFilter);
  const [noNote, setNoNote] = useState(initialUiState.noNote);
  const [hasNote, setHasNote] = useState(initialUiState.hasNote);
  const [noTag, setNoTag] = useState(initialUiState.noTag);
  const [hasTag, setHasTag] = useState(initialUiState.hasTag);
  const [sortField, setSortField] = useState<SortField>(initialUiState.sortField);
  const [descending, setDescending] = useState(initialUiState.descending);
  const [page, setPage] = useState(initialUiState.page);
  const [selectedId, setSelectedId] = useState<string | null>(
    initialUiState.selectedId
  );
  const [focusRevision, setFocusRevision] = useState(0);
  const [timeframe, setTimeframe] = useState<ReviewTimeframe>(
    initialUiState.timeframe
  );
  const [autoTimeframe, setAutoTimeframe] = useState(initialUiState.autoTimeframe);
  const [showMoreFilters, setShowMoreFilters] = useState(
    initialUiState.showMoreFilters
  );
  const [sessionBands, setSessionBands] = useState(
    initialUiState.sessionBands
  );
  const [showWeekendBands, setShowWeekendBands] = useState(
    initialUiState.showWeekendBands
  );
  const [showOtherPositions, setShowOtherPositions] = useState(
    initialUiState.showOtherPositions
  );
  const [showDetails, setShowDetails] = useState(false);
  const [viewMode, setViewMode] = useState<'chart' | 'dashboard'>(() => {
    const requestedView = new URLSearchParams(window.location.search).get('view');
    return requestedView === 'dashboard' || requestedView === 'chart'
      ? requestedView
      : initialUiState.viewMode;
  });
  const pendingRevealIdRef = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const filterSignature = JSON.stringify({
    search,
    dateRange,
    symbolFilter,
    venueFilter,
    side,
    status,
    result,
    tagFilter,
    noNote,
    hasNote,
    noTag,
    hasTag,
    sortField,
    descending,
  });
  const previousFilterSignatureRef = useRef(filterSignature);

  const applyState = useCallback(
    (state: PositionReviewState) => {
      setConfigured(state.configured);
      setExnessSyncSupported(typeof state.venues?.exness === 'boolean');
      setVenues({
        bitget: Boolean(state.venues?.bitget),
        gate: Boolean(state.venues?.gate),
        'gate-cfd': Boolean(state.venues?.['gate-cfd']),
        exness: Boolean(state.venues?.exness),
      });
      setSyncedAt(state.syncedAt);
      setSyncedAtByVenue(state.syncedAtByVenue ?? {});
      setBalanceTotal(state.balance?.total ?? null);
      setCfdBalanceTotal(state.balances?.['gate-cfd']?.total ?? null);
      setExnessBalance(state.balances?.exness ?? null);
      setPositions(state.positions);
      setTags(state.tags);
      setExnessImport(state.exnessImport);
      setExnessMarket(state.exnessMarket ?? { configured: false, currency: null, marketKey: null });
      importedAtRef.current = state.exnessImport?.importedAt ?? null;
    },
    []
  );

  useEffect(() => {
    let cancelled = false;
    fetchPositionReviewState()
      .then((state) => {
        if (!cancelled) {
          applyState(state);
          setError(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : '读取仓位复盘失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyState]);

  useEffect(() => {
    if (exnessMarket.configured) return;
    let cancelled = false;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending || importCheckPendingRef.current) return;
      pending = true;
      try {
        const status = await fetchExnessImportStatus();
        if (cancelled) return;
        setExnessImport(status);
        if (status.importedAt !== importedAtRef.current) {
          const state = await fetchPositionReviewState();
          if (!cancelled) applyState(state);
        }
      } catch {
        // The normal connection indicator handles unavailable backend services.
      } finally {
        pending = false;
      }
    }, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [applyState, exnessMarket.configured]);

  const handleCheckFiles = async () => {
    if (importCheckPendingRef.current) return;
    importCheckPendingRef.current = true;
    setCheckingFiles(true);
    try {
      const status = await fetchExnessImportStatus(true);
      if (status.importedAt !== importedAtRef.current) applyState(await fetchPositionReviewState());
      else setExnessImport(status);
      if (status.warning) toast.warning(status.warning);
      else toast.success(`Exness：${status.positionCount} 笔仓位，${status.legCount} 条平仓明细`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '检查Exness文件失败');
    } finally {
      importCheckPendingRef.current = false;
      setCheckingFiles(false);
    }
  };

  const symbols = useMemo(() => {
    return [...new Set(positions.map((item) => item.chartSymbol))].sort();
  }, [positions]);

  useEffect(() => {
    if (loading) return;
    if (symbolFilter !== 'all' && !symbols.includes(symbolFilter)) {
      setSymbolFilter('all');
    }
    if (
      tagFilter !== 'all' &&
      !tags.some((tag) => String(tag.id) === tagFilter)
    ) {
      setTagFilter('all');
    }
  }, [loading, symbolFilter, symbols, tagFilter, tags]);

  const tagNameById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag.name])), [tags]);

  const symbolFilterCandidates = useMemo(() => {
    const query = deferredSearch.trim().toLowerCase();
    const tagId = tagFilter === 'all' ? null : Number(tagFilter);
    const cutoffMs =
      dateRange === 'all' ? 0 : Date.now() - DATE_RANGE_MS_MAP[dateRange];

    return positions.filter((item) => {
      if (cutoffMs > 0) {
        const tradeTime = item.exitTimeMs || item.entryTimeMs;
        if (tradeTime < cutoffMs) return false;
      }
      if (venueFilter !== 'all' && item.venue !== venueFilter) return false;
      if (side !== 'all' && item.side !== side) return false;
      if (status !== 'all' && item.status !== status) return false;
      const pnl = positionPnl(item);
      if (result === 'profit' && pnl <= 0) return false;
      if (result === 'loss' && pnl >= 0) return false;
      if (tagId != null && !item.tagIds.includes(tagId)) return false;
      if (noNote && item.note.trim()) return false;
      if (hasNote && !item.note.trim()) return false;
      if (noTag && item.tagIds.length > 0) return false;
      if (hasTag && item.tagIds.length === 0) return false;
      if (query) {
        const tagNames = item.tagIds
          .map((id) => tagNameById.get(id) || '')
          .join(' ');
        const haystack = `${item.chartSymbol} ${item.unifiedSymbol} ${item.venue} ${item.note} ${tagNames}`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [
    dateRange, deferredSearch, hasNote, hasTag, noNote, noTag, positions, result, side,
    status, tagFilter, tagNameById, venueFilter,
  ]);

  const symbolOptions = useMemo(
    () => buildSymbolCountOptions(symbolFilterCandidates, (item) => item.chartSymbol, symbols),
    [symbolFilterCandidates, symbols]
  );

  const filtered = useMemo(() => symbolFilterCandidates.filter((item) =>
      symbolFilter === 'all' || item.chartSymbol === symbolFilter
    ), [symbolFilterCandidates, symbolFilter]);

  const positionGroups = useMemo(() => groupReviewPositions(positions), [positions]);
  const rows = useMemo(() => {
    const matches = new Set(filtered);
    const next = positionGroups
      .map((members) => members.filter((item) => matches.has(item)))
      .filter((members) => members.length > 0)
      .map(summarizeReviewRow);
    next.sort((left, right) => {
      if (Boolean(left.openCount) !== Boolean(right.openCount)) return left.openCount ? -1 : 1;
      const rowSortValue = (row: PositionReviewRow): number => {
        if (sortField === 'netPnl') return row.pnl;
        if (sortField === 'roi') {
          const roi = calculatePositionRoi(row.members[0]);
          return roi ?? (descending ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
        }
        if (sortField === 'duration') {
          const end = row.exitTimeMs ?? Date.now();
          return Math.max(0, end - row.entryTimeMs);
        }
        return row.entryTimeMs;
      };
      const leftValue = rowSortValue(left);
      const rightValue = rowSortValue(right);
      return descending ? rightValue - leftValue : leftValue - rightValue;
    });
    return next;
  }, [descending, filtered, positionGroups, sortField]);

  useEffect(() => {
    if (previousFilterSignatureRef.current === filterSignature) return;
    previousFilterSignatureRef.current = filterSignature;
    setPage(0);
  }, [filterSignature]);

  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageRows = useMemo(
    () => rows.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE),
    [rows, safePage]
  );
  const selectedRow = useMemo(
    () => pageRows.find((row) => row.members.some((item) => matchesSelectedId(item, selectedId)))
      ?? pageRows[0],
    [pageRows, selectedId]
  );
  const selected = useMemo(
    () => selectedRow?.members.find((item) => matchesSelectedId(item, selectedId))
      ?? selectedRow?.members[0],
    [selectedRow, selectedId]
  );

  useEffect(() => {
    if (loading || !selectedId || selectedId.includes('::')) return;
    const legacyMatches = positions.filter((item) => item.positionId === selectedId);
    // A bare ID from older single-venue preferences is only safe when unique.
    setSelectedId(legacyMatches.length === 1 ? positionKey(legacyMatches[0]) : null);
  }, [loading, positions, selectedId]);

  useEffect(() => {
    if (!loading && page !== safePage) setPage(safePage);
  }, [loading, page, safePage]);

  useEffect(() => {
    writeLocalUiState(POSITION_REVIEW_UI_STORAGE_KEY, {
      search: deferredSearch,
      dateRange,
      dateRangeVersion: 2,
      symbolFilter,
      venueFilter,
      side,
      status,
      result,
      tagFilter,
      noNote,
      hasNote,
      noTag,
      hasTag,
      sortField,
      descending,
      page,
      selectedId,
      timeframe,
      autoTimeframe,
      showMoreFilters,
      sessionBands,
      showWeekendBands,
      showOtherPositions,
      viewMode,
    });
  }, [
    autoTimeframe,
    dateRange,
    deferredSearch,
    descending,
    hasNote,
    hasTag,
    noNote,
    noTag,
    page,
    result,
    selectedId,
    showMoreFilters,
    sessionBands,
    showWeekendBands,
    showOtherPositions,
    side,
    sortField,
    status,
    symbolFilter,
    tagFilter,
    timeframe,
    venueFilter,
    viewMode,
  ]);

  useEffect(() => {
    if (pendingRevealIdRef.current) return;
    if (selected && !matchesSelectedId(selected, selectedId)) {
      setSelectedId(positionKey(selected));
    }
  }, [selected, selectedId]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (viewMode === 'dashboard') url.searchParams.set('view', 'dashboard');
    else url.searchParams.delete('view');
    window.history.replaceState(null, '', url);
  }, [viewMode]);

  useEffect(() => {
    const revealId = pendingRevealIdRef.current;
    if (!revealId) return;
    const index = rows.findIndex((row) => row.members.some((item) => matchesSelectedId(item, revealId)));
    if (index < 0) return;
    setPage(Math.floor(index / PAGE_SIZE));
    setSelectedId(revealId);
    pendingRevealIdRef.current = null;
  }, [rows]);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const openPositionOnChart = useCallback((positionId: string) => {
    pendingRevealIdRef.current = positionId;
    const visibleIndex = rowsRef.current.findIndex((row) =>
      row.members.some((item) => matchesSelectedId(item, positionId))
    );
    if (visibleIndex >= 0) {
      setPage(Math.floor(visibleIndex / PAGE_SIZE));
      pendingRevealIdRef.current = null;
    } else {
      setSearch('');
      setDateRange('all');
      setSymbolFilter('all');
      setVenueFilter('all');
      setSide('all');
      setStatus('all');
      setResult('all');
      setTagFilter('all');
      setNoNote(false);
      setHasNote(false);
      setNoTag(false);
      setHasTag(false);
    }
    setSelectedId(positionId);
    setViewMode('chart');
    setFocusRevision((revision) => revision + 1);
  }, []);

  const recordLinkState = useRecordLink('positions', !loading && !error,
    viewMode === 'chart' && selected ? positionKey(selected) : undefined,
    (id, venue) => {
      const row = positions.find((item) => item.venue === venue && item.positionId === id);
      return row && positionKey(row);
    }, openPositionOnChart);

  const handleSelectPosition = useCallback((key: string) => {
    setSelectedId(key);
    setFocusRevision((revision) => revision + 1);
  }, []);

  const applyManualTimeframe = useCallback((next: ReviewTimeframe) => {
    setAutoTimeframe(false);
    setTimeframe(next);
    setFocusRevision((revision) => revision + 1);
  }, []);

  const selectPosition = useCallback((positionId: string, pageIndex: number) => {
    setSelectedId(positionId);
    setFocusRevision((revision) => revision + 1);
    setPage(pageIndex);
  }, []);

  const effectiveTimeframe =
    autoTimeframe && selectedRow
      ? suggestReviewTimeframe(
          (selectedRow.exitTimeMs ?? Date.now()) - selectedRow.entryTimeMs
        )
      : timeframe;

  const filteredIds = useMemo(
    () => rows.map((row) => row.key),
    [rows]
  );
  const selectedTagNames = useMemo(
    () => selected
      ? selected.tagIds
          .map((id) => tags.find((tag) => tag.id === id)?.name || '')
          .filter(Boolean)
      : [],
    [selected, tags]
  );

  useReviewListKeyboard({
    enabled: viewMode === 'chart',
    itemIds: filteredIds,
    selectedId: selectedRow?.key,
    pageSize: PAGE_SIZE,
    onSelect: selectPosition,
    onTimeframe: applyManualTimeframe,
  });

  useEffect(() => {
    scrollReviewRowIntoView(
      listRef.current,
      selectedRow?.key
    );
  }, [page, selectedRow?.key]);

  const stats = useMemo(() => summarizePositions(filtered), [filtered]);
  const pnlByCurrency = useMemo(() => [...new Set(filtered.map(positionStatisticsCurrency))].map((currency) => ({
    currency,
    positions: filtered.filter((item) => positionStatisticsCurrency(item) === currency),
  })).filter((group) => group.positions.length).map((group) => ({
    currency: group.currency, stats: summarizePositions(group.positions),
  })), [filtered]);
  const syncedAtMs = syncedAt ? Date.parse(syncedAt) : NaN;
  const isSyncStale =
    Number.isFinite(syncedAtMs) && Date.now() - syncedAtMs > SYNC_STALE_MS;

  const handleSaveCredentials = useCallback(async (
    venue: ReviewVenue,
    creds: PositionReviewCredentialInput
  ) => {
    setSavingVenue(venue);
    setError(null);
    try {
      await savePositionReviewCredentials({
        venue,
        ...creds,
      });
      setVenues((current) => ({ ...current, [venue]: true }));
      setConfigured(true);
      toast.success(
        `${venueLabel(venue)} 只读密钥已成功加密保存`
      );
    } catch (cause) {
      const errMsg = cause instanceof Error ? cause.message : '保存密钥失败';
      setError(errMsg);
      toast.error(errMsg);
      throw cause;
    } finally {
      setSavingVenue(null);
    }
  }, []);

  const handleSync = useCallback(async (options?: { venue?: PositionVenue; full?: boolean }) => {
    const safeOptions =
      options && (typeof options.venue === 'string' || typeof options.full === 'boolean')
        ? {
            ...(typeof options.venue === 'string' ? { venue: options.venue } : {}),
            ...(typeof options.full === 'boolean' ? { full: options.full } : {}),
          }
        : undefined;
    setSyncing(true);
    setError(null);
    try {
      const state = await syncPositionReview(safeOptions);
      applyState(state);
      const warning = typeof state.warning === 'string' ? state.warning.trim() : '';
      const scopeLabel = safeOptions?.venue
        ? venueLabel(safeOptions.venue)
        : safeOptions?.full
          ? '全量重拉'
          : '增量同步';
      if (warning) {
        setError(warning);
        toast.warning(
          `${scopeLabel}有提示，已保留 ${state.positions.length} 笔仓位。${warning}`,
          6000
        );
      } else {
        toast.success(`${scopeLabel}完成，共获取 ${state.positions.length} 笔仓位`);
      }
    } catch (cause) {
      const errMsg = cause instanceof Error ? cause.message : '同步失败';
      setError(errMsg);
      toast.error(errMsg);
    } finally {
      setSyncing(false);
    }
  }, [applyState]);

  const handleCacheAudit = useCallback(async () => {
    setAuditingCache(true);
    try {
      const report = await fetchVenueCacheAudit();
      if (report.inconsistentCount === 0 && !report.scanTruncated) {
        toast.success(
          `回退缓存只读审计通过，共 ${report.rangeCount} 条区间一致。未改库。`
        );
        return;
      }
      if (report.inconsistentCount === 0) {
        toast.warning(
          `本次只读审计完成 ${report.auditedRangeCount}/${report.rangeCount} 条区间，已达到扫描上限；已审计部分未发现不一致，未改库。`
        );
        return;
      }
      const sample = report.inconsistent
        .slice(0, 3)
        .map((item) => `${item.symbol} ${item.interval}: ${item.issues.join(',')}`)
        .join('；');
      toast.warning(
        `已审计 ${report.auditedRangeCount}/${report.rangeCount} 条区间，发现 ${report.inconsistentCount} 条不一致（只读，未修复）。${sample}`
      );
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '缓存审计失败');
    } finally {
      setAuditingCache(false);
    }
  }, []);

  const updateSelected = useCallback((next: ReviewPosition) => {
    setPositions((current) =>
      current.map((item) =>
        positionKey(item) === positionKey(next) ? { ...item, note: next.note } : item
      )
    );
  }, []);

  const updatePositionTags = useCallback((target: ReviewPosition, tagIds: number[]) => {
    setPositions((current) => current.map((item) =>
      positionKey(item) === positionKey(target) ? { ...item, tagIds } : item
    ));
  }, []);

  const handleTagDeleted = useCallback((deletedId: number) => {
    setTags((current) => current.filter((tag) => tag.id !== deletedId));
    setPositions((current) =>
      current.map((pos) => ({
        ...pos,
        tagIds: pos.tagIds.filter((id) => id !== deletedId),
      }))
    );
    if (tagFilter === String(deletedId)) {
      setTagFilter('all');
    }
  }, [tagFilter]);

  const handleTagCreated = useCallback((tag: PositionTag) => {
    setTags((current) =>
      current.some((item) => item.id === tag.id) ? current : [...current, tag]
    );
  }, []);

  const hasActiveFilters = Boolean(
    search.trim() ||
    dateRange !== '7d' ||
    symbolFilter !== 'all' ||
    venueFilter !== 'all' ||
    side !== 'all' ||
    status !== 'all' ||
    result !== 'all' ||
    tagFilter !== 'all' ||
    noNote ||
    hasNote ||
    noTag ||
    hasTag
  );

  const handleResetFilters = useCallback(() => {
    setSearch('');
    setDateRange('7d');
    setSymbolFilter('all');
    setVenueFilter('all');
    setSide('all');
    setStatus('all');
    setResult('all');
    setTagFilter('all');
    setNoNote(false);
    setHasNote(false);
    setNoTag(false);
    setHasTag(false);
  }, []);

  const handleOpenAccounts = useCallback(() => setShowAccounts(true), []);
  const handleCloseAccounts = useCallback(() => setShowAccounts(false), []);
  const handleToggleMoreFilters = useCallback(
    () => setShowMoreFilters((value) => !value),
    []
  );
  const handleToggleOtherPositions = useCallback(
    () => setShowOtherPositions((value) => !value),
    []
  );
  const handleNoteUpdated = useCallback((positionId: string, note: string) => {
    setPositions((current) =>
      current.map((item) =>
        matchesSelectedId(item, positionId)
          ? { ...item, note }
          : item
      )
    );
  }, []);

  const chartToolbarStart = useMemo(
    () => (
      <div className="bitlang-timeframes" role="group" aria-label="K线周期与时段">
        <button
          type="button"
          className={autoTimeframe ? 'active' : ''}
          onClick={() => {
            setAutoTimeframe(true);
            setFocusRevision((revision) => revision + 1);
          }}
          title="按持仓时长自动选择周期"
        >
          自动
        </button>
        {REVIEW_TIMEFRAMES.map((item) => (
          <button
            type="button"
            key={item}
            className={item === effectiveTimeframe ? 'active' : ''}
            onClick={() => {
              if (!autoTimeframe && item === timeframe) return;
              applyManualTimeframe(item);
            }}
          >
            {timeframeLabel(item)}
          </button>
        ))}
        <div className="tcw-toolbar-sep" />
        <TradingSessionControl value={sessionBands} onChange={setSessionBands} />
        <button
          type="button"
          className={showWeekendBands ? 'active' : ''}
          onClick={() => setShowWeekendBands((value) => !value)}
          title="美盘周末"
        >
          周末
        </button>
      </div>
    ),
    [
      applyManualTimeframe,
      autoTimeframe,
      effectiveTimeframe,
      sessionBands,
      showWeekendBands,
      timeframe,
    ]
  );

  if (recordLinkState) return recordLinkState;
  if (loading) {
    return (
      <div className="bitlang-state">
        <RefreshCw size={20} className="spin" />
        正在读取仓位复盘...
      </div>
    );
  }

  return (
    <div className={`bitlang-review-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {sidebarCollapsed && (
        <button
          type="button"
          className="bitlang-sidebar-toggle-btn bitlang-sidebar-expand-float"
          onClick={() => setSidebarCollapsed(false)}
          title="展开侧边栏 ([)"
        >
          <PanelLeftOpen size={15} />
        </button>
      )}
      <aside className="bitlang-sidebar">
        <div className="bitlang-sidebar-title">
          <div>
            <strong>仓位复盘</strong>
          </div>
          <div className="posrev-view-switch">
            <button
              type="button"
              className={viewMode === 'chart' ? 'active' : ''}
              onClick={() => setViewMode('chart')}
            >
              <BarChart2 size={13} />
              K 线
            </button>
            <button
              type="button"
              className={viewMode === 'dashboard' ? 'active' : ''}
              onClick={() => setViewMode('dashboard')}
            >
              <LayoutDashboard size={13} />
              看板
            </button>
            <button
              type="button"
              className="bitlang-sidebar-toggle-btn"
              onClick={() => setSidebarCollapsed(true)}
              title="折叠侧边栏 ([)"
            >
              <PanelLeftClose size={13} />
            </button>
          </div>
        </div>

        <PositionReviewToolbar
          syncing={syncing}
          configured={configured}
          syncedAt={syncedAt}
          isSyncStale={isSyncStale}
          error={error}
          onSync={handleSync}
          onManageAccounts={handleOpenAccounts}
          search={search}
          onSearchChange={setSearch}
          side={side}
          onSideChange={setSide}
          result={result}
          onResultChange={setResult}
          status={status}
          onStatusChange={setStatus}
          noNote={noNote}
          onNoNoteChange={setNoNote}
          hasNote={hasNote}
          onHasNoteChange={setHasNote}
          noTag={noTag}
          onNoTagChange={setNoTag}
          hasTag={hasTag}
          onHasTagChange={setHasTag}
          venueFilter={venueFilter}
          onVenueFilterChange={setVenueFilter}
          dateRange={dateRange}
          onDateRangeChange={setDateRange}
          symbolFilter={symbolFilter}
          onSymbolFilterChange={setSymbolFilter}
          symbolOptions={symbolOptions}
          sortField={sortField}
          onSortFieldChange={setSortField}
          descending={descending}
          onDescendingChange={setDescending}
          showMoreFilters={showMoreFilters}
          onToggleMoreFilters={handleToggleMoreFilters}
          tagFilter={tagFilter}
          onTagFilterChange={setTagFilter}
          tags={tags}
          hasActiveFilters={hasActiveFilters}
          onResetFilters={handleResetFilters}
        />

        {exnessImport?.warning && (
          <details className="posrev-import-warning">
            <summary>Exness 文件导入有提示 · 查看详情</summary>
            <p>{exnessImport.warning}</p>
          </details>
        )}

        <div className="bitlang-progress posrev-stats-bar">
          <div className="posrev-stat-item">
            <span>已平仓样本</span>
            <strong>{stats.closedCount} 笔</strong>
          </div>
          {stats.count !== stats.closedCount && (
            <div className="posrev-stat-item">
              <span>含持仓</span>
              <strong>{stats.count} 笔</strong>
            </div>
          )}
          {pnlByCurrency.map((group) => <div key={group.currency} className="posrev-stat-item" title={`已平仓利润累计；未提供净盈亏时使用已实现利润，不含当前持仓浮盈亏${group.currency === 'USDT' && filtered.some(isExnessUsdPosition) ? `；${EXNESS_USD_STATISTICS_HINT}` : ''}`}>
            <span>{group.currency === '未标注币种' ? '文件利润' : '总盈亏'}</span>
            <strong className={group.stats.totalPnl >= 0 ? 'profit' : 'loss'}>
              {group.stats.totalPnl >= 0 ? '+' : ''}{formatNumber(group.stats.totalPnl)} {group.currency}
            </strong>
          </div>)}
          <div className="posrev-stat-item">
            <span>胜率</span>
            <strong>{formatNumber(stats.winRate, 1)}%</strong>
          </div>
          {pnlByCurrency.map((group) => group.stats.profitFactor != null && (
            <div key={group.currency} className="posrev-stat-item" title="已平仓盈利总额 / 亏损总额">
              <span>盈亏比 {group.currency}</span>
              <strong>{formatNumber(group.stats.profitFactor, 2)}</strong>
            </div>
          ))}
          {pnlByCurrency.map((group) => group.stats.totalFee > 0 && (
            <div key={group.currency} className="posrev-stat-item" title="总手续费支出">
              <span>手续费 {group.currency}</span>
              <span>-{formatNumber(group.stats.totalFee, 2)}</span>
            </div>
          ))}
        </div>

        <div className="bitlang-trade-list" ref={listRef}>
          {pageRows.map((row, index) => {
            const prev = pageRows[index - 1];
            const showOpenHeader = row.openCount > 0 && index === 0;
            const showClosedHeader = !row.openCount && (!prev || prev.openCount > 0);
            return (
              <PositionReviewListItem
                key={row.key}
                row={row}
                isActive={row.key === selectedRow?.key}
                showOpenHeader={showOpenHeader}
                showClosedHeader={showClosedHeader}
                tags={tags}
                onSelect={handleSelectPosition}
              />
            );
          })}
        </div>

        <ReviewPagination
          page={safePage}
          pageCount={pageCount}
          zeroIndexed
          onPageChange={setPage}
        />
        <div className="posrev-shortcut-hint">
          <span>⌨️ ↑↓ / j k 切仓位 · 1-7 切周期</span>
        </div>
      </aside>

      <PositionAccountDrawer open={showAccounts} onClose={handleCloseAccounts}
        busy={savingVenue !== null || exnessConnecting || auditingCache || checkingFiles || syncing}>
        <div className="posrev-account-overview">
          <p>{syncedAt ? `上次同步 ${formatShanghaiTime(Date.parse(syncedAt))}` : '尚未同步账户'}</p>
          {isSyncStale && <p className="posrev-account-notice">上次同步超过24小时，建议手动同步最新仓位。</p>}
          {balanceTotal != null && <span>永续账户权益 · {formatNumber(balanceTotal)} USDT</span>}
          {cfdBalanceTotal != null && <span>Gate CFD 权益 · {formatNumber(cfdBalanceTotal)} USD</span>}
          {exnessBalance?.total != null && <span>Exness 权益 · {formatNumber(exnessBalance.total)} {exnessBalance.currency || '未标注币种'}</span>}
          {configured && (
            <div className="posrev-venue-sync-panel">
              <div className="posrev-venue-sync-actions">
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void handleSync()}
                >
                  <RefreshCw size={12} /> {syncing ? '同步中…' : '快速增量同步全部'}
                </button>
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void handleSync({ full: true })}
                  title="重拉各平台完整历史窗口（永续 90 天 / CFD 30 天）"
                >
                  全量重拉（90天）
                </button>
              </div>
              <div className="posrev-venue-sync-rows">
                {(['bitget', 'gate', 'gate-cfd', 'exness'] as PositionVenue[])
                  .filter((venue) => Boolean(venues[venue]))
                  .map((venue) => {
                    const last = syncedAtByVenue[venue];
                    return (
                      <div key={venue} className="posrev-venue-sync-row">
                        <span>
                          <strong>{venueLabel(venue)}</strong> ·{' '}
                          {last ? formatShanghaiTime(Date.parse(last)) : '未同步'}
                        </span>
                        <button
                          type="button"
                          disabled={syncing}
                          onClick={() => void handleSync({ venue })}
                        >
                          单所同步
                        </button>
                      </div>
                    );
                  })}
              </div>
            </div>
          )}
          <small title={EXNESS_USD_STATISTICS_HINT}>统计口径：Exness USD 与 USDT 按 1:1 合并。</small>
        </div>
        <details ref={exnessDetailsRef} className="posrev-account-section">
          <summary>Exness <span>{exnessMarket.configured ? '已配置' : '未连接'} · {positions.filter((item) => item.venue === 'exness').length} 笔交易</span></summary>
          {exnessMarket.configured && !exnessSyncSupported && <p className="posrev-account-notice">重启后端以启用 Exness 交易同步。</p>}
          {positions.some((item) => item.venue === 'exness' && !item.currency) && <p className="posrev-account-notice">历史文件金额保留原值，未标注币种的记录待 API 核对后才合并统计。</p>}
          <ExnessMarketConnectionPanel state={exnessMarket}
            onSavingChange={setExnessConnecting}
            onClose={() => { if (exnessDetailsRef.current) exnessDetailsRef.current.open = false; }}
            onConnected={(state) => {
              if (state.marketKey !== exnessMarket.marketKey) setExnessBalance(null);
              setExnessMarket(state);
              if (exnessSyncSupported) {
                setConfigured(true);
                setVenues((current) => ({ ...current, exness: true }));
              }
              setExnessMarketRevision((value) => value + 1);
              if (exnessDetailsRef.current) exnessDetailsRef.current.open = false;
            }} />
          {!exnessMarket.configured && (
            <details className="posrev-account-file-tools">
              <summary>本机 CSV 文件</summary>
              <p>未连接 API 时，可检查本机 Exness 导出文件。</p>
              <button type="button" disabled={checkingFiles} onClick={() => void handleCheckFiles()}>
                <RefreshCw size={12} />{checkingFiles ? '检查中' : '检查文件'}
              </button>
            </details>
          )}
          {exnessImport?.warning && <p className="posrev-account-notice">{exnessImport.warning}</p>}
        </details>
        <PositionReviewCredentialsModal isOpen={showAccounts} embedded
          venues={venues} savingVenue={savingVenue} auditingCache={auditingCache}
          onClose={handleCloseAccounts} onSaveCredentials={handleSaveCredentials} onAuditCache={handleCacheAudit} />
      </PositionAccountDrawer>

      {viewMode === 'dashboard' ? (
        <section className="bitlang-chart-workspace posrev-dashboard-pane">
          <PositionDashboardWorkspace
            themeMode={themeMode}
            positions={positions}
            tags={tags}
            configured={configured}
            balanceTotal={balanceTotal}
            cfdBalanceTotal={cfdBalanceTotal}
            exnessBalanceTotal={exnessBalance?.total}
            exnessBalanceCurrency={exnessBalance?.currency}
            syncing={syncing}
            onSync={handleSync}
            onNoteUpdated={handleNoteUpdated}
            onNavigateToPosition={openPositionOnChart}
          />
        </section>
      ) : (
      <section className="bitlang-chart-workspace posrev-chart-workspace">
        {selected && selectedRow ? (
          <>
            <header className="bitlang-chart-header">
              <div className="bitlang-chart-header-main">
                <div className="posrev-chart-title">
                  <h2>{selected.venue === 'exness' ? selected.unifiedSymbol : selected.chartSymbol}</h2>
                  <span className={`posrev-exchange-badge ${selected.venue}`}>
                    {venueLabel(selected.venue)}
                  </span>
                  <span className={`posrev-side-badge ${selected.side}`}>
                    {selected.side === 'long' ? '多' : '空'}
                    {selected.leverage ? ` ${Math.round(selected.leverage)}x` : ''}
                  </span>
                  {selectedRow.members.length > 1 && (
                    <span className="posrev-group-count">
                      {selectedRow.members.length} 笔合并{selectedRow.openCount > 0 && ` · ${selectedRow.openCount} 笔持仓中`}
                    </span>
                  )}
                  <strong
                    title={selected.venue === 'exness' && !selected.currency ? '历史文件金额，币种待 Exness API 核对' : undefined}
                    className={`posrev-header-pnl ${
                      selectedRow.pnl >= 0 ? 'profit' : 'loss'
                    }`}
                  >
                    {selected.venue === 'gate-cfd' && selected.netPnl == null
                      ? '—'
                      : `${selectedRow.pnl >= 0 ? '+' : ''}${formatNumber(selectedRow.pnl)}`} {positionCurrencyLabel(selected)}
                  </strong>
                  <span className="bitlang-header-divider" aria-hidden="true" />
                  <span className="bitlang-header-time">
                    {formatShanghaiTime(selectedRow.entryTimeMs)}
                    {selectedRow.exitTimeMs
                      ? ` 到 ${formatShanghaiTime(selectedRow.exitTimeMs)}`
                      : ' 持仓中'}
                    {` · 持仓时长 ${formatHoldingDuration(selectedRow.entryTimeMs, selectedRow.exitTimeMs)}`}
                  </span>
                </div>
              </div>
              <div className="bitlang-chart-header-end">
                <CopyRecordLink target={{ venue: selected.venue, positionId: selected.positionId }} />
                <button
                  type="button"
                  className={`posrev-detail-toggle ${showDetails ? 'active' : ''}`}
                  aria-expanded={showDetails}
                  onClick={() => setShowDetails((value) => !value)}
                >
                  <PanelRightOpen size={13} />
                  复盘详情
                </button>
              </div>
            </header>
            <PositionReviewChart
              key={selected.venue === 'exness' ? `${exnessMarket.marketKey}:${exnessMarketRevision}` : 'position-chart'}
              exnessMarketKey={selected.venue === 'exness' ? exnessMarket.marketKey : undefined}
              tagNames={selectedTagNames}
              position={selected}
              row={selectedRow}
              positions={positions}
              timeframe={effectiveTimeframe}
              themeMode={themeMode}
              focusRevision={focusRevision}
              sessionBands={sessionBands}
              showWeekendBands={showWeekendBands}
              showOtherPositions={showOtherPositions}
              onToggleOtherPositions={handleToggleOtherPositions}
              toolbarStart={chartToolbarStart}
            />
            {showDetails && (
              <aside className="posrev-detail-drawer" aria-label="仓位复盘详情">
                <header className="posrev-detail-drawer-header">
                  <div>
                    <strong>复盘详情</strong>
                    <span>{selected.chartSymbol}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="关闭复盘详情"
                    title="关闭"
                    onClick={() => setShowDetails(false)}
                  >
                    <X size={16} />
                  </button>
                </header>
                <div className="posrev-detail-drawer-body">
                  {selectedRow.members.length > 1 && (
                    <label className="posrev-group-member">
                      当前仓位（备注、标签和画线）
                      <select className="ui-select" value={positionKey(selected)} onChange={(event) => setSelectedId(event.target.value)}>
                        {selectedRow.members.map((item, index) => (
                          <option key={positionKey(item)} value={positionKey(item)}>
                            第 {index + 1} 笔 · {GROUP_ENTRY_TIME_FORMAT.format(item.entryTimeMs)} · {item.status === 'open' ? '持仓中' : '已平仓'}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <PositionReviewPanel
                    key={positionKey(selected)}
                    position={selected}
                    positions={positions}
                    tags={tags}
                    onChange={updateSelected}
                    onTagIdsChange={updatePositionTags}
                    onTagsCreated={handleTagCreated}
                    onTagDeleted={handleTagDeleted}
                  />
                </div>
              </aside>
            )}
          </>
        ) : (
          <div className="bitlang-state">
            {configured
              ? '没有符合筛选条件的仓位。'
              : <><span>连接账户后同步交易记录，或在账户管理中检查本机文件。</span>
                <button type="button" className="ui-btn" onClick={handleOpenAccounts}>账户管理</button></>}
          </div>
        )}
      </section>
      )}
    </div>
  );
}
