import { useEffect, useRef, useState } from 'react';
import { FileText } from 'lucide-react';
import type { BitlangTag } from '@/api/bitlang-review-api';
import {
  createBitlangTag,
  deleteBitlangTag,
  saveBitlangNote,
  saveBitlangTagMap,
} from '@/api/bitlang-review-api';
import { toast } from '@/ui/feedback/toast';
import { ReviewTagEditor } from '@/ui/ReviewTagEditor';
import { formatPrice, pricePrecision } from '@/chart/chart-price';
import {
  formatHoldingMinutes,
  formatNumber,
  formatPercent,
} from './bitlang-format';
import type { AnnotatedBitlangTrade } from './bitlang-types';

export function BitlangTradePanel({
  trade,
  tags,
  onChange,
  onTagsCreated,
  onTagDeleted,
}: {
  trade: AnnotatedBitlangTrade;
  tags: BitlangTag[];
  onChange: (trade: AnnotatedBitlangTrade) => void;
  onTagsCreated: (tag: BitlangTag) => void;
  onTagDeleted: (tagId: number) => void;
}) {
  const [note, setNote] = useState(trade.note);
  const [saving, setSaving] = useState(false);
  const tradeRef = useRef(trade);
  const noteSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingNoteSaveCountRef = useRef(0);
  const noteRevisionRef = useRef(0);
  tradeRef.current = trade;

  useEffect(() => {
    setNote(trade.note);
  }, [trade.note, trade.id]);

  const persistNote = (value: string): Promise<void> => {
    const target = tradeRef.current;
    if (value === target.note && pendingNoteSaveCountRef.current === 0) {
      return Promise.resolve();
    }
    pendingNoteSaveCountRef.current += 1;
    const revision = ++noteRevisionRef.current;
    setSaving(true);
    const request = noteSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        await saveBitlangNote({ tradeId: target.id, note: value });
        if (tradeRef.current.id !== target.id || revision !== noteRevisionRef.current) {
          return;
        }
        onChange({ ...tradeRef.current, note: value });
      })
      .catch((cause) => {
        toast.error(cause instanceof Error ? cause.message : '备注保存失败');
      })
      .finally(() => {
        pendingNoteSaveCountRef.current -= 1;
        if (pendingNoteSaveCountRef.current === 0) setSaving(false);
      });
    noteSaveQueueRef.current = request;
    return request;
  };

  const insertTemplate = (templateType: 'entry' | 'review') => {
    const snippet =
      templateType === 'entry'
        ? '【入场依据】\n- 形态/结构：\n- 关键位/流动性：\n\n【止损止盈】\n- 止损价：\n- 目标位：\n'
        : '【交易复盘】\n- 执行问题：\n- 情绪管理：\n\n【后续改进】\n- ';
    const nextNote = note ? `${note.trim()}\n\n${snippet}` : snippet;
    setNote(nextNote);
    void persistNote(nextNote);
  };

  const displayedPricePrecision = pricePrecision([
    trade.entryPrice,
    trade.exitPrice,
  ]);

  const metrics: Array<{
    label: string;
    value: string;
    isProfit?: boolean;
    isLoss?: boolean;
  }> = [
    {
      label: '方向 / 杠杆',
      value: `${trade.direction} · ${formatNumber(trade.leverage, 0)}x`,
    },
    {
      label: '持仓时长',
      value: formatHoldingMinutes(trade.holdingMinutes),
    },
    {
      label: '开仓均价',
      value: formatPrice(trade.entryPrice, displayedPricePrecision),
    },
    {
      label: '平仓均价',
      value: formatPrice(trade.exitPrice, displayedPricePrecision),
    },
    {
      label: '保证金',
      value: `${formatNumber(trade.margin)} USDT`,
    },
    {
      label: '持仓量',
      value: formatNumber(trade.size, 4),
    },
    {
      label: '收益 (USDT)',
      value: `${trade.profit >= 0 ? '+' : ''}${formatNumber(trade.profit)}`,
      isProfit: trade.profit > 0,
      isLoss: trade.profit < 0,
    },
    {
      label: '收益率',
      value: formatPercent(trade.returnRate),
      isProfit: trade.returnRate > 0,
      isLoss: trade.returnRate < 0,
    },
    {
      label: '手续费',
      value: `${formatNumber(trade.fee, 4)} USDT`,
    },
    {
      label: '振幅',
      value: formatPercent(trade.amplitude),
    },
  ];

  return (
    <div className="bitlang-review-panel posrev-panel">
      <div className="bitlang-metrics posrev-metrics-grid">
        {metrics.map((item) => (
          <div key={item.label}>
            <span>{item.label}</span>
            <strong className={item.isProfit ? 'profit' : item.isLoss ? 'loss' : ''}>
              {item.value}
            </strong>
          </div>
        ))}
      </div>

      {trade.sourceNote?.trim() ? (
        <div className="posrev-annotate bitlang-source-note-card">
          <label className="posrev-note-label">
            <span>交割单原始备注（只读）</span>
          </label>
          <p className="bitlang-source-note-body">{trade.sourceNote.trim()}</p>
        </div>
      ) : null}

      <div className="posrev-annotate">
        <div className="posrev-annotate-header">
          <label className="posrev-note-label">
            <span>个人复盘笔记 {saving ? '保存中' : ''}</span>
          </label>
          <div className="posrev-templates">
            <button
              type="button"
              className="posrev-template-btn"
              onClick={() => insertTemplate('entry')}
              title="插入入场依据与止损止盈模板"
            >
              <FileText size={11} /> + 入场依据
            </button>
            <button
              type="button"
              className="posrev-template-btn"
              onClick={() => insertTemplate('review')}
              title="插入交易反思与执行复盘模板"
            >
              <FileText size={11} /> + 交易反思
            </button>
          </div>
        </div>
        <textarea
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onBlur={() => {
            if (note !== trade.note) void persistNote(note);
          }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 's') {
              event.preventDefault();
              void persistNote(note);
            }
          }}
          placeholder="记录当时为什么开仓、哪里做错、执行是否到位（Ctrl+S 或失焦自动保存）"
        />
        <ReviewTagEditor
          storageKey="tiabtc-bitlang-tag-picker-v1"
          entityKey={trade.id}
          selectedTagIds={trade.tagIds}
          tags={tags}
          onSaveTagMap={(tagIds) => saveBitlangTagMap({ tradeId: trade.id, tagIds })}
          onCreateTag={(name) => createBitlangTag(name)}
          onDeleteTag={(tagId) => deleteBitlangTag(tagId)}
          onSelectionChange={(tagIds) => onChange({ ...tradeRef.current, tagIds })}
          onTagsCreated={onTagsCreated}
          onTagDeleted={onTagDeleted}
        />
      </div>
    </div>
  );
}
