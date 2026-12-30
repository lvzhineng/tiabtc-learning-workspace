import { formatChartTime } from '@/chart/chart-time';
import type { Candlestick } from '@/domain/candle';
import type { BitlangTrade } from './bitlang-types';

export interface BybitChartMarket {
  symbol: string;
  priceDivisor: number;
  aliased: boolean;
}

const BYBIT_CHART_MARKET_ALIASES: Record<string, { symbol: string; priceDivisor: number }> = {
  PEPEUSDT: { symbol: '1000PEPEUSDT', priceDivisor: 1000 },
  FLOKIUSDT: { symbol: '1000FLOKIUSDT', priceDivisor: 1000 },
  LUNCUSDT: { symbol: '1000LUNCUSDT', priceDivisor: 1000 },
  SHIBUSDT: { symbol: 'SHIB1000USDT', priceDivisor: 1000 },
  TURBOUSDT: { symbol: '1000TURBOUSDT', priceDivisor: 1000 },
  SATSUSDT: { symbol: '10000SATSUSDT', priceDivisor: 10000 },
  LUNAUSDT: { symbol: 'LUNA2USDT', priceDivisor: 1 },
};

export function bybitSymbol(instrument: string): string {
  return instrument.replace(/-USDT-SWAP$/i, 'USDT').replace(/-/g, '').toUpperCase();
}

export function bybitChartMarket(instrument: string): BybitChartMarket {
  const symbol = bybitSymbol(instrument);
  const alias = BYBIT_CHART_MARKET_ALIASES[symbol];
  if (!alias) {
    return { symbol, priceDivisor: 1, aliased: false };
  }
  return { symbol: alias.symbol, priceDivisor: alias.priceDivisor, aliased: true };
}

export function scaleCandlesForDisplay(candles: Candlestick[], priceDivisor: number): Candlestick[] {
  if (priceDivisor === 1 || candles.length === 0) return candles;
  return candles.map((bar) => ({
    ...bar,
    open: bar.open / priceDivisor,
    high: bar.high / priceDivisor,
    low: bar.low / priceDivisor,
    close: bar.close / priceDivisor,
    volume: bar.volume * priceDivisor,
  }));
}

export function formatNumber(value: number, digits = 2): string {
  return new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatPercent(value: number): string {
  return `${value >= 0 ? '+' : ''}${formatNumber(value * 100)}%`;
}

export function formatHoldingMinutes(minutes: number): string {
  const roundedMinutes = Math.round(minutes);
  if (roundedMinutes < 1) return '< 1m';
  if (roundedMinutes < 60) return `${roundedMinutes}m`;
  const hours = Math.floor(roundedMinutes / 60);
  const remMinutes = roundedMinutes % 60;
  if (hours < 24) {
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatTradeTime(value: string): string {
  const timestampMs = Date.parse(value);
  return Number.isFinite(timestampMs)
    ? formatChartTime(timestampMs).slice(0, 16)
    : '--';
}

export function tradeEntryMs(trade: BitlangTrade): number {
  return Date.parse(trade.entryTime);
}

export function tradeExitMs(trade: BitlangTrade): number {
  return Date.parse(trade.exitTime);
}
