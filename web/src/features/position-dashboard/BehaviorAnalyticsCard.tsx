import { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import type { ReviewPosition } from '@/api/position-review-api';
import { buildBehaviorSlices, type BehaviorSliceRow } from '@/features/position-review/position-stats';

type SliceTab = 'side' | 'session' | 'weekday' | 'duration';

interface Props {
  currency: string;
  positions: ReviewPosition[];
}

const TAB_LABELS: { key: SliceTab; label: string }[] = [
  { key: 'side', label: '多空对比' },
  { key: 'session', label: '开仓时段' },
  { key: 'weekday', label: '星期分布' },
  { key: 'duration', label: '持仓时长' },
];

export function BehaviorAnalyticsCard({ currency, positions }: Props) {
  const [tab, setTab] = useState<SliceTab>('side');
  const slices = useMemo(() => buildBehaviorSlices(positions), [positions]);
  const rows: BehaviorSliceRow[] = slices[tab];
  const maxAbsPnl = useMemo(
    () => rows.reduce((max, item) => Math.max(max, Math.abs(item.pnl)), 0),
    [rows]
  );

  const hasData = rows.some((item) => item.count > 0);

  return (
    <div className="posdash-behavior-root">
      <div className="posdash-sort-tabs" role="tablist" aria-label="行为切片维度">
        {TAB_LABELS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={`posdash-sort-tab ${tab === item.key ? 'active' : ''}`}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {!hasData ? (
        <div className="posdash-empty-state">
          <BarChart3 size={26} />
          <span>当前币种暂无已平仓交易切片数据</span>
        </div>
      ) : (
        <div className="posdash-behavior-rows">
          {rows.map((row) => {
            const width =
              maxAbsPnl > 0 ? Math.max(row.count > 0 ? 6 : 0, (Math.abs(row.pnl) / maxAbsPnl) * 100) : 0;
            const isProfit = row.pnl >= 0;
            return (
              <div key={row.key} className="posdash-behavior-row">
                <div className="posdash-behavior-row-head">
                  <span className="posdash-behavior-label">{row.label}</span>
                  <span className="posdash-behavior-meta">
                    {row.count} 笔 · 胜率 {row.winRate.toFixed(0)}%
                  </span>
                  <span
                    className={`posdash-behavior-pnl ${
                      row.count === 0 ? '' : isProfit ? 'posrev-profit' : 'posrev-loss'
                    }`}
                  >
                    {row.count === 0
                      ? '—'
                      : `${row.pnl >= 0 ? '+' : ''}${row.pnl.toFixed(2)} ${currency}`}
                  </span>
                </div>
                <div className="posdash-behavior-bar-track" aria-hidden="true">
                  <div
                    className={`posdash-behavior-bar-fill ${isProfit ? 'profit' : 'loss'}`}
                    style={{ width: `${width.toFixed(1)}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
