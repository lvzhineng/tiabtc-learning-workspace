import type { SimClosedStats, SimEquityPoint, SimPosition } from './sim-types';

// Snapshots are append-only in SQLite id order (replay times can go backwards).
// Keep an ordered pair of extrema per bucket. Doubling the stride bounds both
// append work and the SVG size without discarding the source for tooltips.
type Bucket = { min: number; max: number; peakBefore: number };
const MAX_BUCKETS = 2048;

export interface EquityIndex {
  points: readonly SimEquityPoint[];
  initial: number;
  stride: number;
  buckets: Bucket[];
  min: number;
  peak: number;
  maxDrawdownAmount: number;
  maxDrawdownPct: number;
}

function samePoint(a?: SimEquityPoint, b?: SimEquityPoint) {
  return !!a && !!b && a.id === b.id && a.createdAt === b.createdAt &&
    a.accountId === b.accountId && a.equity === b.equity && a.refId === b.refId &&
    a.timeMs === b.timeMs && a.eventType === b.eventType;
}

function mergeBuckets(a: Bucket, b: Bucket, points: readonly SimEquityPoint[]): Bucket {
  return {
    min: points[a.min].equity <= points[b.min].equity ? a.min : b.min,
    max: points[a.max].equity >= points[b.max].equity ? a.max : b.max,
    peakBefore: a.peakBefore,
  };
}

export function indexCurve(
  points: readonly SimEquityPoint[], initial: number, previous?: EquityIndex
): EquityIndex {
  const n = previous?.points.length ?? 0;
  const base = previous && previous.initial === initial && n > 0 && n <= points.length &&
    samePoint(previous.points[0], points[0]) && samePoint(previous.points[n - 1], points[n - 1])
    ? previous : undefined;
  if (base && n === points.length) return base;
  const start = Number.isFinite(initial) && initial > 0 ? initial : points[0]?.equity ?? 0;
  const index: EquityIndex = base ? { ...base, points, buckets: base.buckets.slice() } : {
    points, initial, stride: 1, buckets: [], min: start, peak: start,
    maxDrawdownAmount: 0, maxDrawdownPct: 0,
  };
  for (let i = base ? n : 0; i < points.length; i++) {
    const equity = points[i].equity;
    if (i === index.stride * MAX_BUCKETS) {
      const buckets = index.buckets;
      for (let j = 0; j < MAX_BUCKETS; j += 2) {
        buckets[j / 2] = mergeBuckets(buckets[j], buckets[j + 1], points);
      }
      buckets.length = MAX_BUCKETS / 2;
      index.stride *= 2;
    }
    const bucket = { min: i, max: i, peakBefore: index.peak };
    const k = Math.floor(i / index.stride);
    index.buckets[k] = i % index.stride === 0 ? bucket : mergeBuckets(index.buckets[k], bucket, points);
    if (!Number.isFinite(equity)) continue;
    index.min = Math.min(index.min, equity);
    index.peak = Math.max(index.peak, equity);
    const dd = index.peak - equity;
    index.maxDrawdownAmount = Math.max(index.maxDrawdownAmount, dd);
    if (index.peak > 0) index.maxDrawdownPct = Math.max(index.maxDrawdownPct, dd / index.peak * 100);
  }
  return index;
}

export function curveSampleIndices(index: EquityIndex, width: number): number[] {
  const { points, buckets } = index;
  if (!points.length) return [];
  const result = new Set([0]);
  const step = Math.max(1, Math.ceil(buckets.length / Math.max(1, width)));
  for (let i = 0; i < buckets.length; i += step) {
    let bucket = buckets[i];
    for (let j = i + 1; j < Math.min(i + step, buckets.length); j++) {
      bucket = mergeBuckets(bucket, buckets[j], points);
    }
    result.add(Math.min(bucket.min, bucket.max));
    result.add(Math.max(bucket.min, bucket.max));
  }
  result.add(points.length - 1);
  return [...result];
}

