import { requestJson } from './http';
import type { ReviewTimeframe } from '@/domain/timeframe';

export type StrategyTrade = {
  strategy: 'A' | 'B';
  side: 'L' | 'S';
  entry_ts: number;
  exit_ts: number;
  entry: number;
  exit_price: number;
  stop0: number;
  t1: number;
  t2: number;
  t1_ts: number | null;
  reason: 'T2' | 'stop' | 'breakeven' | 'week-end';
  R: number;
  profit: number;
  info: {
    arm_ts: number; edge: number; extreme: number; ref: [number, number] | null;
    extreme_ts: number; volume_ts?: number; multiple?: number;
  };
};

export type StrategyBar = [
  time: number, open: number, high: number, low: number, close: number, volume: number,
  annual: number | null, quarter: number | null, week: [number, number, number, number, number] | null
];

export type StrategyReport = {
  interval: ReviewTimeframe;
  page: number;
  pages: number;
  signalTrend: [number, number] | null;
  symbol: string;
  symbols: string[];
  year: number;
  initial: number;
  equity: number;
  through: number;
  trades: StrategyTrade[];
  selected: StrategyTrade | null;
  candles: StrategyBar[];
};

export async function fetchStrategy(options: {
  symbol: string; year: number; entry: number; interval: ReviewTimeframe; page: number; refresh: boolean;
}, signal: AbortSignal): Promise<StrategyReport> {
  const { symbol, year, entry, interval, page, refresh } = options;
  const query = new URLSearchParams({ symbol, year: String(year), entry: String(entry),
    interval, page: String(page), refresh: refresh ? '1' : '0' });
  const result = await requestJson<StrategyReport>('/api/strategy/vwap?' + query, { signal });
  // A running pre-upgrade Python process ignores interval and only returns 15m.
  if (!result.interval && interval === '15') {
    const entryBar = result.candles.find(b => b[0] === (result.selected?.entry_ts ?? 0) - 900000);
    return { ...result, interval, pages: 1, page: 0,
      signalTrend: entryBar && entryBar[6] != null && entryBar[7] != null ? [entryBar[6], entryBar[7]] : null };
  }
  if (result.interval !== interval) throw new Error('后端仍在运行旧版本，重启工作台后即可切换周期。');
  return result;
}
