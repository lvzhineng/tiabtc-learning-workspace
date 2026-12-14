import type { ChartView } from '@/chart/chart-view';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { TIMEFRAME_SECONDS_MAP } from '@/domain/timeframe';

export function parseVideoPublishedTimeMs(dateStr: string, timeStr?: string): number {
  const cleanDate = dateStr.trim();
  if (!cleanDate) return Date.now();

  const cleanTime = timeStr ? timeStr.trim() : '';

  if (cleanTime) {
    // If timezone offset (e.g. -07:00, +08:00, Z) is included
    if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(cleanTime)) {
      const parsed = Date.parse(`${cleanDate}T${cleanTime}`);
      if (!Number.isNaN(parsed)) return parsed;
    }

    // If no timezone offset, assume Beijing Time (UTC+8)
    const parsedBeijing = Date.parse(`${cleanDate}T${cleanTime}+08:00`);
    if (!Number.isNaN(parsedBeijing)) return parsedBeijing;
  }

  // Fallback: Midnight Beijing Time
  const defaultParsed = Date.parse(`${cleanDate}T00:00:00+08:00`);
  return !Number.isNaN(defaultParsed) ? defaultParsed : Date.now();
}

export function formatChartTime(
  timestampMs: number,
  _timeframe: ReviewTimeframe = '60'
): string {
  const date = new Date(timestampMs);
  const parts = shanghaiParts(date);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.weekday}`;
}

export function formatChartTickTime(
  timestampMs: number,
  timeframe: ReviewTimeframe
): string {
  const parts = shanghaiParts(new Date(timestampMs));
  if (timeframe === 'D' || timeframe === 'W') {
    return `${parts.year.slice(2)}-${parts.month}-${parts.day}`;
  }
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function timeframeMs(timeframe: ReviewTimeframe): number {
  return (TIMEFRAME_SECONDS_MAP[timeframe] || 300) * 1000;
}

/** Resolve empty space past the last bar at the selected interval. */
export function coordinateToChartTimestampMs(
  chart: ChartView,
  coordinate: number,
  lastCandleTimestampMs: number | undefined,
  timeframe: ReviewTimeframe
): number | null {
  const chartTime = chart.coordinateToTime(coordinate);
  if (chartTime !== null) return chartTime;
  if (lastCandleTimestampMs === undefined) return null;

  const logical = chart.coordinateToLogical(coordinate);
  const lastCoordinate = chart.timeToCoordinate(
    lastCandleTimestampMs
  );
  if (logical === null || lastCoordinate === null) return null;

  const lastLogical = chart.coordinateToLogical(lastCoordinate);
  if (lastLogical === null) return null;

  return (
    lastCandleTimestampMs +
    Math.round(logical - lastLogical) * timeframeMs(timeframe)
  );
}

const shanghaiClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
});

function shanghaiParts(
  date: Date
): Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'weekday', string> {
  const parts = shanghaiClock.formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour');
  const minute = get('minute');

  const weekday = get('weekday');

  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
  };
}