export function curvePeakAt(index: EquityIndex, i: number): number {
  if (i >= index.points.length) return index.peak;
  const k = Math.floor(i / index.stride);
  let peak = index.buckets[k].peakBefore;
  for (let j = k * index.stride; j <= i; j++) peak = Math.max(peak, index.points[j].equity);
  return peak;
}

function emptyTotals() {
  return { tradeCount: 0, winCount: 0, lossCount: 0, grossWin: 0, grossLoss: 0, totalFees: 0, realizedPnl: 0 };
}

export interface SimHistory {
  curve: EquityIndex;
  totals: ReturnType<typeof emptyTotals>;
  newest?: SimPosition;
  oldest?: SimPosition;
}

function sameClose(a?: SimPosition, b?: SimPosition) {
  return a === b || (!!a && !!b && a.id === b.id && a.realizedPnl === b.realizedPnl &&
    a.openFee === b.openFee && a.closeFee === b.closeFee);
}

export function updateSimHistory(
  closed: readonly SimPosition[], initial: number, points: readonly SimEquityPoint[], previous?: SimHistory
): SimHistory {
  const curve = indexCurve(points, initial, previous?.curve);
  const priorCount = previous?.totals.tradeCount ?? 0;
  const added = closed.length - priorCount;
  // Closed rows are newest first, but another instrument may close at an
  // earlier replay time. Only extend the totals for a verified new prefix.
  let extend = !!previous && added >= 0 && previous.curve.initial === initial &&
    (!priorCount || (sameClose(previous.newest, closed[added]) && sameClose(previous.oldest, closed.at(-1)))) &&
    samePoint(points[0], previous.curve.points[0]) &&
    samePoint(points[previous.curve.points.length - 1], previous.curve.points.at(-1));
  if (extend && previous && added > 0) {
    const ids = new Set<string>();
    for (let i = previous.curve.points.length; i < points.length; i++) {
      const point = points[i];
      if (point.refId && ['TP', 'SL', 'TP_SL_CONFLICT_SL', 'LIQUIDATION', 'MANUAL', 'ARCHIVE_CLOSE'].includes(point.eventType)) {
        ids.add(point.refId);
      }
    }
    extend = ids.size === added && closed.slice(0, added).every(p => ids.has(p.id));
  }
  const totals = extend && previous ? { ...previous.totals } : emptyTotals();
  const count = extend ? added : closed.length;
  for (let i = 0; i < count; i++) {
    const pos = closed[i];
    const pnl = Number.isFinite(pos.realizedPnl) ? pos.realizedPnl : 0;
    totals.tradeCount++;
    totals.realizedPnl += pnl;
    totals.totalFees += (Number.isFinite(pos.openFee) ? pos.openFee : 0) +
      (Number.isFinite(pos.closeFee) ? pos.closeFee : 0);
    if (pnl > 0) {
      totals.winCount++;
      totals.grossWin += pnl;
    } else if (pnl < 0) {
      totals.lossCount++;
      totals.grossLoss -= pnl;
    }
  }
  return { curve, totals, newest: closed[0], oldest: closed.at(-1) };
}

export function statsWithLiveEquity({ totals, curve }: SimHistory, equity?: number): SimClosedStats {
  const { tradeCount, winCount, lossCount, grossWin, grossLoss, totalFees, realizedPnl } = totals;
  const dd = equity != null && Number.isFinite(equity) ? Math.max(0, curve.peak - equity) : 0;
  return {
    tradeCount, winCount, lossCount, totalFees, realizedPnl,
    winRatePct: tradeCount ? winCount / tradeCount * 100 : 0,
    profitFactor: grossLoss ? grossWin / grossLoss : null,
    avgWin: winCount ? grossWin / winCount : 0,
    avgLoss: lossCount ? grossLoss / lossCount : 0,
    maxDrawdownAmount: Math.max(curve.maxDrawdownAmount, dd),
    maxDrawdownPct: Math.max(curve.maxDrawdownPct, curve.peak > 0 ? dd / curve.peak * 100 : 0),
  };
}
