import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChartEvent, CrosshairMovePayload } from '@tradecanvas/chart';
import type { ChartView } from './chart-view';
import { reviewEma } from './review-ema';
import type { Candlestick } from '@/domain/candle';
import { candlePricePrecision } from './chart-price';
import { calculateEma, EMA_COLORS, EMA_PERIODS, type EmaPeriod } from './ema';
import { loadEmaPreferences, saveEmaPreferences, type IndicatorScope } from './ema-preferences';
import { EmaIndicatorLegend } from './EmaIndicatorLegend';

type Values = Record<EmaPeriod, number | null>;
const emptyValues = (): Values => ({ 20: null, 60: null, 120: null });
const EMPTY_CANDLES: Candlestick[] = [];

export function EmaIndicators({ chart, chartOwner, candles, contextKey, scope,
  warmupCandles = EMPTY_CANDLES, ready = true, loading = false, warning, pricePrecision,
}: {
  chart: ChartView; chartOwner: RefObject<ChartView | null>; candles: Candlestick[];
  contextKey: string; scope: IndicatorScope; warmupCandles?: Candlestick[];
  ready?: boolean; loading?: boolean; warning?: string | null; pricePrecision?: number;
}) {
  const [preferences, setPreferences] = useState(() => loadEmaPreferences(scope));
  const [values, setValues] = useState<Values>(emptyValues);
  const effectivePrecision = useMemo(() => pricePrecision ?? candlePricePrecision(candles), [pricePrecision, candles]);
  const instances = useRef(new Map<EmaPeriod, string>());
  const hover = useRef<number | null>(null);

  useEffect(() => { saveEmaPreferences(scope, preferences); }, [scope, preferences]);

  useEffect(() => {
    const ids = new Map<EmaPeriod, string>();
    const engine = chart.engine;
    for (const period of EMA_PERIODS) {
      const id = engine.addIndicator(reviewEma.descriptor.id, { period });
      if (!id) continue;
      engine.updateIndicatorStyle(id, { colors: [EMA_COLORS[period]], lineWidths: [2] });
      ids.set(period, id);
    }
    instances.current = ids;
    return () => {
      if (chartOwner.current === chart) ids.forEach((id) => engine.removeIndicator(id));
    };
  }, [chart, chartOwner]);

  const firstMs = candles[0]?.timestampMs;
  useEffect(() => {
    hover.current = null;
    const history = firstMs == null ? [] : warmupCandles.filter((bar) => bar.timestampMs < firstMs);
    for (const [period, id] of instances.current) {
      const seed = calculateEma(history, period).at(-1)?.value ?? '';
      chart.engine.updateIndicator(id, { period, seed });
    }
  }, [chart, contextKey, warmupCandles, firstMs]);

  useEffect(() => {
    for (const [period, id] of instances.current) {
      chart.engine.setIndicatorVisible(id, ready && preferences.visibility[period]);
    }
  }, [chart, ready, preferences.visibility]);

  useEffect(() => {
    const engine = chart.engine;
    const refresh = () => {
      const time = hover.current ?? candles.at(-1)?.timestampMs;
      const next = emptyValues();
      if (time != null) {
        for (const [period, id] of instances.current) {
          next[period] = engine.getIndicatorOutput(id)?.values.get(time)?.value ?? null;
        }
      }
      setValues((previous) => EMA_PERIODS.every((period) => previous[period] === next[period]) ? previous : next);
    };
    const move = ({ payload }: ChartEvent<CrosshairMovePayload>) => {
      hover.current = payload.bar?.time ?? null;
      refresh();
    };
    const leave = () => { hover.current = null; refresh(); };
    engine.on('crosshairMove', move);
    engine.on('crosshairLeave', leave);
    // Parent supplies the revealed bars in its data effect.
    const frame = requestAnimationFrame(refresh);
    return () => {
      cancelAnimationFrame(frame);
      if (chartOwner.current !== chart) return;
      engine.off('crosshairMove', move);
      engine.off('crosshairLeave', leave);
    };
  }, [chart, chartOwner, candles, warmupCandles, ready, preferences.visibility]);

  const hiddenWarmupCount = useMemo(() => candles.length
    ? warmupCandles.filter((bar) => bar.timestampMs < candles[0].timestampMs).length : 0, [warmupCandles, candles]);
  return <EmaIndicatorLegend visibility={preferences.visibility} values={ready ? values : emptyValues()}
    precision={effectivePrecision} collapsed={preferences.collapsed} loading={loading} warning={warning}
    warmupCount={hiddenWarmupCount + candles.length}
    onToggle={(period) => setPreferences((current) => ({ ...current, visibility: { ...current.visibility, [period]: !current.visibility[period] } }))}
    onToggleAll={() => setPreferences((current) => {
      const visible = !EMA_PERIODS.every((period) => current.visibility[period]);
      return { ...current, visibility: { 20: visible, 60: visible, 120: visible } };
    })}
    onToggleCollapsed={() => setPreferences((current) => ({ ...current, collapsed: !current.collapsed }))} />;
}
