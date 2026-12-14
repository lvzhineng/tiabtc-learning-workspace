import { isCfdSymbol } from '@/api/cfd-api';
import { timeframeMs } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import { REVIEW_TIMEFRAMES, type ReviewTimeframe } from '@/domain/timeframe';
import type { DrawingToolState } from '@/features/drawings/drawing-types';
import { MIN_REVIEW_TIMESTAMP_MS } from './review-ui-state';

export const TRADE_SETUP_LEVELS = [
  { key: 'entry', label: '入场', color: '#2563eb' },
  { key: 'sl', label: '止损', color: '#ef4444' },
  { key: 'tp', label: '止盈', color: '#16a34a' },
  { key: 'swing', label: '波段目标', color: '#f97316' },
] as const;

type LevelKey = typeof TRADE_SETUP_LEVELS[number]['key'];
export const TRADE_SETUP_PARAMS = ['symbol', 'interval', 't', 'side', ...TRADE_SETUP_LEVELS.map(({ key }) => key), 'id'];

export type TradeSetupLink = {
  symbol: string;
  timeframe: ReviewTimeframe;
  entryTimeMs: number;
  side: 'long' | 'short' | null;
  prices: Partial<Record<LevelKey, number>>;
  id: string;
};

function setupTab(params: URLSearchParams): 'cfd' | 'review' | null {
  const tab = params.get('tab');
  if (tab !== 'cfd' && tab !== 'review') return null;
  return TRADE_SETUP_PARAMS.some((key) => (tab === 'cfd' || key !== 'symbol') && params.has(key))
    ? tab : null;
}

export function readTradeSetupSearch(params: URLSearchParams): string {
  const tab = setupTab(params);
  if (!tab) return '';
  const setup = new URLSearchParams();
  for (const key of TRADE_SETUP_PARAMS) {
    const value = params.get(key);
    if (value !== null) setup.set(key, value);
  }
  setup.set('tab', tab);
  return setup.toString();
}

function parseEntryTime(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i.exec(value);
  if (!iso) return NaN;
  // Date.parse normalizes impossible dates such as February 30; reject them.
  const day = Date.parse(`${iso[1]}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== iso[1]) return NaN;
  return Date.parse(value);
}

export function parseTradeSetupLink(params: URLSearchParams, now = Date.now()): {
  setup: TradeSetupLink | null;
  warning: string | null;
} {
  const failure = (reason: string) => ({ setup: null, warning: `策略审批链接${reason}。` });
  const tab = setupTab(params);
  if (!tab) {
    return { setup: null, warning: null };
  }
  const symbol = (params.get('symbol') ?? '').trim().toUpperCase();
  if (tab === 'cfd' ? !isCfdSymbol(symbol) : !/^[A-Z0-9]{3,15}USDT$/.test(symbol)) {
    return failure(tab === 'cfd' ? '缺少有效的 Gate CFD 品种' : '缺少有效的 Bybit USDT 永续合约');
  }

  const timeframe = (params.get('interval') ?? '5').trim().toUpperCase() as ReviewTimeframe;
  if (!REVIEW_TIMEFRAMES.includes(timeframe)) return failure('使用了不支持的 K 线周期');

  const entryTimeMs = parseEntryTime(params.get('t')?.trim() ?? '');
  if (!Number.isSafeInteger(entryTimeMs) || entryTimeMs < MIN_REVIEW_TIMESTAMP_MS || entryTimeMs > now) {
    return failure('的入场时间无效，请使用有效的历史 Unix 毫秒或带时区的 ISO-8601 时间');
  }

  const rawSide = params.get('side')?.trim().toLowerCase();
  const side = rawSide === 'long' || rawSide === '多' ? 'long'
    : rawSide === 'short' || rawSide === '空' ? 'short' : null;
  const ignored = rawSide && !side ? ['方向'] : [];
  const prices: TradeSetupLink['prices'] = {};
  for (const { key, label } of TRADE_SETUP_LEVELS) {
    const value = params.get(key)?.trim();
    if (!value) continue;
    const price = Number(value);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(price) || price <= 0) {
      ignored.push(label);
    } else {
      prices[key] = price;
    }
  }
  return {
    setup: { symbol, timeframe, entryTimeMs, side, prices, id: params.get('id')?.trim().slice(0, 100) ?? '' },
    warning: ignored.length ? `策略审批链接已忽略无效的${ignored.join('、')}参数。` : null,
  };
}

export function findTradeSetupEntryAnchor(candles: Candlestick[], setup: TradeSetupLink) {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle].timestampMs <= setup.entryTimeMs) low = middle + 1;
    else high = middle;
  }
  const bar = candles[low - 1];
  if (bar?.symbol !== setup.symbol || bar.interval !== setup.timeframe) return null;
  const closeTimeMs = bar.timestampMs + timeframeMs(setup.timeframe);
  return { bar, closeTimeMs, containsEntry: setup.entryTimeMs < closeTimeMs };
}

export function tradeSetupDrawings(setup: TradeSetupLink): DrawingToolState[] {
  return TRADE_SETUP_LEVELS.flatMap(({ key, label, color }) => {
    const price = setup.prices[key];
    if (price === undefined) return [];
    return [{
      id: `setup-link-${setup.entryTimeMs}-${key}`,
      videoId: '__global__',
      symbol: setup.symbol,
      interval: setup.timeframe,
      toolType: 'HorizontalLine',
      points: [{ timestampMs: setup.entryTimeMs, price }],
      color,
      text: label,
      locked: true,
      lineWidth: key === 'entry' ? 3 : 1,
      ...(key === 'entry' ? {} : { extra: { lineStyle: 'dashed' } }),
    }];
  });
}
