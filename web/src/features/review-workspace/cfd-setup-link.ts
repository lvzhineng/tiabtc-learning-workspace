import { isCfdSymbol } from '@/api/cfd-api';
import { REVIEW_TIMEFRAMES, type ReviewTimeframe } from '@/domain/timeframe';
import type { DrawingToolState } from '@/features/drawings/drawing-types';
import { MIN_REVIEW_TIMESTAMP_MS } from './review-ui-state';

const LEVELS = [
  { key: 'entry', label: '入场', color: '#2563eb' },
  { key: 'sl', label: '止损', color: '#ef4444' },
  { key: 'tp', label: '止盈 2R', color: '#16a34a' },
  { key: 'swing', label: '波段目标', color: '#f97316' },
] as const;

type LevelKey = typeof LEVELS[number]['key'];
export const CFD_SETUP_PARAMS = ['symbol', 'interval', 't', 'side', ...LEVELS.map(({ key }) => key), 'id'];

export type CfdSetupLink = {
  symbol: string;
  timeframe: ReviewTimeframe;
  entryTimeMs: number;
  side: 'long' | 'short' | null;
  prices: Partial<Record<LevelKey, number>>;
  id: string;
};

export function readCfdSetupSearch(params: URLSearchParams): string {
  if (params.get('tab') !== 'cfd') return '';
  const setup = new URLSearchParams();
  for (const key of CFD_SETUP_PARAMS) {
    const value = params.get(key);
    if (value !== null) setup.set(key, value);
  }
  if (!setup.size) return '';
  setup.set('tab', 'cfd');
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

export function parseCfdSetupLink(params: URLSearchParams, now = Date.now()): {
  setup: CfdSetupLink | null;
  warning: string | null;
} {
  const failure = (reason: string) => ({ setup: null, warning: `策略审批链接${reason}。` });
  if (params.get('tab') !== 'cfd' || !CFD_SETUP_PARAMS.some((key) => params.has(key))) {
    return { setup: null, warning: null };
  }
  const symbol = params.get('symbol')?.trim().toUpperCase();
  if (!isCfdSymbol(symbol)) return failure('缺少有效的 Gate CFD 品种');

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
  const prices: CfdSetupLink['prices'] = {};
  for (const { key, label } of LEVELS) {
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

export function cfdSetupDrawings(setup: CfdSetupLink): DrawingToolState[] {
  return LEVELS.flatMap(({ key, label, color }) => {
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
    }];
  });
}
