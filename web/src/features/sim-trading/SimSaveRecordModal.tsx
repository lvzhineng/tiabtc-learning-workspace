import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, BookmarkCheck, X } from 'lucide-react';
import type {
  SimAccountMetrics,
  SimSaveMode,
  SimStateResponse,
} from './sim-types';

interface SimSaveRecordModalProps {
  isOpen: boolean;
  onClose: () => void;
  symbol: string;
  state: SimStateResponse;
  metrics: SimAccountMetrics;
  busy: boolean;
  onSave: (payload: {
    title: string;
    summaryNote: string;
    saveMode: SimSaveMode;
    closeOpenPositions: boolean;
  }) => Promise<void>;
}

function formatBeijingDate(tsMs: number): string {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(tsMs));
    const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  } catch {
    return new Date(tsMs).toISOString().slice(0, 10);
  }
}

function formatU(value: number, signed = false): string {
  if (!Number.isFinite(value)) return '0.00';
  const sign = signed && value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function SimSaveRecordModal({
  isOpen,
  onClose,
  symbol,
  state,
  metrics,
  busy,
  onSave,
}: SimSaveRecordModalProps) {
  const defaultTitle = useMemo(() => {
    const dateStr = formatBeijingDate(Date.now());
    const pnlSign = metrics.totalPnl >= 0 ? '+' : '';
    const pnlText = metrics.totalPnl.toFixed(0);
    return `${symbol} · ${dateStr} (${pnlSign}${pnlText} U)`;
  }, [symbol, metrics.totalPnl]);

  const [title, setTitle] = useState(defaultTitle);
  const [summaryNote, setSummaryNote] = useState('');
  const [saveMode, setSaveMode] = useState<SimSaveMode>('archive_reset');
  const [closeOpenPositions, setCloseOpenPositions] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  const submittingRef = useRef(submitting);
  closeRef.current = onClose;
  submittingRef.current = submitting;
  const defaultTitleRef = useRef(defaultTitle);
  defaultTitleRef.current = defaultTitle;
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!justOpened) return;
    setTitle(defaultTitleRef.current);
    setSummaryNote('');
    setSaveMode('archive_reset');
    setCloseOpenPositions(true);
    setSubmitting(false);
  }, [isOpen]);

  // Apply inert to background & trap focus while modal is open
  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const background = document.querySelector('.app-shell');
    background?.setAttribute('inert', '');

    const focusTimer = window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 30);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!submittingRef.current) closeRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const focusable = Array.from(
          modalRef.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          ) || []
        );
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown, true);
      background?.removeAttribute('inert');
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const openCount = state.openPositions.length;
  const pendingCount = state.pendingOrders.length;
  const hasUnsettled = openCount > 0 || pendingCount > 0;
  const blockedByUnsettled =
    saveMode === 'archive_reset' && hasUnsettled && !closeOpenPositions;
  const trimmedTitle = title.trim();
  const canSubmit =
    !busy && !submitting && trimmedTitle.length > 0 && !blockedByUnsettled && !metrics.unpricedSymbols.length;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await onSave({
        title: trimmedTitle,
        summaryNote: summaryNote.trim(),
        saveMode,
        closeOpenPositions,
      });
      onClose();
    } catch {
      // Error toast is already surfaced by useSimTrading
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="sim-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sim-save-record-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div ref={modalRef} className="sim-modal">
        <header className="sim-modal-header">
          <div className="sim-modal-title">
            <BookmarkCheck size={17} color="var(--accent-blue)" />
            <h3 id="sim-save-record-title">保存模拟交易记录</h3>
          </div>
          <button
            type="button"
            className="sim-icon-btn"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
            title="关闭"
          >
            <X size={15} />
          </button>
        </header>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="sim-modal-body">
            {!!metrics.unpricedSymbols.length && (
              <div className="sim-modal-warning" role="alert">
                缺少 {metrics.unpricedSymbols.join('、')} 的报价，净值暂未包含这些持仓的浮动盈亏。请先打开对应品种回放再保存。
              </div>
            )}
            <div className="sim-modal-preview-grid">
              <div className="sim-modal-preview-item">
                <span>当前净值</span>
                <strong className="sim-mono">{formatU(metrics.equity)} U</strong>
              </div>
              <div className="sim-modal-preview-item">
                <span>总盈亏</span>
                <strong
                  className={`sim-mono ${
                    metrics.totalPnl > 0
                      ? 'sim-pos'
                      : metrics.totalPnl < 0
                        ? 'sim-neg'
                        : ''
                  }`}
                >
                  {formatU(metrics.totalPnl, true)} U
                </strong>
              </div>
              <div className="sim-modal-preview-item">
                <span>收益率</span>
                <strong
                  className={`sim-mono ${
                    metrics.returnPct > 0
                      ? 'sim-pos'
                      : metrics.returnPct < 0
                        ? 'sim-neg'
                        : ''
                  }`}
                >
                  {metrics.returnPct > 0 ? '+' : ''}
                  {metrics.returnPct.toFixed(2)}%
                </strong>
              </div>
              <div className="sim-modal-preview-item">
                <span>已平仓 / 胜率</span>
                <strong className="sim-mono">
                  {metrics.tradeCount} 笔 · {metrics.winRatePct.toFixed(0)}%
                </strong>
              </div>
            </div>

            <label className="sim-modal-field">
              <span>记录标题</span>
              <input
                ref={titleInputRef}
                type="text"
                className="ui-input"
                value={title}
                maxLength={120}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：BTCUSDT 突破回测 · 2026-04"
                required
              />
            </label>

            <label className="sim-modal-field">
              <span>复盘总结（可选）</span>
              <textarea
                className="sim-modal-textarea"
                value={summaryNote}
                maxLength={2000}
                onChange={(e) => setSummaryNote(e.target.value)}
                placeholder="记录本轮模拟的执行质量、入场逻辑、止损纪律或改进点..."
              />
            </label>

            <div className="sim-modal-field">
              <span>保存模式</span>
              <div className="sim-mode-options" role="radiogroup" aria-label="保存模式">
                <label
                  className={`sim-mode-option${
                    saveMode === 'archive_reset' ? ' is-selected' : ''
                  }`}
                >
                  <input
                    type="radio"
                    name="sim-save-mode"
                    value="archive_reset"
                    checked={saveMode === 'archive_reset'}
                    onChange={() => setSaveMode('archive_reset')}
                  />
                  <div className="sim-mode-option-text">
                    <strong>保存记录并重置为 10,000 U（开始新一轮）</strong>
                    <small>
                      归档本轮全部交割与资金曲线，账户清空并恢复至 10,000 U 初始资金。
                    </small>
                  </div>
                </label>

                <label
                  className={`sim-mode-option${
                    saveMode === 'snapshot' ? ' is-selected' : ''
                  }`}
                >
                  <input
                    type="radio"
                    name="sim-save-mode"
                    value="snapshot"
                    checked={saveMode === 'snapshot'}
                    onChange={() => setSaveMode('snapshot')}
                  />
                  <div className="sim-mode-option-text">
                    <strong>仅保存阶段快照，继续当前账户</strong>
                    <small>
                      保存当前已平仓记录与资金曲线快照，不清空现有持仓、挂单与余额。
                    </small>
                  </div>
                </label>
              </div>
            </div>

            {saveMode === 'archive_reset' && hasUnsettled && (
              <div className="sim-modal-warning" role="alert">
                <div className="sim-modal-warning-head">
                  <AlertTriangle size={14} />
                  <span>
                    当前仍有{' '}
                    {[
                      openCount > 0 ? `${openCount} 笔未平持仓` : null,
                      pendingCount > 0 ? `${pendingCount} 笔挂单` : null,
                    ]
                      .filter(Boolean)
                      .join('、')}
                  </span>
                </div>
                <label className="sim-modal-checkbox">
                  <input
                    type="checkbox"
                    checked={closeOpenPositions}
                    onChange={(e) => setCloseOpenPositions(e.target.checked)}
                  />
                  <span>按各品种最后一次回放报价自动平仓并撤单后保存</span>
                </label>
                {!closeOpenPositions && (
                  <small className="sim-neg">
                    归档重置需要先平仓并撤单，请勾选上方选项或改用「仅保存阶段快照」。
                  </small>
                )}
              </div>
            )}
          </div>

          <footer className="sim-modal-footer">
            <button
              type="button"
              className="ui-btn"
              onClick={onClose}
              disabled={submitting}
            >
              取消
            </button>
            <button
              type="submit"
              className="ui-btn ui-btn-primary"
              disabled={!canSubmit}
            >
              {submitting
                ? '保存中…'
                : saveMode === 'archive_reset'
                  ? '保存并重置账户'
                  : '保存阶段快照'}
            </button>
          </footer>
        </form>
      </div>
    </div>,
    document.body
  );
}
