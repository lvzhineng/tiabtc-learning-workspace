import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewSession } from '@/api/review-session-api';
import type { VideoReviewContext } from '@/domain/review-context';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { timeframeMs } from '@/chart/chart-time';
import {
  readLocalUiState,
  writeLocalUiState,
} from '@/ui/persistence/local-ui-state';
import type { TradeSetupLink } from './trade-setup-link';
import {
  DEFAULT_REVIEW_VISIBLE_SPAN,
  MIN_REVIEW_TIMESTAMP_MS,
  REVIEW_LOCATION_STORAGE_KEY,
  REVIEW_UI_STORAGE_KEY,
  loadReviewUiPreferences,
  loadStoredReviewLocation,
  normalizeReviewVisibleSpan,
  saveStoredReviewLocation,
  type StoredFreeReplay,
  type StoredReviewLocation,
} from './review-ui-state';

export interface UseReviewLocationPersistenceParams {
  market: 'perpetual' | 'cfd';
  initialSession: ReviewSession | null;
  initialVideoContext?: VideoReviewContext | null;
  tradeSetup?: TradeSetupLink | null;
}

export function useReviewLocationPersistence({
  market,
  initialSession,
  initialVideoContext,
  tradeSetup,
}: UseReviewLocationPersistenceParams) {
  const isCfd = market === 'cfd';
  const [retiredGc] = useState(
    () => !isCfd && readLocalUiState(REVIEW_UI_STORAGE_KEY).symbol === 'GC'
  );
  const [initialLocation] = useState<StoredReviewLocation | null>(() =>
    initialSession
      ? {
          timeframe: initialSession.state.timeframe,
          timestampMs: initialSession.state.timestampMs,
          visibleSpan: initialSession.state.visibleSpan,
          replay: initialSession.state.replay,
        }
      : tradeSetup
        ? {
            timeframe: tradeSetup.timeframe,
            timestampMs: tradeSetup.entryTimeMs,
            visibleSpan: 80,
            replay: tradeSetup.mode === 'full' ? null : {
              startTimeMs: Math.max(
                MIN_REVIEW_TIMESTAMP_MS,
                tradeSetup.entryTimeMs - 6 * timeframeMs('60')
              ),
              cursorTimeMs: tradeSetup.entryTimeMs,
              speed: 1,
            },
          }
        : loadStoredReviewLocation(market)
  );
  const [initialUiPreferences] = useState(() => ({
    ...loadReviewUiPreferences(market),
    ...initialSession?.state,
  }));

  useEffect(() => {
    if (retiredGc) writeLocalUiState(REVIEW_LOCATION_STORAGE_KEY, {});
  }, [retiredGc]);

  const restoredTimestampMs = initialSession
    ? initialSession.state.timestampMs
    : initialVideoContext
      ? null
      : initialLocation?.timestampMs ?? null;
  const restoredFreeReplay = initialSession
    ? initialSession.state.replay
    : initialVideoContext
      ? null
      : initialLocation?.replay ?? null;
  const restoredFocusTimeMs =
    tradeSetup?.entryTimeMs ??
    (restoredFreeReplay && initialLocation
      ? restoredFreeReplay.cursorTimeMs -
        (initialSession ? 1 : timeframeMs(initialLocation.timeframe))
      : restoredTimestampMs);

  const [activeSymbol, setActiveSymbol] = useState<string>(
    tradeSetup?.symbol ?? initialVideoContext?.symbol ?? initialUiPreferences.symbol
  );
  const [activeTimeframe, setActiveTimeframe] = useState<ReviewTimeframe>(
    initialLocation?.timeframe || '60'
  );
  const [isLogScale, setIsLogScale] = useState<boolean>(
    initialUiPreferences.isLogScale
  );
  const [sessionBands, setSessionBands] = useState(
    initialUiPreferences.sessionBands
  );
  const [showWeekendBands, setShowWeekendBands] = useState(
    initialUiPreferences.showWeekendBands
  );
  const [preferredCfdSource, setPreferredCfdSource] = useState<'auto' | 'gate' | 'exness'>(() => {
    if (!isCfd) return 'auto';
    const saved = readLocalUiState('tiabtc-cfd-ui-v1').preferredSource;
    return saved === 'exness' || saved === 'gate' ? saved : 'auto';
  });
  const [showBarCount, setShowBarCount] = useState(
    initialUiPreferences.showBarCount
  );

  const lastPositionTimeMsRef = useRef<number | null>(restoredTimestampMs);
  const lastVisibleSpanRef = useRef(
    initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN
  );
  const pendingLocationRef = useRef<StoredReviewLocation | null>(null);
  const persistLocationTimerRef = useRef<number | null>(null);
  const replayMemoryRef = useRef<StoredFreeReplay | null>(restoredFreeReplay);
  const [archiveViewport, setArchiveViewport] = useState(() => ({
    timestampMs: restoredTimestampMs ?? Date.now(),
    visibleSpan: initialLocation?.visibleSpan ?? DEFAULT_REVIEW_VISIBLE_SPAN,
  }));
  const viewportTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (viewportTimerRef.current !== null) {
        window.clearTimeout(viewportTimerRef.current);
      }
    },
    [activeSymbol, activeTimeframe]
  );

  const flushStoredReviewLocation = useCallback(() => {
    if (persistLocationTimerRef.current !== null) {
      window.clearTimeout(persistLocationTimerRef.current);
      persistLocationTimerRef.current = null;
    }
    if (pendingLocationRef.current) {
      saveStoredReviewLocation(pendingLocationRef.current, market);
      pendingLocationRef.current = null;
    }
  }, [market]);

  const scheduleStoredReviewLocation = useCallback(
    (
      timeframe: ReviewTimeframe,
      timestampMs: number,
      visibleSpan = lastVisibleSpanRef.current,
      replay = replayMemoryRef.current
    ) => {
      if (tradeSetup || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
      const normalizedVisibleSpan = normalizeReviewVisibleSpan(visibleSpan);
      lastVisibleSpanRef.current = normalizedVisibleSpan;
      pendingLocationRef.current = {
        timeframe,
        timestampMs: Math.round(timestampMs),
        visibleSpan: normalizedVisibleSpan,
        replay,
      };
      if (persistLocationTimerRef.current !== null) return;
      persistLocationTimerRef.current = window.setTimeout(
        flushStoredReviewLocation,
        250
      );
    },
    [tradeSetup, flushStoredReviewLocation]
  );

  useEffect(() => {
    window.addEventListener('pagehide', flushStoredReviewLocation);
    return () => {
      window.removeEventListener('pagehide', flushStoredReviewLocation);
      flushStoredReviewLocation();
    };
  }, [flushStoredReviewLocation]);

  useEffect(() => {
    writeLocalUiState(isCfd ? 'tiabtc-cfd-ui-v1' : REVIEW_UI_STORAGE_KEY, {
      symbol:
        initialVideoContext || tradeSetup
          ? initialUiPreferences.symbol
          : activeSymbol,
      isLogScale,
      sessionBands,
      showWeekendBands,
      showEma20: initialUiPreferences.showEma20,
      showBarCount,
      ...(isCfd ? { preferredSource: preferredCfdSource } : {}),
    });
  }, [
    activeSymbol,
    tradeSetup,
    initialUiPreferences.symbol,
    initialUiPreferences.showEma20,
    initialVideoContext,
    isLogScale,
    sessionBands,
    showWeekendBands,
    showBarCount,
    preferredCfdSource,
    isCfd,
  ]);

  const handleViewportAnchorChange = useCallback(
    (timestampMs: number, visibleSpan: number) => {
      lastPositionTimeMsRef.current = timestampMs;
      // Keep navigation synchronous, but only serialize the archive once a
      // drag settles instead of re-rendering the workspace on every frame.
      if (viewportTimerRef.current !== null) {
        window.clearTimeout(viewportTimerRef.current);
      }
      viewportTimerRef.current = window.setTimeout(() => {
        viewportTimerRef.current = null;
        setArchiveViewport({
          timestampMs,
          visibleSpan: normalizeReviewVisibleSpan(visibleSpan),
        });
      }, 100);
      scheduleStoredReviewLocation(activeTimeframe, timestampMs, visibleSpan);
    },
    [activeTimeframe, scheduleStoredReviewLocation]
  );

  return {
    initialLocation,
    restoredFreeReplay,
    restoredFocusTimeMs,
    activeSymbol,
    setActiveSymbol,
    activeTimeframe,
    setActiveTimeframe,
    isLogScale,
    setIsLogScale,
    sessionBands,
    setSessionBands,
    showWeekendBands,
    setShowWeekendBands,
    showBarCount,
    setShowBarCount,
    preferredCfdSource,
    setPreferredCfdSource,
    lastPositionTimeMsRef,
    lastVisibleSpanRef,
    replayMemoryRef,
    archiveViewport,
    scheduleStoredReviewLocation,
    handleViewportAnchorChange,
  };
}
