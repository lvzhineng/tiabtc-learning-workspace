import { positionPnl, type ReviewPosition } from './position-review-types';

export type EquityCurvePoint = {
  timeMs: number;
  symbol: string;
  side: 'long' | 'short';
  pnl: number;
  cumulative: number;
};

export type EquityCurveStats = {
  closed: ReviewPosition[];
  points: EquityCurvePoint[];
  /** Last cumulative value = sum of closed-trade positionPnl(). */
  totalPnl: number;
  /** Max of the cumulative series, including the 0 starting equity. */
  peak: number;
  /** Min of the cumulative series, including the 0 starting equity. */
  valley: number;
  /** Max peak-to-trough drawdown on the same series (always >= 0). */
  maxDrawdown: number;
};

/**
 * Closed-trade equity series shared by dashboard KPI, equity chart, and
 * sidebar totals.
 *
 * Definition:
 * - Include only `status === 'closed'` positions.
 * - Order by exit time (fallback: entry time).
 * - Each step adds `positionPnl()` (`netPnl ?? realizedPnl ?? 0`).
 * - Starting equity is 0.
 * - ATH / 峰值 = max(cumulative), 谷值 = min(cumulative).
 * - Max DD = max(peak_so_far - cumulative) over the same series.
 * - Cumulative net PnL / 当前净值 / 总盈亏 = last cumulative.
 */
export function buildEquityCurve(positions: ReviewPosition[]): EquityCurveStats {
  const closed = [...positions]
    .filter((item) => item.status === 'closed')
    .sort(
      (left, right) =>
        (left.exitTimeMs || left.entryTimeMs) -
        (right.exitTimeMs || right.entryTimeMs)
    );

  const points: EquityCurvePoint[] = [];
  let runningPnl = 0;
  let peak = 0;
  let valley = 0;
  let maxDrawdown = 0;

  for (const position of closed) {
    const pnl = positionPnl(position);
    runningPnl += pnl;
    if (runningPnl > peak) peak = runningPnl;
    if (runningPnl < valley) valley = runningPnl;
    const drawdown = peak - runningPnl;
    if (drawdown > maxDrawdown) maxDrawdown = drawdown;
    points.push({
      timeMs: position.exitTimeMs || position.entryTimeMs,
      symbol: position.chartSymbol,
      side: position.side,
      pnl,
      cumulative: runningPnl,
    });
  }

  return {
    closed,
    points,
    totalPnl: runningPnl,
    peak,
    valley,
    maxDrawdown,
  };
}

