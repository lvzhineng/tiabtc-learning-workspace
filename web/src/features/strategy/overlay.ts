import type { StrategyReport, StrategyTrade } from '@/api/strategy-api';
import type { ReviewOverlay } from '@/chart/TradePricePrimitive';
import type { SystemMarker } from '@/chart/system-marker';
import { formatPrice } from '@/chart/chart-price';
import { timeframeMs } from '@/chart/chart-time';

export const reasons = { stop: '止损', T2: '止盈', breakeven: '保本退出', 'week-end': '周末平仓' };
const step = 900_000;

// Anchor every annotation to a real chart bar. Finer views use first price
// contact within the model bar only for display, never to re-run an exit.
type ChartTrade = StrategyTrade & { triggerBar: number };

export function chartTrade(report: StrategyReport): ChartTrade | null {
  const { selected: t, candles } = report;
  if (!t || candles.length === 0) return null;
  const span = timeframeMs(report.interval);
  const first = candles[0][0];
  const bucket = (ts: number) => first + Math.floor((ts - first) / span) * span;
  function touch(ts: number, price: number) {
    if (span < step) {
      const bar = candles.find(b => b[0] >= ts && b[0] < ts + step && b[3] <= price && price <= b[2]);
      if (bar) return bar[0];
    }
    return bucket(ts);
  }
  const info = t.info;
  return { ...t, entry_ts: bucket(t.entry_ts),
    exit_ts: t.reason === 'week-end' ? bucket(t.exit_ts + step - 1) : touch(t.exit_ts, t.exit_price),
    t1_ts: t.t1_ts ? touch(t.t1_ts, t.t1) : null,
    triggerBar: bucket(info.arm_ts - 1),
    info: { ...info,
      volume_ts: info.volume_ts && bucket(info.volume_ts + step - 1),
      extreme_ts: touch(info.extreme_ts, info.extreme) } };
}

export function markers(t: ChartTrade): SystemMarker[] {
  const long = t.side === 'L';
  const entry = long ? '#16ac86' : '#e46563';
  const above = 'aboveBar', below = 'belowBar';
  const items: SystemMarker[] = [
    { time: t.entry_ts, text: t.strategy + (long ? ' 开多' : ' 开空'), color: entry,
      position: long ? below : above, shape: long ? 'arrowUp' : 'arrowDown' },
    { time: t.exit_ts, text: reasons[t.reason], color: t.R > 0 ? '#16ac86' : '#e46563',
      position: long ? above : below, shape: long ? 'arrowDown' : 'arrowUp' },
  ];
  if (t.triggerBar !== t.entry_ts) items.push({ time: t.triggerBar, text: long ? '跌破' : '突破',
    shape: 'circle', position: long ? below : above, color: '#bf914a' });
  if (t.info.volume_ts) items.push({ time: t.info.volume_ts, position: long ? above : below,
    text: '放量 ' + t.info.multiple?.toFixed(1) + '×', shape: 'circle', color: '#be8e41' });
  if (t.info.ref) items.push({ time: t.info.extreme_ts, position: long ? below : above,
    text: long ? '扫三日低' : '扫三日高', shape: 'circle', color: '#8493ce' });
  if (t.t1_ts) items.push({ time: t.t1_ts, position: long ? above : below,
    text: long ? '减半 · 保本' : '移保本', shape: 'circle', color: '#ba8d35' });
  // Weekly and daily views can put the entire trade on a single candle.
  // Keep the entry and exit arrows closest to price and combine other labels.
  const combined = new Map<string, SystemMarker>();
  for (const item of items) {
    const key = [item.time, item.position, item.shape].join('/');
    const existing = combined.get(key);
    if (existing) existing.text += ' · ' + item.text;
    else combined.set(key, item);
  }
  return [...combined.values()];
}

