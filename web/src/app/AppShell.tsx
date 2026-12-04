import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { ShortcutHelpModal } from '@/ui/feedback/ShortcutHelpModal';
import { SettingsModal } from '@/app/SettingsModal';
import { ReviewSessionWorkspace } from '@/features/review-workspace/ReviewSessionWorkspace';
import { CFD_SETUP_PARAMS, parseCfdSetupLink, readCfdSetupSearch } from '@/features/review-workspace/cfd-setup-link';
import { LearningWorkspace } from '@/features/learning/LearningWorkspace';
import { BitlangTradeWorkspace } from '@/features/bitlang/BitlangTradeWorkspace';
import { PositionReviewWorkspace } from '@/features/position-review/PositionReviewWorkspace';
import type { VideoItem } from '@/features/learning/learning-types';
import type { VideoReviewContext } from '@/domain/review-context';
import { parseVideoPublishedTimeMs } from '@/chart/chart-time';

type WorkspaceTab = 'learning' | 'review' | 'cfd' | 'bitlang' | 'positions';
export type ThemeMode = 'dark' | 'light';

const VIDEO_REVIEW_PARAMS = ['videoId', 'videoTitle', 'anchorTimeMs'];

function writeWorkspaceUrl(
  tab: WorkspaceTab,
  videoContext: VideoReviewContext | null,
  cfdSetupSearch = ''
) {
  const url = new URL(window.location.href);
  if (tab === 'learning') url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  url.searchParams.delete('view');
  for (const key of [...VIDEO_REVIEW_PARAMS, ...CFD_SETUP_PARAMS]) url.searchParams.delete(key);
  if (tab === 'review' && videoContext) {
    url.searchParams.set('videoId', videoContext.videoId);
    url.searchParams.set('videoTitle', videoContext.title);
    url.searchParams.set('symbol', videoContext.symbol);
    url.searchParams.set('anchorTimeMs', String(videoContext.anchorTimeMs));
  } else if (tab === 'cfd') {
    for (const [key, value] of new URLSearchParams(cfdSetupSearch)) url.searchParams.set(key, value);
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
  const [cfdSetupSearch, setCfdSetupSearch] = useState(() => readCfdSetupSearch(new URLSearchParams(window.location.search)));
  const [urlRevision, setUrlRevision] = useState(0);
  const cfdLink = useMemo(() => parseCfdSetupLink(new URLSearchParams(cfdSetupSearch)), [cfdSetupSearch]);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showHeaderIntro, setShowHeaderIntro] = useState(true);

  useEffect(() => {
    const handlePopState = () => {
      setActiveTab(initialWorkspaceTab());
      setVideoReviewContext(initialVideoReviewContext());
      setCfdSetupSearch(readCfdSetupSearch(new URLSearchParams(window.location.search)));
      setUrlRevision((revision) => revision + 1);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hasVideoParamsInCfd = activeTab === 'cfd' && VIDEO_REVIEW_PARAMS.some((key) => params.has(key));
    const hasSetupParamsInReview = activeTab === 'review' && CFD_SETUP_PARAMS.some((key) => key !== 'symbol' && params.has(key));
    if (hasVideoParamsInCfd || hasSetupParamsInReview) {
      writeWorkspaceUrl(activeTab, videoReviewContext, cfdSetupSearch);
    }
  }, [activeTab, videoReviewContext, cfdSetupSearch, urlRevision]);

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
      setVideoReviewContext(videoContext);
      setActiveTab(tab);
      writeWorkspaceUrl(tab, videoContext, cfdSetupSearch);
    },
    [cfdSetupSearch]
  );

  const clearCfdSetupLink = useCallback(() => {
    setCfdSetupSearch('');
    if (new URLSearchParams(window.location.search).get('tab') === 'cfd') writeWorkspaceUrl('cfd', null);
  }, []);

  const navigateToTab = useCallback(
    (tab: WorkspaceTab) => {
      navigateToWorkspace(tab, null);
    },
    [navigateToWorkspace]
  );

  const handleOpenVideoReview = (video: VideoItem) => {
    const anchorTimeMs = parseVideoPublishedTimeMs(video.date, video.time);
    navigateToWorkspace('review', {
      mode: 'video',
      videoId: video.videoId,
      title: video.title,
      symbol: 'BTCUSDT',
      anchorTimeMs,
    });
  };

  return (
    <div className="app-shell">
      <div className={`app-header-dock${showHeaderIntro ? ' is-intro' : ''}`}>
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
        {activeTab === 'learning' ? (
          <LearningWorkspace onOpenVideoReview={handleOpenVideoReview} />
        ) : activeTab === 'review' ? (
          <ReviewSessionWorkspace
            key={`review:${urlRevision}:${videoReviewContext?.videoId ?? 'market'}`}
            initialVideoContext={videoReviewContext}
            themeMode={themeMode}
          />
        ) : activeTab === 'cfd' ? (
          <ReviewSessionWorkspace key={`cfd:${urlRevision}`} market="cfd" themeMode={themeMode}
            cfdSetup={cfdLink.setup} cfdSetupWarning={cfdLink.warning}
            onClearCfdSetup={cfdSetupSearch ? clearCfdSetupLink : undefined} />
        ) : activeTab === 'positions' ? (
          <PositionReviewWorkspace themeMode={themeMode} />
        ) : (
          <BitlangTradeWorkspace themeMode={themeMode} />
        )}
      </main>

      <ShortcutHelpModal
        isOpen={showShortcuts}
        onClose={() => setShowShortcuts(false)}
      />
      <SettingsModal
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
      />
    </div>
  );
}
