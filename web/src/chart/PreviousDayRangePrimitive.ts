import type { Candlestick } from '@/domain/candle';

export function previousDayLevels(candles: Candlestick[]) {
  if (!candles.length) return [];
  let high = candles[0];
  let low = candles[0];
  for (const bar of candles) {
    if (bar.high > high.high) high = bar;
    if (bar.low < low.low) low = bar;
  }
  return [
    { timestampMs: high.timestampMs, price: high.high, title: '前日高', color: '#e05260' },
    { timestampMs: low.timestampMs, price: low.low, title: '前日低', color: '#269d8c' },
  ];
}
