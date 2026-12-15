import { memo } from 'react';
import type { BitlangTag } from '@/api/bitlang-review-api';
import {
  bybitSymbol,
  formatHoldingMinutes,
  formatNumber,
  formatPercent,
  formatTradeTime,
} from './bitlang-format';
import type { AnnotatedBitlangTrade } from './bitlang-types';

interface BitlangTradeListItemProps {
  trade: AnnotatedBitlangTrade;
  isActive: boolean;
  tags: BitlangTag[];
  onSelect: (tradeId: string) => void;
}

// Memoized row keeps the 100-row page from re-rendering when only the selected
// trade, chart, or drawer state changes.
export const BitlangTradeListItem = memo(function BitlangTradeListItem({
  trade,
  isActive,
  tags,
  onSelect,
}: BitlangTradeListItemProps) {
  return (
    <button
      type="button"
      data-review-id={trade.id}
      className={`bitlang-trade-row posrev-trade-row ${
        isActive ? 'active' : ''
      }`}
      onClick={() => onSelect(trade.id)}
    >
      <div className="posrev-row-top">
        <div className="posrev-row-sym">
          <strong>{bybitSymbol(trade.instrument)}</strong>
          <span
            className={`posrev-side-badge ${
              trade.direction === '多' ? 'long' : 'short'
            }`}
          >
            {trade.direction}
            {` ${formatNumber(trade.leverage, 0)}x`}
          </span>
        </div>
        <span className="posrev-row-time">
          {formatTradeTime(trade.entryTime)}
        </span>
      </div>
      <div className="posrev-row-bottom">
        <div className="posrev-row-meta">
          <span className="posrev-duration" title="持仓时长">
            ⏱ {formatHoldingMinutes(trade.holdingMinutes)}
          </span>
          {trade.tagIds.length > 0 && (
            <div className="posrev-tag-pills">
              {trade.tagIds.slice(0, 2).map((tagId) => {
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
              {trade.tagIds.length > 2 && (
                <span className="posrev-tag-pill-more">
                  +{trade.tagIds.length - 2}
                </span>
              )}
            </div>
          )}
        </div>
        <div className="posrev-row-pnl">
          <strong className={trade.profit >= 0 ? 'profit' : 'loss'}>
            {trade.profit >= 0 ? '+' : ''}
            {formatNumber(trade.profit)}
          </strong>
          <span
            className={`posrev-roi ${
              trade.returnRate >= 0 ? 'profit' : 'loss'
            }`}
          >
            {formatPercent(trade.returnRate)}
          </span>
        </div>
      </div>
    </button>
  );
});
