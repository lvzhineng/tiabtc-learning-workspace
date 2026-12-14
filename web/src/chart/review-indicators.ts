import type { Chart, IndicatorPlugin } from '@tradecanvas/chart';
import { defineIndicator, type SnapshotIndicator } from '@tradecanvas/core';
import { readLocalUiState, writeLocalUiState } from '@/ui/persistence/local-ui-state';
import { loadEmaPreferences, type IndicatorScope } from './ema-preferences';
import { EMA_COLORS, EMA_PERIODS } from './ema';

const emaGroup = defineIndicator({
  id: 'review-ema', name: 'EMA 均线组', shortName: 'EMA', placement: 'overlay', category: 'movingAverages',
  inputs: {
    fast: { default: 20, label: '短期', kind: 'int', min: 1 },
    medium: { default: 60, label: '中期', kind: 'int', min: 1 },
    slow: { default: 120, label: '长期', kind: 'int', min: 1 },
  },
  plots: [
    { key: 'fast', title: '短期', color: 0 },
    { key: 'medium', title: '中期', color: 1 },
    { key: 'slow', title: '长期', color: 2 },
  ],
  calculate: ({ bars, inputs, ta }) => ({
    fast: ta.ema(bars.close, inputs.fast),
    medium: ta.ema(bars.close, inputs.medium),
    slow: ta.ema(bars.close, inputs.slow),
  }),
});

function groupStyle(lines?: SnapshotIndicator[]) {
  return {
    colors: EMA_PERIODS.map((period, i) => lines?.[i].style?.colors?.[0] ?? EMA_COLORS[period]),
    lineWidths: EMA_PERIODS.map((_, i) => lines?.[i].style?.lineWidths?.[0] ?? 2),
  };
}

// Only migrate the old close-price trio. Leave standalone/custom studies
// and any EMA used as another indicator's input untouched.
function groupDefaultEmas(saved: SnapshotIndicator[]) {
  if (saved.some(item => item.id === emaGroup.descriptor.id)) return saved;
  const lines: SnapshotIndicator[] = [];
  for (const period of EMA_PERIODS) {
    const line = saved.find(item => item.id === 'ema' && item.params.period === period
      && (item.params.source ?? 'close') === 'close' && !item.pane && !item.intervals && !item.scale);
    if (!line || saved.some(item => Object.values(item.params).some(value =>
      typeof value === 'string' && value.startsWith(`ind:${line.instanceId}:`)))) return saved;
    lines.push(line);
  }
  const group = { ...lines[0], id: emaGroup.descriptor.id, params: emaGroup.descriptor.defaultConfig,
    visible: lines.some(line => line.visible !== false), style: groupStyle(lines) };
  return saved.filter(item => !lines.slice(1).includes(item)).map(item => item === lines[0] ? group : item);
}

/** Save just the native indicator template. Chart layouts also contain
 * drawings and market context that belong to a different persistence scope. */
export function restoreIndicators(chart: Chart, scope: IndicatorScope) {
  chart.registerIndicator(emaGroup);
  const key = 'tiabtc-tradecanvas-indicators-' + scope + '-v1';
  const saved = readLocalUiState(key).indicators;
  const available = new Set(chart.getAvailableIndicators().map((item) => item.id));
  const valid = (item: unknown): item is SnapshotIndicator => {
    if (!item || typeof item !== 'object') return false;
    const row = item as SnapshotIndicator;
    return available.has(row.id) && typeof row.instanceId === 'string'
      && Boolean(row.params) && typeof row.params === 'object' && !Array.isArray(row.params);
  };
  const defaults = () => {
    const { visibility } = loadEmaPreferences(scope);
    const id = chart.addIndicator(emaGroup.descriptor.id);
    if (!id) return;
    chart.updateIndicatorStyle(id, groupStyle());
    chart.setIndicatorVisible(id, EMA_PERIODS.some(period => visibility[period]));
  };
  if (Array.isArray(saved) && saved.every(valid)) {
    try { chart.applyIndicatorSetup(groupDefaultEmas(saved)); }
    catch { chart.removeIndicators(chart.getIndicatorSetup().map((item) => item.instanceId)); defaults(); }
  } else defaults();

  let pending = false;
  const save = () => {
    if (!pending) return;
    pending = false;
    const indicators = chart.getIndicatorSetup().filter((item) => item.id !== reviewBounds.descriptor.id);
    writeLocalUiState(key, { indicators });
  };
  const changed = () => {
    if (!pending) { pending = true; queueMicrotask(save); }
  };
  const events = ['indicatorAdd', 'indicatorRemove', 'indicatorChange', 'paneResize', 'paneChange'] as const;
  events.forEach((event) => chart.on(event, changed));
  return () => {
    events.forEach((event) => chart.off(event, changed));
    save();
  };
}

// Include known session extremes and plan prices in auto-fit without adding
// synthetic candles, changing indicator inputs or touching the time scale.
export const reviewBounds: IndicatorPlugin = {
  descriptor: {
    id: 'review-bounds', name: '复盘价格范围', placement: 'overlay',
    defaultConfig: { min: 0, max: 0 },
  },
  calculate(data, { params }) {
    const bounds = { min: Number(params.min), max: Number(params.max) };
    return { series: Array(data.length).fill(bounds), values: new Map() };
  },
  render() {},
};
