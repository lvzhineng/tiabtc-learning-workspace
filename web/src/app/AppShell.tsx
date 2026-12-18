import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { fetchSymbols, fetchChartConfig } from '@/api/market-api';
import {
  Activity,
  RefreshCw,
  BookOpen,
  BarChart2,
  ListChecks,
  Moon,
  Sun,
  Tags,
  Globe2,
  Keyboard,
  Settings,
} from 'lucide-react';
import { readLocalUiState, storedBoolean, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import { ShortcutHelpModal } from '@/ui/feedback/ShortcutHelpModal';
import { SettingsModal } from '@/app/SettingsModal';
import { TRADE_SETUP_PARAMS, parseTradeSetupLink, readTradeSetupSearch } from '@/features/review-workspace/trade-setup-link';
import type { VideoItem } from '@/features/learning/learning-types';
import type { VideoReviewContext } from '@/domain/review-context';
import { parseVideoPublishedTimeMs } from '@/chart/chart-time';

type WorkspaceTab = 'learning' | 'review' | 'cfd' | 'bitlang' | 'positions';
export type ThemeMode = 'dark' | 'light';

const VIDEO_REVIEW_PARAMS = ['videoId', 'videoTitle', 'anchorTimeMs'];

// Each workspace lives in its own chunk so the initial shell only downloads the
// active workspace. Named exports are mapped to the default shape lazy expects.
const ReviewSessionWorkspace = memo(
  lazy(() =>
    import('@/features/review-workspace/ReviewSessionWorkspace').then((module) => ({
      default: module.ReviewSessionWorkspace,
    }))
  )
);
const LearningWorkspace = memo(
  lazy(() =>
    import('@/features/learning/LearningWorkspace').then((module) => ({
      default: module.LearningWorkspace,
    }))
  )
);
const BitlangTradeWorkspace = memo(
  lazy(() =>
    import('@/features/bitlang/BitlangTradeWorkspace').then((module) => ({
      default: module.BitlangTradeWorkspace,
    }))
  )
);
const PositionReviewWorkspace = memo(
  lazy(() =>
    import('@/features/position-review/PositionReviewWorkspace').then((module) => ({
      default: module.PositionReviewWorkspace,
    }))
  )
);

const WORKSPACE_LOADING_LABEL: Record<WorkspaceTab, string> = {
  learning: '正在读取视频清单数据...',
  review: '正在打开行情复盘...',
  cfd: '正在打开全球市场...',
  bitlang: '正在读取 bit浪浪交割单...',
  positions: '正在读取仓位复盘...',
};

function WorkspaceLoadingFallback({ label }: { label: string }) {
  return (
    <div className="app-workspace-loading" role="status" aria-live="polite">
      <RefreshCw size={20} className="spin" />
      <span>{label}</span>
    </div>
  );
}

function writeWorkspaceUrl(
  tab: WorkspaceTab,
  videoContext: VideoReviewContext | null,
  tradeSetupSearch = ''
) {
  const url = new URL(window.location.href);
  if (tab === 'learning') url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  url.searchParams.delete('view');
  for (const key of [...VIDEO_REVIEW_PARAMS, ...TRADE_SETUP_PARAMS]) url.searchParams.delete(key);
  if (tab === 'review' && videoContext) {
    url.searchParams.set('videoId', videoContext.videoId);
    url.searchParams.set('videoTitle', videoContext.title);
    url.searchParams.set('symbol', videoContext.symbol);
    url.searchParams.set('anchorTimeMs', String(videoContext.anchorTimeMs));
  } else {
    const setupParams = new URLSearchParams(tradeSetupSearch);
    if (setupParams.get('tab') === tab) {
      for (const [key, value] of setupParams) url.searchParams.set(key, value);
    }
  }
  window.history.replaceState(null, '', url);
}

function initialWorkspaceTab(): WorkspaceTab {
  const tab = new URLSearchParams(window.location.search).get('tab');
  if (tab === 'dashboard') return 'positions';
  return tab === 'review' || tab === 'cfd' || tab === 'bitlang' || tab === 'positions' ? tab : 'learning';
}

function initialVideoReviewContext(): VideoReviewContext | null {
  const params = new URLSearchParams(window.location.search);
  const videoId = params.get('videoId');
  const title = params.get('videoTitle');
  const symbol = params.get('symbol');
  const anchorTimeMs = Number(params.get('anchorTimeMs'));
  if (
    params.get('tab') !== 'review' ||
    !videoId ||
    !title ||
    !symbol ||
    !Number.isFinite(anchorTimeMs) ||
    anchorTimeMs <= 0
  ) {
    return null;
  }
  return { mode: 'video', videoId, title, symbol, anchorTimeMs };
}

function initialTradeSetupSearch(): string {
  return initialVideoReviewContext() ? '' : readTradeSetupSearch(new URLSearchParams(window.location.search));
}

function initialThemeMode(): ThemeMode {
  try {
    const savedTheme =
      window.localStorage.getItem('tiabtc-theme-mode') ||
      window.localStorage.getItem('bitlang-theme-mode');
    return savedTheme === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function AppShell() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>(
    initialWorkspaceTab
  );
  const [offlineMode, setOfflineMode] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(initialThemeMode);

  const [videoReviewContext, setVideoReviewContext] =
    useState<VideoReviewContext | null>(initialVideoReviewContext);
  const [tradeSetupSearch, setTradeSetupSearch] = useState(initialTradeSetupSearch);
  const [urlRevision, setUrlRevision] = useState(0);
  const tradeLink = useMemo(() => {
    const params = new URLSearchParams(tradeSetupSearch);
    return { tab: params.get('tab'), ...parseTradeSetupLink(params) };
  }, [tradeSetupSearch]);
  const activeTradeLink = tradeLink.tab === activeTab && !videoReviewContext ? tradeLink : null;
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHeaderIntro, setShowHeaderIntro] = useState(true);
  const [pinnedHeader, setPinnedHeader] = useState<boolean>(() =>
    storedBoolean(readLocalUiState('tiabtc-shell-prefs').pinnedHeader, false)
  );

  const handleTogglePinnedHeader = useCallback((pinned: boolean) => {
    setPinnedHeader(pinned);
    writeLocalUiState('tiabtc-shell-prefs', { pinnedHeader: pinned });
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setActiveTab(initialWorkspaceTab());
      setVideoReviewContext(initialVideoReviewContext());
      setTradeSetupSearch(initialTradeSetupSearch());
      setUrlRevision((revision) => revision + 1);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hasVideoParamsInCfd = activeTab === 'cfd' && VIDEO_REVIEW_PARAMS.some((key) => params.has(key));
    const hasSetupParamsInVideo = videoReviewContext && TRADE_SETUP_PARAMS.some((key) => key !== 'symbol' && params.has(key));
    if (hasVideoParamsInCfd || hasSetupParamsInVideo) {
      writeWorkspaceUrl(activeTab, videoReviewContext, tradeSetupSearch);
    }
  }, [activeTab, videoReviewContext, tradeSetupSearch, urlRevision]);

  useEffect(() => {
    const timer = window.setTimeout(() => setShowHeaderIntro(false), 1500);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName.toUpperCase())
        ) {
          return;
        }
        e.preventDefault();
        setShowShortcuts((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const checkConnection = async () => {
    setLoading(true);
    setError(null);
    try {
      const [, config] = await Promise.all([
        fetchSymbols(),
        fetchChartConfig(),
      ]);
      setOfflineMode(config.offlineMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : '与后端通讯失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    checkConnection();
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    document.body.dataset.theme = themeMode;
    try {
      window.localStorage.setItem('tiabtc-theme-mode', themeMode);
    } catch {
      // The theme still applies when storage is unavailable.
    }
  }, [themeMode]);

  const navigateToWorkspace = useCallback(
    (tab: WorkspaceTab, videoContext: VideoReviewContext | null = null) => {
      if (videoContext && tradeLink.tab === 'review') setTradeSetupSearch('');
      setVideoReviewContext(videoContext);
      setActiveTab(tab);
      writeWorkspaceUrl(tab, videoContext, tradeSetupSearch);
    },
    [tradeLink.tab, tradeSetupSearch]
  );

  const clearTradeSetupLink = useCallback(() => {
    const tab = new URLSearchParams(window.location.search).get('tab');
    if (tab !== activeTab || (tab !== 'review' && tab !== 'cfd')) return;
    setTradeSetupSearch('');
    writeWorkspaceUrl(tab, null);
  }, [activeTab]);

  const navigateToTab = useCallback(
    (tab: WorkspaceTab) => {
      navigateToWorkspace(tab, null);
    },
    [navigateToWorkspace]
  );

  const handleOpenVideoReview = useCallback((video: VideoItem) => {
    const anchorTimeMs = parseVideoPublishedTimeMs(video.date, video.time);
    navigateToWorkspace('review', {
      mode: 'video',
      videoId: video.videoId,
      title: video.title,
      symbol: 'BTCUSDT',
      anchorTimeMs,
    });
  }, [navigateToWorkspace]);

  return (
    <div className="app-shell">
      <div className={`app-header-dock${showHeaderIntro ? ' is-intro' : ''}${pinnedHeader ? ' is-pinned' : ''}`}>
        <button
          type="button"
          className="app-header-reveal"
          aria-label="显示顶部导航"
          title="移到顶部显示导航"
        />
      <header className="app-header">
        <div className="app-title">
          <span className="app-title-mark" aria-hidden="true">
            <Activity size={15} strokeWidth={2.4} />
          </span>
          <span className="app-title-text">
            观烛复盘
          </span>
        </div>

        <nav className="app-nav" aria-label="工作台导航">
          <button
            type="button"
            className={`app-nav-btn ${activeTab === 'learning' ? 'active' : ''}`}
            onClick={() => navigateToTab('learning')}
          >
            <BookOpen size={14} />
            <span>顺序学习</span>
          </button>

          <button
            type="button"
            className={`app-nav-btn ${activeTab === 'review' ? 'active' : ''}`}
            onClick={() => navigateToTab('review')}
          >
            <BarChart2 size={14} />
            <span>行情复盘</span>
          </button>

          <button
            type="button"
            className={`app-nav-btn ${activeTab === 'cfd' ? 'active' : ''}`}
            onClick={() => navigateToTab('cfd')}
            aria-label="全球市场"
            title="全球市场 · 黄金、白银、纳斯达克100、标普500、日经225"
          >
            <Globe2 size={14} />
            <span>全球市场</span>
          </button>

          <button
            type="button"
            className={`app-nav-btn ${activeTab === 'bitlang' ? 'active' : ''}`}
            onClick={() => navigateToTab('bitlang')}
          >
            <ListChecks size={14} />
            <span>bit浪浪实盘分析</span>
          </button>
          <button
            type="button"
            className={`app-nav-btn ${activeTab === 'positions' ? 'active' : ''}`}
            onClick={() => navigateToTab('positions')}
          >
            <Tags size={14} />
            <span>仓位复盘</span>
          </button>
        </nav>

        <div className="app-header-actions">
          <div className="app-status-badge">
            <span
              className={`app-status-dot ${
                error ? 'error' : offlineMode ? 'offline' : ''
              }`}
            />
            <span className="app-status-text">
              {loading
                ? '连接中...'
                : error
                ? '后端通信异常'
                : offlineMode
                ? '离线缓存模式'
                : activeTab === 'cfd' ? 'Gate CFD 在线服务' : 'Bybit 在线服务'}
            </span>
            <button
              type="button"
              className="app-status-refresh"
              onClick={checkConnection}
              title="刷新连接"
              aria-label="刷新连接"
            >
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
            </button>
          </div>
          <div className="app-tool-group">
            <button
              type="button"
              className="app-icon-btn"
              onClick={() => setShowSettings(true)}
              title="设置"
              aria-label="设置"
            >
              <Settings size={15} />
            </button>
            <button
              type="button"
              className="app-icon-btn"
              onClick={() => setShowShortcuts(true)}
              title="快捷键速查指南 (?)"
              aria-label="快捷键速查指南"
            >
              <Keyboard size={15} />
            </button>
            <button
              type="button"
              className="app-icon-btn"
              onClick={() =>
                setThemeMode((current) =>
                  current === 'dark' ? 'light' : 'dark'
                )
              }
              title={themeMode === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
              aria-label={
                themeMode === 'dark' ? '切换到亮色主题' : '切换到暗色主题'
              }
            >
              {themeMode === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
      </header>
      </div>

      <main className="app-body">
        <Suspense fallback={<WorkspaceLoadingFallback label={WORKSPACE_LOADING_LABEL[activeTab]} />}>
          {activeTab === 'learning' ? (
            <LearningWorkspace onOpenVideoReview={handleOpenVideoReview} />
          ) : activeTab === 'review' ? (
            <ReviewSessionWorkspace
              key={`review:${urlRevision}:${videoReviewContext?.videoId ?? 'market'}`}
              initialVideoContext={videoReviewContext}
              themeMode={themeMode}
              tradeSetup={activeTradeLink?.setup}
              tradeSetupWarning={activeTradeLink?.warning}
              onClearTradeSetup={activeTradeLink ? clearTradeSetupLink : undefined}
            />
          ) : activeTab === 'cfd' ? (
            <ReviewSessionWorkspace key={`cfd:${urlRevision}`} market="cfd" themeMode={themeMode}
              tradeSetup={activeTradeLink?.setup} tradeSetupWarning={activeTradeLink?.warning}
              onClearTradeSetup={activeTradeLink ? clearTradeSetupLink : undefined} />
          ) : activeTab === 'positions' ? (
            <PositionReviewWorkspace themeMode={themeMode} />
          ) : (
            <BitlangTradeWorkspace themeMode={themeMode} />
          )}
        </Suspense>
      </main>

      <ShortcutHelpModal
        isOpen={showShortcuts}
        onClose={() => setShowShortcuts(false)}
      />
      <SettingsModal
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        pinnedHeader={pinnedHeader}
        onTogglePinnedHeader={handleTogglePinnedHeader}
      />
    </div>
  );
}
