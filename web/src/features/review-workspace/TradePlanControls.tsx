import { useState } from 'react';
import { ChevronLeft, ChevronRight, Link2, Target, X } from 'lucide-react';
import { formatChartTime } from '@/chart/chart-time';
import { toast } from '@/ui/feedback/toast';
import { parseTradeSetupLink, TRADE_SETUP_LEVELS, type TradeExit, type TradeLinkChange, type TradeSetupLink } from './trade-setup-link';

export function TradePlanInput({ tab }: { tab: 'review' | 'cfd' }) {
  const [editing, setEditing] = useState(false);
  if (!editing) return <button type="button" className="ui-btn" onClick={() => setEditing(true)}>粘贴交易 JSON</button>;
  return <form className="review-plan-input" onSubmit={(event) => {
    event.preventDefault();
    const plan = String(new FormData(event.currentTarget).get('plan') ?? '').trim();
    const parsed = parseTradeSetupLink(new URLSearchParams({ tab, plan }));
    if (!parsed.setup) {
      toast.warning(parsed.warning ?? '请填写交易计划');
      return;
    }
    const url = new URL('/', window.location.href);
    url.searchParams.set('tab', tab);
    url.hash = new URLSearchParams({ plan: JSON.stringify(JSON.parse(plan)) }).toString();
    window.open(url.href, '_blank', 'noopener');
    setEditing(false);
  }}>
    <label htmlFor="review-plan-json">交易 JSON · 单笔对象或多笔数组</label>
    <textarea autoFocus required id="review-plan-json" name="plan" rows={5} spellCheck={false}
      placeholder={JSON.stringify({ symbol: tab === 'cfd' ? 'XAUUSD' : 'BTCUSDT', entryTime: '2026-11-17T15:00:00+08:00', interval: '5' }, null, 2)} />
    <div><button type="button" className="ui-btn" onClick={() => setEditing(false)}>取消</button>
      <button type="submit" className="ui-btn ui-btn-active">在新标签页打开</button></div>
  </form>;
}

export function TradePlanBanner({ setup, source, exits, onChange, canLocate, range, onLocate, onClose, busy }: {
  setup: TradeSetupLink;
  source: string;
  exits: TradeExit[];
  onChange?: (change: TradeLinkChange) => void;
  canLocate: boolean;
  range: boolean;
  onLocate: () => void;
  onClose?: () => void;
  busy: boolean;
}) {
  const { batch, prices, mode } = setup;
  const full = mode === 'full';
  const risk = prices.entry && prices.sl ? Math.abs(prices.entry - prices.sl) : 0;
  const lastExit = exits.at(-1);
  return <section className="review-setup-banner" aria-label="交易计划">
    <div className="review-setup-heading">
      <Target size={15} color="var(--accent-blue)" aria-hidden="true" />
      <strong>交易计划 · {setup.symbol}</strong>
      <span>{source}</span>
      {setup.side && <span>{setup.side === 'long' ? '做多' : '做空'}</span>}
      {setup.id && <span className="review-setup-id" title={setup.id}>{setup.id}</span>}
      <time dateTime={new Date(setup.entryTimeMs).toISOString()}>入场时间 {formatChartTime(setup.entryTimeMs)}</time>
    </div>
    <dl className="review-setup-prices">
      {TRADE_SETUP_LEVELS.flatMap(({ key, label, color }) => {
        if (prices[key] === undefined && key !== 'entry') return [];
        const values = key === 'tp' && setup.targets ? setup.targets : [prices[key]];
        return values.map((price, i) => {
          const multiple = key === 'tp' && price && risk && prices.entry && prices.sl &&
            (price - prices.entry) * (prices.sl - prices.entry) < 0
            ? Math.abs(price - prices.entry) / risk : null;
          return <div key={key + i} className={key === 'entry' ? 'review-setup-entry' : undefined}>
            <dt><span style={{ backgroundColor: color }} />{key === 'entry' ? '入场价' : label}{values.length > 1 && i + 1}</dt>
            <dd>{price ?? '未提供'}{multiple != null && <small title="目标价差 ÷ 止损价差"> · {multiple.toFixed(2)}R</small>}</dd>
          </div>;
        });
      })}
    </dl>
    {lastExit && <details className="review-plan-exits">
      <summary>平仓 {exits.length} 笔 · {lastExit.price}</summary>
      <div>{exits.map((exit, i) => <span key={i}>{i + 1} · {formatChartTime(exit.timeMs)} <b>{exit.price}</b></span>)}</div>
    </details>}
    <div className="review-plan-actions">
      {batch && <>
        <button type="button" className="ui-btn" aria-label="上一笔" disabled={busy || batch.index <= 1}
          onClick={() => onChange?.({ index: batch.index - 1 })}><ChevronLeft size={14} /></button>
        <span>{batch.index} / {batch.count}</span>
        <button type="button" className="ui-btn" aria-label="下一笔" disabled={busy || batch.index >= batch.count}
          onClick={() => onChange?.({ index: batch.index + 1 })}><ChevronRight size={14} /></button>
      </>}
      <button type="button" className="ui-btn" onClick={onLocate} disabled={!canLocate}>{range ? '定位交易' : '定位入场'}</button>
      <button type="button" className="ui-btn ui-btn-active" disabled={busy}
        onClick={() => onChange?.({ mode: full ? 'replay' : 'full' })}>{full ? '从入场回放' : '查看全程'}</button>
      <button type="button" className="ui-btn" title="复制交易链接（包含整组交易）" aria-label="复制交易链接" onClick={async () => {
        try { await navigator.clipboard.writeText(window.location.href); toast.success('已复制交易链接'); }
        catch { toast.warning('无法写入剪贴板，请复制地址栏链接'); }
      }}><Link2 size={14} /></button>
      <button type="button" className="ui-btn" title="关闭交易计划" aria-label="关闭交易计划" onClick={onClose}><X size={14} /></button>
    </div>
  </section>;
}
