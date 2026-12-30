import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { fetchStrategy, type StrategyReport } from '@/api/strategy-api';
import { ChartCanvas } from '@/chart/ChartCanvas';
import { formatChartTime } from '@/chart/chart-time';
import { candlePricePrecision, formatPrice } from '@/chart/chart-price';
import { readLocalUiState, storedBoolean, storedInteger, storedString, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import { chartTrade, layers, markers, reasons } from './overlay';
import { REVIEW_TIMEFRAMES, TIMEFRAME_DISPLAY_MAP, type ReviewTimeframe } from '@/domain/timeframe';
import './strategy.css';

const key = 'tiabtc-vwap-review-v1';
const current = new Date().getUTCFullYear();
const symbols = ['BTC','ETH','SOL','BNB','XRP','DOGE','ADA','AVAX','LINK','DOT','LTC','TRX'].map(s => s + 'USDT');
const signed = (n: number) => (n > 0 ? '+' : '') + n.toFixed(2);
const shortTime = (ts: number) => formatChartTime(ts).slice(5,16);
const money = (n: number) => n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function StrategyReview({ themeMode }: { themeMode: 'dark' | 'light' }) {
  const [saved] = useState(() => readLocalUiState(key));
  const [query, setQuery] = useState(() => ({
    symbol: storedString(saved.symbol, 'BTCUSDT', symbols),
    year: storedInteger(saved.year, current, 2021, current),
    entry: storedInteger(saved.entry, 0, 0, Number.MAX_SAFE_INTEGER),
    interval: REVIEW_TIMEFRAMES.find(tf => tf === saved.interval) ?? '15',
    page: 0,
    refresh: false,
  }));
  const { symbol, year } = query;
  const [weekly, setWeekly] = useState(storedBoolean(saved.weekly, true));
  const [trend, setTrend] = useState(storedBoolean(saved.trend, true));
  const [plan, setPlan] = useState(storedBoolean(saved.plan, true));
  const [report, setReport] = useState<StrategyReport>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const data = report?.year === year && report.symbol === symbol ? report : undefined;
  const trade = data?.selected;
  const selectedRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const row = selectedRow.current;
    const list = row?.parentElement;
    if (!row || !list) return;
    if (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop - list.clientHeight / 2;
    }
    if (row.offsetLeft < list.scrollLeft || row.offsetLeft + row.offsetWidth > list.scrollLeft + list.clientWidth) {
      list.scrollLeft = row.offsetLeft;
    }
  }, [trade]);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setLoading(true);
    fetchStrategy(query, controller.signal)
      .then(result => { if (!controller.signal.aborted) setReport(result); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query]);
  useEffect(() => {
    if (data) writeLocalUiState(key, { symbol, year, entry: trade?.entry_ts, interval: data.interval, weekly, trend, plan });
  }, [symbol, year, trade, data, weekly, trend, plan]);

  const interval = data?.interval ?? query.interval;
  const candles = useMemo(() => data?.candles.map(([timestampMs,open,high,low,close,volume]) =>
    ({ symbol, interval, timestampMs, open, high, low, close, volume })) ?? [], [data, symbol, interval]);
  const mapped = useMemo(() => data ? chartTrade(data) : null, [data]);
  const overlay = useMemo(() => data && layers(data, mapped, weekly, trend, plan), [data, mapped, weekly, trend, plan]);
  const annotations = useMemo(() => {
    const trade = mapped;
    if (!trade || !plan || candles.length === 0) return {};
    const point = (time: number, price: number, color: string) => ({ time, price, color, selected: true });
    return {
      systemMarkers: markers(trade),
      tradePricePoints: [
        point(trade.entry_ts, trade.entry, '#638fe5'),
        ...(trade.t1_ts ? [point(trade.t1_ts, trade.t1, '#16aa88')] : []),
        point(trade.exit_ts, trade.exit_price, trade.R > 0 ? '#16aa88' : '#de605d'),
      ].filter(p => p.time >= candles[0].timestampMs && p.time <= candles[candles.length - 1].timestampMs)
        .sort((a, b) => a.time - b.time),
      fixedPriceRange: { minValue: Math.min(trade.stop0, trade.t2), maxValue: Math.max(trade.stop0, trade.t2) },
    };
  }, [mapped, plan, candles]);
  const range = useMemo(() => mapped && candles.length > 0 ? {
    from: Math.max(mapped.entry_ts, candles[0].timestampMs),
    to: Math.min(mapped.exit_ts, candles[candles.length - 1].timestampMs),
  } : null, [mapped, candles]);
  const signal = data?.signalTrend;
  const total = data?.trades.reduce((sum,t) => sum + t.R, 0) ?? 0;
  const win = data?.trades.length ? (100 * data.trades.filter(t => t.R > 0).length / data.trades.length).toFixed(1) + '%' : '—';
  const load = (entry = 0, refresh = false, tf: ReviewTimeframe = interval, page = 0) =>
    setQuery({ symbol, year, entry, refresh, interval: tf, page });

  return <div className="vwap-page">
    <aside>
      <div className="vwap-head">
        <div className="vwap-row"><strong>VWAP 假突破</strong><span>模拟交易</span></div>
        <div className="vwap-row">
          <select aria-label="交易品种" value={symbol} onChange={e => setQuery({ ...query, symbol: e.target.value, entry: 0, page: 0, refresh: false })}>
            {(data?.symbols ?? symbols).map(s => <option key={s}>{s}</option>)}
          </select>
          <select aria-label="回测年份 UTC" value={year} onChange={e => setQuery({ ...query, year: Number(e.target.value), entry: 0, page: 0, refresh: false })}>
            {Array.from({ length: current - 2020 }, (_, i) => <option key={i} value={current-i}>{current-i} 年</option>)}
          </select>
          <button type="button" title="更新 Binance 行情并重新计算" disabled={loading} onClick={() => load(trade?.entry_ts, true)}>
            <RefreshCw size={13}/> 更新
          </button>
        </div>
        {data && <>
          <div className="vwap-stats">
            <div>模拟权益 · USDT<b>{money(data.equity)}</b></div>
            <div>累计收益<b className={total >= 0 ? 'gain' : 'loss'}>{signed(total)}R</b></div>
            <div>胜率<b>{win}</b></div>
          </div>
          <small>单品种 · 年初 {money(data.initial)} U · 每笔风险 0.5%</small>
        </>}
      </div>
      <div className="vwap-row vwap-caption"><span>已平仓 · {data?.trades.length ?? 0} 笔</span><span>开仓时间 ↓</span></div>
      <div className="vwap-list">
        {data?.trades.map(t => <button type="button" key={t.entry_ts} aria-pressed={t.entry_ts === trade?.entry_ts}
          ref={t.entry_ts === trade?.entry_ts ? selectedRow : undefined}
          onClick={() => load(t.entry_ts)}>
          <span className="vwap-tag">{t.strategy}</span>
          <span><b className={t.side === 'L' ? 'gain' : 'loss'}>{t.side === 'L' ? '做多' : '做空'}</b>　{shortTime(t.entry_ts)}
            <small>{t.strategy === 'A' ? '价值区收回' : '上周极值收回'} · {reasons[t.reason]}</small></span>
          <span className={t.R > 0 ? 'gain' : 'loss'}>{signed(t.R)}R<small>{signed(t.profit)} U</small></span>
        </button>)}
        {data && !trade && <div className="vwap-empty">本年度暂无已平仓交易</div>}
      </div>
    </aside>
    <section>
      <div className="vwap-controls">
        <strong>{symbol}</strong><span>Binance 现货</span>
        <div className="vwap-periods" role="group" aria-label="图表周期">
          {REVIEW_TIMEFRAMES.map(tf => <button type="button" key={tf} aria-pressed={interval === tf}
            onClick={() => load(trade?.entry_ts ?? query.entry, false, tf)}>{TIMEFRAME_DISPLAY_MAP[tf]}</button>)}
        </div>
        {data && data.pages > 1 && <div className="vwap-periods">
          <button type="button" disabled={data.page === 0} onClick={() => load(trade?.entry_ts, false, interval, data.page - 1)}>上一段</button>
          <span>{data.page + 1} / {data.pages}</span>
          <button type="button" disabled={data.page + 1 === data.pages} onClick={() => load(trade?.entry_ts, false, interval, data.page + 1)}>下一段</button>
        </div>}
        <div className="vwap-row">
          <button type="button" aria-pressed={weekly} onClick={() => setWeekly(v => !v)}>上周价值区</button>
          <button type="button" aria-pressed={trend} onClick={() => setTrend(v => !v)}>年 / 季 VWAP</button>
          <button type="button" aria-pressed={plan} onClick={() => setPlan(v => !v)}>交易标记</button>
        </div>
      </div>
      {error && <div className="vwap-error" role="alert">{TIMEFRAME_DISPLAY_MAP[query.interval]} · {error} <button type="button" onClick={() => setQuery({ ...query, refresh: true })}>重试</button></div>}
      <div className="vwap-chart">
        {candles.length > 0 && <ChartCanvas candles={candles} symbol={symbol} interval={interval}
          pricePrecision={candlePricePrecision(candles)} viewportContextKey={'strategy-' + symbol + '-' + year + '-' + trade?.entry_ts}
          themeMode={themeMode} focusRangeMs={range} indicatorScope="strategy" showVolume
          reviewOverlay={overlay} {...annotations} />}
        {loading && <div className="vwap-wait" role="status">正在读取 Binance {TIMEFRAME_DISPLAY_MAP[query.interval]} 行情…</div>}
      </div>
      {trade && signal && <div className="vwap-detail">
        <div className="vwap-row">
          <strong>{trade.strategy} · {trade.side === 'L' ? '做多' : '做空'}　{reasons[trade.reason]}</strong>
          <span>{shortTime(trade.entry_ts)} → {shortTime(trade.exit_ts)}　北京时间 · 原策略 15m K 线起点</span>
          <b className={trade.R > 0 ? 'gain' : 'loss'}>{signed(trade.profit)} USDT</b>
        </div>
        <div className="vwap-prices">
          <div>入场<b>{formatPrice(trade.entry)}</b></div>
          <div>初始止损<b className="loss">{formatPrice(trade.stop0)}</b></div>
          <div>T1 · 上周 VWAP<b>{formatPrice(trade.t1)}</b></div>
          <div>T2 · {trade.strategy === 'A' ? '对侧轨道' : '上周极值'}<b>{formatPrice(trade.t2)}</b></div>
          <div>实际模拟退出<b>{formatPrice(trade.exit_price)}</b></div>
        </div>
        <small>30m 收回 {formatPrice(trade.info.edge)}　·　首次放量 {trade.info.multiple?.toFixed(2) ?? '≥ 2'} 倍
          {trade.info.ref && '　·　扫过三日' + (trade.side === 'L' ? '低点 ' : '高点 ') + formatPrice(trade.info.ref[trade.side === 'L' ? 0 : 1])}
          {trend && <>　·　<span className="vwap-year">年 VWAP {formatPrice(signal[0])}</span>　<span className="vwap-quarter">季 VWAP {formatPrice(signal[1])}</span></>}
        </small>
      </div>}
      {data && <div className="vwap-foot">行情截至 {formatChartTime(data.through)}　·　UTC 自然年独立回测　·　已扣模型手续费与滑点</div>}
    </section>
  </div>;
}
