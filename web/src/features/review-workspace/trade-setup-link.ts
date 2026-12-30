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
const PLAN_FIELDS = ['symbol', 'interval', 't', 'side', ...TRADE_SETUP_LEVELS.map(({ key }) => key),
  'id', 'source', 'mode'];
export const TRADE_SETUP_PARAMS = [...PLAN_FIELDS, 'plan', 'index'];
export type TradeLinkChange = { interval?: ReviewTimeframe; source?: 'gate' | 'exness'; mode?: 'full' | 'replay'; index?: number };
export type TradeExit = { timeMs: number; price: number };

export type TradeSetupLink = {
  symbol: string;
  timeframe: ReviewTimeframe;
  entryTimeMs: number;
  side: 'long' | 'short' | null;
  prices: Partial<Record<LevelKey, number>>;
  id: string;
  source?: 'gate' | 'exness';
  mode?: 'full';
  targets?: number[];
  exits?: TradeExit[];
  batch?: { index: number; count: number };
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

function positivePrice(raw: string) {
  const price = Number(raw);
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) && Number.isFinite(price) && price > 0 ? price : NaN;
}

type ParsedPlan = { setup: TradeSetupLink | null; warning: string | null };
const failure = (reason: string): ParsedPlan => ({ setup: null, warning: `交易链接${reason}。` });
const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

export function parseTradeSetupLink(params: URLSearchParams, now = Date.now()): ParsedPlan {
  const tab = setupTab(params);
  if (!tab) return { setup: null, warning: null };
  const raw = params.get('plan');
  if (raw === null) return parsePlan(Object.fromEntries(params), tab, now);

  if (raw.length > 16000) return failure('过长，请拆分交易列表');
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return failure('的交易计划不是有效的 JSON'); }
  const rows = Array.isArray(payload) ? payload : [payload];
  if (!rows.length || rows.length > 50) return failure('需包含 1 至 50 笔交易');
  const index = Number(params.get('index') ?? '1');
  if (!Number.isInteger(index) || index < 1 || index > rows.length) return failure('的交易序号超出范围');
  const plans: ParsedPlan[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || (row.tab != null && row.tab !== tab)) {
      return failure('的每一笔交易必须是同一工作台的 JSON 对象');
    }
    const result = parsePlan(row, tab, now);
    if (!result.setup) return { setup: null, warning: `第 ${plans.length + 1} 笔 · ${result.warning}` };
    plans.push(result);
  }
  const current = plans[index - 1];
  if (current.setup && rows.length > 1) current.setup.batch = { index, count: rows.length };
  return current;
}

// Change only the active item. Keep the other trades' markets, modes and timeframes intact.
export function updateTradeLink(search: string, change: TradeLinkChange) {
  const params = new URLSearchParams(search);
  const raw = params.get('plan');
  if (raw !== null && change.index === undefined) {
    const payload = JSON.parse(raw);
    const row = Array.isArray(payload) ? payload[Number(params.get('index') ?? 1) - 1] : payload;
    Object.assign(row, change);
    params.set('plan', JSON.stringify(payload));
  } else {
    for (const [key, value] of Object.entries(change)) params.set(key, String(value));
  }
  return params.toString();
}

