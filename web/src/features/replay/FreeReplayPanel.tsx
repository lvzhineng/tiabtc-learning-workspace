import { memo, useLayoutEffect } from 'react';
import type { ReplayState } from './replay-state';
import { formatChartTickTime, formatChartTime } from '@/chart/chart-time';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { XCircle } from 'lucide-react';

interface FreeReplayPanelProps {
  compact?: boolean;
  replayState: ReplayState;
  visibleCandleTimeMs?: number;
  activeTimeframe: ReviewTimeframe;
  onStartFromCurrentPosition: () => void;
  onStopReplay: () => void;
  onNextBar: () => void;
  onPrevBar: () => void;
  onTogglePlay: () => void;
}

export const FreeReplayPanel = memo(function FreeReplayPanel({
  compact = false,
  replayState,
  visibleCandleTimeMs,
  activeTimeframe,
  onStartFromCurrentPosition,
  onStopReplay,
  onNextBar,
  onPrevBar,
  onTogglePlay,
}: FreeReplayPanelProps) {
  // Keyboard Shortcuts Listener
  // The first key after a chart load must see the cursor already on screen.
  useLayoutEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey ||
        document.querySelector('[aria-modal="true"], [data-sim-overlay].is-armed, [data-sim-price-axis-menu]')) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || target.closest('input, textarea, select, [role="menu"], [role="dialog"], [role="slider"], .review-archives[open]'))
      ) {
        return;
      }

      if (e.key === 'ArrowLeft') {
        if (replayState.status === 'idle') return;
        e.stopPropagation();
        e.preventDefault();
        onPrevBar();
      } else if (e.key === 'ArrowRight') {
        e.stopPropagation();
        e.preventDefault();
        if (replayState.status === 'idle') {
          onStartFromCurrentPosition();
        } else {
          onNextBar();
        }
      } else if (e.key === ' ') {
        if (replayState.status === 'idle' || target?.closest('button, summary')) return;
        e.stopPropagation();
        e.preventDefault();
        onTogglePlay();
      }
    };

    // Claim replay keys before the native chart uses them to pan.
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    replayState.status,
    onNextBar,
    onPrevBar,
    onStartFromCurrentPosition,
    onTogglePlay,
  ]);

  if (replayState.status === 'idle') {
    return null;
  }

  const modeLabel =
    replayState.status === 'playing'
      ? '播放中'
      : replayState.status === 'completed'
        ? '回放完结'
        : replayState.daySession
          ? '美股单日复盘'
          : '自由复盘';
  const cursorTimeMs =
    visibleCandleTimeMs !== undefined
      ? visibleCandleTimeMs
      : replayState.cursorTimeMs;
  const fullCursorText =
    visibleCandleTimeMs !== undefined
      ? `当前 K 线: ${formatChartTime(cursorTimeMs, activeTimeframe)}`
      : `揭示至: ${formatChartTime(cursorTimeMs, activeTimeframe)}`;
  const compactCursorText = formatChartTickTime(cursorTimeMs, activeTimeframe);
  const statusToneClass =
    replayState.status === 'playing'
      ? ' is-playing'
      : replayState.status === 'completed'
        ? ' is-completed'
        : '';

  return (
    <div className="free-replay-controls">
      <div
        className={`free-replay-status-pill${statusToneClass}`}
        role="status"
        aria-live="polite"
        title={`${modeLabel} · ${fullCursorText}（←/→ 步进，空格播放/暂停）`}
      >
        <span className="free-replay-status-dot" aria-hidden="true" />
        <span className="free-replay-mode">{modeLabel}</span>
        <span className="free-replay-cursor">{compact ? compactCursorText : fullCursorText}</span>
      </div>
      <button
        type="button"
        className="ui-btn tv-toolbar-btn free-replay-exit-inline"
        onClick={onStopReplay}
        title="退出自由回放"
        aria-label="退出回放"
      >
        <XCircle size={13} />
        <span>退出回放</span>
      </button>
    </div>
  );
});