export function summarizePositions(positions: ReviewPosition[]) {
  const equity = buildEquityCurve(positions);
  let winCount = 0;
  let lossCount = 0;
  let totalWin = 0;
  let totalLoss = 0;
  let maxWin = 0;
  let maxLoss = 0;
  let totalFee = 0;
  let totalFunding = 0;
  let longCount = 0;
  let shortCount = 0;
  let longWinCount = 0;
  let longLossCount = 0;
  let shortWinCount = 0;
  let shortLossCount = 0;
  let longPnl = 0;
  let shortPnl = 0;
  let totalDurationMs = 0;
  let durationSamples = 0;

  for (const position of positions) {
    const pnl = positionPnl(position);
    totalFee += (position.openFee || 0) + (position.closeFee || 0);
    totalFunding += position.funding || 0;
    if (position.side === 'long') longCount += 1;
    else shortCount += 1;

    if (position.exitTimeMs && position.exitTimeMs > position.entryTimeMs) {
      totalDurationMs += position.exitTimeMs - position.entryTimeMs;
      durationSamples += 1;
    }

    if (position.status === 'open') continue;
    if (position.side === 'long') {
      longPnl += pnl;
      if (pnl > 0) longWinCount += 1;
      else if (pnl < 0) longLossCount += 1;
    } else {
      shortPnl += pnl;
      if (pnl > 0) shortWinCount += 1;
      else if (pnl < 0) shortLossCount += 1;
    }
    if (pnl > 0) {
      winCount += 1;
      totalWin += pnl;
      if (pnl > maxWin) maxWin = pnl;
    } else if (pnl < 0) {
      lossCount += 1;
      totalLoss += Math.abs(pnl);
      if (Math.abs(pnl) > maxLoss) maxLoss = Math.abs(pnl);
    }
  }

  let curWinStreak = 0;
  let curLossStreak = 0;
  let curLossAmount = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;
  let maxConsecutiveLossAmount = 0;
  for (const position of equity.closed) {
    const pnl = positionPnl(position);
    if (pnl > 0) {
      curWinStreak += 1;
      if (curWinStreak > maxWinStreak) maxWinStreak = curWinStreak;
      curLossStreak = 0;
      curLossAmount = 0;
    } else if (pnl < 0) {
      curLossStreak += 1;
      curLossAmount += Math.abs(pnl);
      if (curLossStreak > maxLossStreak) maxLossStreak = curLossStreak;
      if (curLossAmount > maxConsecutiveLossAmount) maxConsecutiveLossAmount = curLossAmount;
      curWinStreak = 0;
    } else {
      curWinStreak = 0;
      curLossStreak = 0;
      curLossAmount = 0;
    }
  }

  const decided = winCount + lossCount;
  const winRate = decided > 0 ? (winCount / decided) * 100 : 0;
  const profitFactor = totalLoss > 0 ? totalWin / totalLoss : null;
  const avgWin = winCount > 0 ? totalWin / winCount : 0;
  const avgLoss = lossCount > 0 ? totalLoss / lossCount : 0;
  const payoffRatio = avgLoss > 0 && winCount > 0 ? avgWin / avgLoss : null;
  const expectancy = decided > 0 ? (totalWin - totalLoss) / decided : 0;
  const feeDragRatio = totalWin > 0 ? (Math.abs(totalFee) / totalWin) * 100 : null;
  const longDecided = longWinCount + longLossCount;
  const shortDecided = shortWinCount + shortLossCount;
  const longWinRate = longDecided > 0 ? (longWinCount / longDecided) * 100 : 0;
  const shortWinRate = shortDecided > 0 ? (shortWinCount / shortDecided) * 100 : 0;
  const count = positions.length;
  const longRatio = count > 0 ? Math.round((longCount / count) * 100) : 0;
  const avgDurationMin =
    durationSamples > 0 ? Math.round(totalDurationMs / durationSamples / 60000) : 0;

  return {
    count,
    closedCount: equity.closed.length,
    totalPnl: equity.totalPnl,
    peakEquity: equity.peak,
    valleyEquity: equity.valley,
    maxDrawdown: equity.maxDrawdown,
    winCount,
    lossCount,
    winRate,
    profitFactor,
    avgWin,
    avgLoss,
    payoffRatio,
    expectancy,
    maxWin,
    maxLoss,
    maxWinStreak,
    maxLossStreak,
    maxConsecutiveLossAmount,
    feeDragRatio,
    totalFee,
    totalFunding,
    longCount,
    shortCount,
    longPnl,
    shortPnl,
    longWinRate,
    shortWinRate,
    longRatio,
    shortRatio: count > 0 ? 100 - longRatio : 0,
    avgDurationMin,
  };
}

export interface BehaviorSliceRow {
  key: string;
  label: string;
  count: number;
  winCount: number;
  lossCount: number;
  winRate: number;
  pnl: number;
}

const SHANGHAI_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  weekday: 'short',
  hour: '2-digit',
  hour12: false,
});

const WEEKDAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const WEEKDAY_CN: Record<string, string> = {
  Mon: '周一',
  Tue: '周二',
  Wed: '周三',
  Thu: '周四',
  Fri: '周五',
  Sat: '周六',
  Sun: '周日',
};

function getShanghaiWeekdayAndHour(timeMs: number): { weekday: string; hour: number } | null {
  if (!timeMs || Number.isNaN(timeMs)) return null;
  const date = new Date(timeMs);
  if (Number.isNaN(date.getTime())) return null;
  const parts = SHANGHAI_PARTS_FORMATTER.formatToParts(date);
  const weekday = parts.find((p) => p.type === 'weekday')?.value || '';
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  return { weekday, hour };
}