function parsePlan(row: Record<string, unknown>, tab: 'cfd' | 'review', now: number): ParsedPlan {
  const symbol = scalar(row.symbol).toUpperCase();
  if (tab === 'cfd' ? !isCfdSymbol(symbol) : !/^[A-Z0-9]{1,20}USDT$/.test(symbol)) {
    return failure(tab === 'cfd' ? '缺少有效的全球市场品种' : '缺少有效的 Bybit USDT 永续合约');
  }
  const timeframe = scalar(row.interval ?? '5').toUpperCase() as ReviewTimeframe;
  if (!REVIEW_TIMEFRAMES.includes(timeframe)) return failure('使用了不支持的 K 线周期');
  const entryTimeMs = parseEntryTime(scalar(row.entryTime ?? row.t));
  if (!Number.isSafeInteger(entryTimeMs) || entryTimeMs < MIN_REVIEW_TIMESTAMP_MS || entryTimeMs > now) {
    return failure('的入场时间无效，请使用有效的历史 Unix 毫秒或带时区的 ISO-8601 时间');
  }
  const source = scalar(row.source).toLowerCase();
  if (row.source != null && (tab === 'review' ? source !== 'bybit' : source !== 'gate' && source !== 'exness')) {
    return failure('的行情源与工作台不匹配');
  }
  if (row.mode != null && row.mode !== 'replay' && row.mode !== 'full') return failure('的展示模式应为 replay 或 full');
  const rawSide = scalar(row.side).toLowerCase();
  const side = rawSide === 'long' || rawSide === '多' ? 'long'
    : rawSide === 'short' || rawSide === '空' ? 'short' : null;
  const ignored = rawSide && !side ? ['方向'] : [];
  const prices: TradeSetupLink['prices'] = {};
  const setup: TradeSetupLink = { symbol, timeframe, entryTimeMs, side, prices, id: scalar(row.id).slice(0, 100) };
  if (source === 'gate' || source === 'exness') setup.source = source;
  if (row.mode === 'full') setup.mode = 'full';
  for (const { key, label } of TRADE_SETUP_LEVELS) {
    const value = row[key];
    if (value == null || value === '') continue;
    const values = key === 'tp' && Array.isArray(value) ? value : [value];
    const numbers = values.map((part) => positivePrice(scalar(part)));
    if (!numbers.length || numbers.length > 10 || !numbers.every(Number.isFinite)) {
      ignored.push(label);
    } else {
      prices[key] = numbers[0];
      if (numbers.length > 1) setup.targets = numbers;
    }
  }
  if (row.exits != null) {
    if (!Array.isArray(row.exits) || row.exits.length > 30) return failure('的 exits 应为最多 30 笔平仓明细的数组');
    const exits: TradeExit[] = [];
    for (const item of row.exits) {
      const timeMs = parseEntryTime(scalar(item?.time));
      const price = positivePrice(scalar(item?.price));
      if (!Number.isSafeInteger(timeMs) || timeMs < (exits.at(-1)?.timeMs ?? entryTimeMs) || timeMs > now || !Number.isFinite(price)) {
        return failure(`的第 ${exits.length + 1} 笔平仓时间或价格无效，请按成交顺序填写`);
      }
      exits.push({ timeMs, price });
    }
    if (exits.length) setup.exits = exits;
  }
  return { setup, warning: ignored.length ? `交易链接已忽略无效的${ignored.join('、')}参数。` : null };
}

export function findTradeSetupEntryAnchor(candles: Candlestick[], setup: TradeSetupLink, timeMs = setup.entryTimeMs) {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle].timestampMs <= timeMs) low = middle + 1;
    else high = middle;
  }
  const bar = candles[low - 1];
  if (bar?.symbol !== setup.symbol || bar.interval !== setup.timeframe) return null;
  const closeTimeMs = bar.timestampMs + timeframeMs(setup.timeframe);
  return { bar, closeTimeMs, containsEntry: timeMs < closeTimeMs };
}

export function tradeSetupDrawings(setup: TradeSetupLink): DrawingToolState[] {
  return TRADE_SETUP_LEVELS.flatMap(({ key, label, color }) => {
    const price = setup.prices[key];
    if (price === undefined) return [];
    const values = key === 'tp' && setup.targets ? setup.targets : [price];
    return values.map((price, index): DrawingToolState => ({
      id: `setup-link-${setup.entryTimeMs}-${key}${index ? '-' + index : ''}`,
      videoId: '__global__',
      symbol: setup.symbol,
      interval: setup.timeframe,
      toolType: 'HorizontalLine',
      points: [{ timestampMs: setup.entryTimeMs, price }],
      color,
      text: values.length > 1 ? `${label} ${index + 1}` : label,
      locked: true,
      lineWidth: key === 'entry' ? 3 : 1,
      ...(key === 'entry' ? {} : { extra: { lineStyle: 'dashed' } }),
    }));
  });
}
