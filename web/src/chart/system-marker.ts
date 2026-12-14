export type SystemMarker = {
  time: number;
  position: 'aboveBar' | 'belowBar';
  color: string;
  shape: 'arrowUp' | 'arrowDown' | 'circle';
  text: string;
  size?: number;
};
import { timeframeMs } from './chart-time';
import { formatPrice } from './chart-price';
import type { TradePricePoint } from './TradePricePrimitive';
import type { Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';

export function buildVideoPublishedMarker(
  publishedTimeMs: number,
  titleOrDate: string,
  candles: Candlestick[],
  timeframe: ReviewTimeframe
): SystemMarker {
  const intervalMs = timeframeMs(timeframe);
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle].timestampMs + intervalMs <= publishedTimeMs) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const containingSeriesCandle = candles[low];
  const markerTimeMs =
    containingSeriesCandle?.timestampMs ?? publishedTimeMs;
  return {
    time: markerTimeMs,
    position: 'aboveBar',
    color: '#FACC15',
    shape: 'arrowDown',
    text: `🎬 发布: ${titleOrDate}`,
  };
}

export interface TradeMarkerEvent {
  timeMs: number;
  price: number | null;
  label: string;
  shortLabel: string;
  side: 'buy' | 'sell';
  key: string;
  color?: string;
}

/** Both review charts supply events sorted by time, independently of the list filters. */
export function buildTradeMarkers(
  events: TradeMarkerEvent[],
  selectedKeys: ReadonlySet<string>,
  selectedOpen: boolean,
  timeframe: ReviewTimeframe,
  candles: Candlestick[],
  displayedPricePrecision: number,
  showOtherMarkerLabels: boolean
): { markers: SystemMarker[]; pricePoints: TradePricePoint[] } {
  if (!candles.length) return { markers: [], pricePoints: [] };
  const interval = timeframeMs(timeframe);
  const markerTime = (eventTimeMs: number) => {
    if (!Number.isFinite(eventTimeMs)) return null;
    // Only attach events to their actual candle; unloaded ranges and gaps stay empty.
    let low = 0;
    let high = candles.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (candles[middle].timestampMs <= eventTimeMs) low = middle + 1;
      else high = middle;
    }
    const candle = candles[low - 1];
    if (!candle || eventTimeMs >= candle.timestampMs + interval) return null;
    return candle.timestampMs;
  };
  const markers: SystemMarker[] = [];
  let selectedInsertAt = 0;
  const pricePoints: TradePricePoint[] = [];
  const groupedMarkers = new Map<string, { marker: SystemMarker; count: number }>();
  // Search the sorted event index once; only visit events inside the loaded window.
  let low = 0;
  let high = events.length;
  const fromMs = candles[0].timestampMs;
  const toMs = candles[candles.length - 1].timestampMs + interval;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (events[middle].timeMs < fromMs) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < events.length && events[index].timeMs < toMs; index += 1) {
    const event = events[index];
    const time = markerTime(event.timeMs);
    if (time == null) continue;
    const selected = selectedKeys.has(event.key);
    const isBuy = event.side === 'buy';
    const color = event.color ?? (isBuy ? '#089981' : '#f23645');
    if (event.price != null && Number.isFinite(event.price) && event.price > 0) {
      pricePoints.push({
        time, price: event.price, selected,
        color,
      });
    }
    const marker: SystemMarker = {
      time,
      position: isBuy ? 'belowBar' : 'aboveBar',
      color,
      shape: isBuy ? 'arrowUp' : 'arrowDown',
      size: selected ? 1.5 : 1,
      text: selected
        ? `${event.label} ${formatPrice(event.price, displayedPricePrecision)}`
        : showOtherMarkerLabels ? event.shortLabel : '',
    };
    if (selectedKeys.size > 1 && selected) {
      const groupKey = `${time}:${event.side}:${event.label}`;
      const existing = groupedMarkers.get(groupKey);
      if (existing) {
        existing.count += 1;
        existing.marker.text = `${event.label} ×${existing.count}`;
        continue;
      }
      groupedMarkers.set(groupKey, { marker, count: 1 });
    }
    // Stack the selected trade nearest its candle even if earlier fills on
    // the same bar would otherwise push the price label outside the plot.
    if (markers.at(-1)?.time !== time) selectedInsertAt = markers.length;
    if (selected) markers.splice(selectedInsertAt++, 0, marker);
    else markers.push(marker);
  }
  if (selectedOpen && markerTime(Date.now()) != null) {
    markers.push({
      time: candles[candles.length - 1].timestampMs,
      position: 'aboveBar',
      color: '#60a5fa',
      shape: 'circle',
      text: '现在',
    });
  }
  // Event-to-candle mapping preserves time order; the last-candle marker is appended.
  return { markers, pricePoints };
}
