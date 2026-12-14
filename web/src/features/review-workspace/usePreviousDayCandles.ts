import { useEffect, useMemo, useState } from 'react';
import { fetchUsSessionCandles } from '@/api/cfd-api';
import { isCompleteMinuteSession, type Candlestick } from '@/domain/candle';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { aggregateUsSession } from '@/features/replay/us-day-replay';
import { getPreviousUsEquitySession } from '@/features/replay/us-equity-session';

const EMPTY_CANDLES: Candlestick[] = [];
type Result = { key: string; candles: Candlestick[]; warning: string | null };

/** One previous trading session, loaded independently so today's replay can start immediately. */
export function usePreviousDayCandles(symbol: string, interval: ReviewTimeframe, date: string | null, enabled: boolean) {
  const session = useMemo(() => date ? getPreviousUsEquitySession(date) : null, [date]);
  const key = session ? `${symbol}:${session.date}` : null;
  const [result, setResult] = useState<Result | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (!enabled || !key || !session) return;
    const controller = new AbortController();
    void fetchUsSessionCandles(symbol, session.fromMs, session.toMs, controller.signal).then((batch) => {
      if (controller.signal.aborted) return;
      const complete = isCompleteMinuteSession(batch.candles, session);
      const warning = batch.warning || (!complete ? '前一交易日行情不完整，暂不显示前日K线、高低点。' : null);
      setResult({ key, candles: warning ? EMPTY_CANDLES : batch.candles, warning });
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setResult({ key, candles: EMPTY_CANDLES,
        warning: `前日行情加载失败：${cause instanceof Error ? cause.message : '请重试'}` });
    });
    return () => controller.abort();
  }, [enabled, key, session, symbol, retryToken]);

  const current = key && result?.key === key ? result : null;
  const candles = useMemo(() => aggregateUsSession(current?.candles ?? EMPTY_CANDLES, interval), [current, interval]);
  return { candles, loading: Boolean(key && !current), warning: current?.warning ?? null,
    retry: () => { setResult(null); setRetryToken((value) => value + 1); } };
}
