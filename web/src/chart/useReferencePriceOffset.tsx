import { useEffect, useMemo, useState } from 'react';
import type { Candlestick } from '@/domain/candle';
import { pricePrecision } from './chart-price';

const EMPTY: Candlestick[] = [];
const MINUTE = 60_000;
type Sample = { timeMs: number; price: number | null };
type MinuteLoader = (start: number, end: number, signal: AbortSignal) => Promise<Candlestick[]>;
type Estimate = { key: string; offset: number; minutes: number; precision: number };

function formatSignedOffset(offset: number, precision: number): string {
  const digits = Math.max(0, Math.min(10, Math.round(precision)));
  const text = Math.abs(offset).toFixed(digits).replace(/\.?0+$/, '');
  if (!text || Number(text) === 0) return '0';
  return `${offset > 0 ? '+' : '-'}${text}`;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export function estimateReferenceOffset(samples: Sample[], candles: Candlestick[]) {
  const bars = new Map(candles.map(bar => [bar.timestampMs, bar]));
  const byMinute = new Map<number, number[]>();
  for (const { timeMs, price } of samples) {
    const minute = Math.floor(timeMs / MINUTE) * MINUTE;
    const bar = bars.get(minute);
    if (price == null || !Number.isFinite(price) || price <= 0 || !bar) continue;
    const fraction = (timeMs - minute) / MINUTE;
    const reference = bar.open + (bar.close - bar.open) * fraction;
    if (!Number.isFinite(reference) || reference <= 0) continue;
    const differences = byMinute.get(minute) ?? [];
    differences.push(price - reference);
    byMinute.set(minute, differences);
  }
  const differences = Array.from(byMinute.values(), median);
  const precision = pricePrecision(samples.map(sample => sample.price));
  return {
    offset: differences.length ? Number(median(differences).toFixed(precision)) : 0,
    minutes: differences.length,
    precision,
  };
}

export function useReferencePriceOffset(
  candles: Candlestick[], ready: boolean, tradeVenue: string, instrument: string,
  candleVenue: string, samples: Sample[], loadMinutes: MinuteLoader
) {
  const reference = tradeVenue !== candleVenue.split(':')[0];
  // Keep the request stable when a parent recreates equivalent position objects.
  const { key, hasSamples } = useMemo(() => {
    const points = samples
      .filter(s => Number.isFinite(s.timeMs) && s.price != null && Number.isFinite(s.price) && s.price > 0)
      .map(s => [s.timeMs, s.price]).sort((a, b) => Number(a[0]) - Number(b[0]));
    return { key: JSON.stringify([tradeVenue, instrument, candleVenue, points]), hasSamples: points.length > 0 };
  }, [tradeVenue, instrument, candleVenue, samples]);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const enabled = ready && reference && candles.length > 0;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const points = (JSON.parse(key)[3] as [number, number][]).map(([timeMs, price]) => ({ timeMs, price }));
    async function lookup() {
      const bars: Candlestick[] = [];
      if (points.length) {
        const first = points[0].timeMs;
        const last = points[points.length - 1].timeMs;
        // Bound the work even for positions held for months.
        const windows = last - first <= 12 * 60 * MINUTE ? [[first, last]] : [[first, first], [last, last]];
        for (const [start, end] of windows) {
          if (controller.signal.aborted) return;
          try {
            bars.push(...await loadMinutes(start, end, controller.signal));
          } catch {
            // Other windows may still supply a matched minute.
          }
        }
      }
      if (!controller.signal.aborted) setEstimate({ key, ...estimateReferenceOffset(points, bars) });
    }
    void lookup();
    return () => controller.abort();
  }, [enabled, key, loadMinutes]);
  const current = enabled && estimate?.key === key ? estimate : null;
  const offset = current?.offset ?? 0;
  const displayedCandles = useMemo(() => {
    if (!ready) return EMPTY;
    if (!offset) return candles;
    return candles.map(bar => ({
      ...bar, open: bar.open + offset, high: bar.high + offset,
      low: bar.low + offset, close: bar.close + offset,
    }));
  }, [candles, offset, ready]);
  const offsetLabel = !enabled ? '' : !hasSamples
    ? ' · 缺少逐笔成交，显示原价' : !current ? ' · 正在校准'
    : current.minutes ? ` · 自动校准 ${formatSignedOffset(offset, current.precision)} 点`
    : ' · 缺少同分钟报价，显示原价';
  const offsetTitle = current?.minutes
    ? `匹配 ${current.minutes} 个成交分钟。按分钟开收价和成交时间估算参考价，按分钟取价差中位数。`
    : undefined;
  return { displayedCandles, offsetLabel, offsetTitle };
}