export function layers(report: StrategyReport, trade: StrategyTrade | null, weekly: boolean, trend: boolean, plan: boolean): ReviewOverlay {
  const { candles: bars } = report;
  const weekKey = (ts: number) => Math.floor((ts - 4 * 86400000) / 604800000);
  const weeks = new Map<number, { start: number; end: number; levels: number[] }>();
  for (const [ts,,,,,,,,levels] of bars) {
    if (!levels) continue;
    const id = weekKey(ts);
    const group = weeks.get(id);
    if (group) group.end = ts;
    else weeks.set(id, { start: ts, end: ts, levels });
  }
  return (ctx, scale, viewport) => {
    const { x, y, width, height } = viewport.chartRect;
    const half = (viewport.barWidth + viewport.barSpacing) / 2;
    const labels: { price: number; name: string; color: string }[] = [];
    function level(start: number, end: number, price: number, name: string, color: string, solid = false) {
      const py = scale.priceToY(price);
      if (py < y || py > y + height || end < x || start > x + width) return;
      ctx.strokeStyle = color;
      ctx.setLineDash(solid ? [] : [4, 4]);
      ctx.beginPath();
      ctx.moveTo(start, py);
      ctx.lineTo(end, py);
      ctx.stroke();
      if (name) labels.push({ price, name, color });
    }
    ctx.lineWidth = 1;
    if (weekly) for (const [key, group] of weeks) {
      const left = scale.timeToX(group.start) - half, right = scale.timeToX(group.end) + half;
      const [val, mid, vah, low, high] = group.levels;
      const active = trade && key === weekKey(trade.entry_ts);
      ctx.fillStyle = 'rgba(65,156,177,.08)';
      ctx.fillRect(left, scale.priceToY(vah), right - left, scale.priceToY(val) - scale.priceToY(vah));
      level(left, right, val, active ? 'VAL' : '', '#329da6');
      level(left, right, vah, active ? 'VAH' : '', '#329da6');
      level(left, right, mid, active ? '周 VWAP' : '', '#c99840', true);
      level(left, right, low, active ? '上周低' : '', '#8895a6');
      level(left, right, high, active ? '上周高' : '', '#8895a6');
    }
    if (trend) for (const column of [6, 7] as const) {
      ctx.setLineDash([]);
      ctx.strokeStyle = column === 6 ? '#a776da' : '#568ddd';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = Math.max(0, scale.visible.from - 1); i <= Math.min(bars.length - 1, scale.visible.to + 1); i++) {
        const bar = bars[i];
        const price = bar[column];
        if (price == null) continue;
        const px = scale.timeToX(bar[0]), py = scale.priceToY(price);
        if (bars[i - 1]?.[column] == null || (bar[0] % 86400000 === 0 && new Date(bar[0]).getUTCDate() === 1 &&
            new Date(bar[0]).getUTCMonth() % (column === 6 ? 12 : 3) === 0)) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    if (trade && plan && bars.length > 0) {
      const left = scale.timeToX(Math.max(bars[0][0], trade.entry_ts)) - half;
      const right = scale.timeToX(Math.min(bars[bars.length - 1][0], trade.exit_ts)) + half;
      const be = trade.t1_ts && trade.t1_ts < bars[0][0] ? left :
        trade.t1_ts && trade.t1_ts <= bars[bars.length - 1][0] ? scale.timeToX(trade.t1_ts) + half : right;
      ctx.lineWidth = 1.5;
      level(left, right, trade.entry, '入场', '#628ee0', true);
      if (be > left) {
        level(left, be, trade.stop0, 'SL', '#df635b');
        level(left, be, trade.t1, 'T1', '#15a682');
      }
      level(left, right, trade.t2, 'T2', '#15a682');
      if (be < right) level(be, right, trade.entry, '保本', '#15a682');
    }
    ctx.textAlign = 'right';
    ctx.font = '11px sans-serif';
    let last = y - 16;
    for (const item of labels.reverse().sort((a,b) => b.price - a.price)) {
      const py = scale.priceToY(item.price);
      if (py - last < 14) continue;
      ctx.fillStyle = item.color;
      ctx.fillText(item.name + '  ' + formatPrice(item.price), x + width - 6, Math.max(y + 12, py - 4));
      last = py;
    }
  };
}