function toSliceRows(
  order: readonly { key: string; label: string }[],
  buckets: Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>
): BehaviorSliceRow[] {
  return order.map(({ key, label }) => {
    const data = buckets.get(key) || { count: 0, winCount: 0, lossCount: 0, pnl: 0 };
    const decided = data.winCount + data.lossCount;
    return {
      key,
      label,
      count: data.count,
      winCount: data.winCount,
      lossCount: data.lossCount,
      winRate: decided > 0 ? (data.winCount / decided) * 100 : 0,
      pnl: data.pnl,
    };
  });
}

export function buildBehaviorSlices(positions: ReviewPosition[]) {
  const closed = positions.filter((p) => p.status === 'closed');
  const sideBuckets = new Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>();
  const weekdayBuckets = new Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>();
  const sessionBuckets = new Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>();
  const durationBuckets = new Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>();

  const bump = (
    map: Map<string, { count: number; winCount: number; lossCount: number; pnl: number }>,
    key: string,
    pnl: number
  ) => {
    const cur = map.get(key) || { count: 0, winCount: 0, lossCount: 0, pnl: 0 };
    cur.count += 1;
    cur.pnl += pnl;
    if (pnl > 0) cur.winCount += 1;
    else if (pnl < 0) cur.lossCount += 1;
    map.set(key, cur);
  };

  for (const position of closed) {
    const pnl = positionPnl(position);
    bump(sideBuckets, position.side, pnl);

    const timeInfo = getShanghaiWeekdayAndHour(position.entryTimeMs);
    if (timeInfo) {
      if (WEEKDAY_CN[timeInfo.weekday]) {
        bump(weekdayBuckets, timeInfo.weekday, pnl);
      }
      const h = timeInfo.hour;
      const sessionKey =
        h >= 8 && h < 15
          ? 'asia'
          : h >= 15 && h < 21
            ? 'europe'
            : h >= 21 || h < 4
              ? 'us'
              : 'late';
      bump(sessionBuckets, sessionKey, pnl);
    }

    if (position.exitTimeMs && position.exitTimeMs > position.entryTimeMs) {
      const mins = (position.exitTimeMs - position.entryTimeMs) / 60000;
      const durKey =
        mins < 15
          ? 'm15'
          : mins < 60
            ? 'h1'
            : mins < 240
              ? 'h4'
              : mins < 1440
                ? 'd1'
                : 'gt1d';
      bump(durationBuckets, durKey, pnl);
    }
  }

  return {
    side: toSliceRows(
      [
        { key: 'long', label: '做多' },
        { key: 'short', label: '做空' },
      ],
      sideBuckets
    ),
    session: toSliceRows(
      [
        { key: 'asia', label: '亚盘 (08:00-15:00)' },
        { key: 'europe', label: '欧盘 (15:00-21:00)' },
        { key: 'us', label: '美盘 (21:00-04:00)' },
        { key: 'late', label: '盘后 (04:00-08:00)' },
      ],
      sessionBuckets
    ),
    weekday: toSliceRows(
      WEEKDAY_ORDER.map((k) => ({ key: k, label: WEEKDAY_CN[k] })),
      weekdayBuckets
    ),
    duration: toSliceRows(
      [
        { key: 'm15', label: '< 15 分钟' },
        { key: 'h1', label: '15 分钟 - 1 小时' },
        { key: 'h4', label: '1 - 4 小时' },
        { key: 'd1', label: '4 - 24 小时' },
        { key: 'gt1d', label: '> 24 小时' },
      ],
      durationBuckets
    ),
  };
}

export function formatDurationMinutes(minutes: number): string {
  if (minutes <= 0) return '—';
  if (minutes >= 1440) return `${(minutes / 1440).toFixed(1)} 天`;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rem = minutes % 60;
    return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  }
  return `${minutes} 分钟`;
}
