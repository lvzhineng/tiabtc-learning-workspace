import { useEffect, useRef } from 'react';
import type { Chart, DrawingState } from '@tradecanvas/chart';
import type { ReviewTimeframe } from '@/domain/timeframe';
import type { DrawingWorkspace } from '@/features/review-workspace/useDrawingWorkspace';
import type { DrawingToolState } from '@/features/drawings/drawing-types';

const tools: Record<string, string> = {
  TrendLine: 'trendLine', HorizontalLine: 'horizontalLine', HorizontalRay: 'horizontalRay',
  VerticalLine: 'verticalLine', FibRetracement: 'fibRetracement', Ray: 'ray',
  ExtendedLine: 'extendedLine', Arrow: 'arrow', Rectangle: 'rectangle', ParallelChannel: 'parallelChannel',
  'date-price-range': 'dateAndPriceRange', path: 'path', brush: 'brush', 'text-annotation': 'text',
  'rotated-rectangle': 'rotatedRectangle', 'fixed-range-volume-profile': 'volumeProfileRange',
};
const storageTools = new Map(Object.entries(tools).map(([key, type]) => [type, key]));

function signature({ id, anchors, ...options }: DrawingState) {
  return JSON.stringify([id, anchors, options]);
}

function toNative(row: DrawingToolState): DrawingState | null {
  const saved = row.extra?.tradeCanvas as Omit<DrawingState, 'id' | 'anchors'> | undefined;
  const anchors = row.points.map(({ timestampMs, price }) => ({ time: timestampMs, price }));
  if (saved && typeof saved.type === 'string' && saved.style) return { ...saved, id: row.id, anchors };
  const type = row.toolType;
  const state: DrawingState = {
    id: row.id, type: tools[type], anchors, locked: Boolean(row.locked), visible: true,
    name: row.text || undefined,
    style: { color: row.color || '#2962ff', lineWidth: row.lineWidth || 2, text: row.text,
      lineStyle: row.extra?.lineStyle === 'dashed' ? 'dashed' : 'solid' },
  };
  if (type === 'arrow-mark-up' || type === 'arrow-mark-down') {
    state.type = 'arrowMark';
    state.options = { direction: type === 'arrow-mark-up' ? 'up' : 'down' };
  } else if (type === 'half-retracement' || type === 'negative-half-retracement') {
    state.type = 'fibRetracement';
    state.options = { levels: [0, type === 'half-retracement' ? 0.5 : -0.5, 1].map((value) => ({ value, visible: true })) };
  } else if ((type === 'long-position' || type === 'short-position') && anchors.length >= 3) {
    const [entry, target, stop] = anchors;
    state.type = 'riskReward';
    state.anchors = [entry, { time: Math.max(stop.time, target.time), price: stop.price }];
    const risk = Math.abs(stop.price - entry.price);
    state.options = { rewardRatio: risk ? Math.abs(target.price - entry.price) / risk : 2 };
  }
  return state.type ? state : null;
}

function fromNative(state: DrawingState, symbol: string, interval: ReviewTimeframe): DrawingToolState {
  const { id, anchors, ...native } = structuredClone(state);
  // Preserve native tool settings in options. Standard price drawings retain
  // the existing geometric representation for older workspace versions.
  const normal = !state.paneId && !['anchoredText', 'anchoredNote'].includes(state.type)
    && anchors.every((point) => point.price > 0 && point.time > 0);
  const kind = state.type === 'arrowMark'
    ? state.options?.direction === 'down' ? 'arrow-mark-down' : 'arrow-mark-up'
    : storageTools.get(state.type);
  const toolType = normal && kind && anchors.length <= 500 ? kind : 'TradeCanvas';
  return {
    id, videoId: '__global__', symbol, interval, toolType,
    points: anchors.map(({ time, price }) => ({ timestampMs: time, price })),
    text: state.style.text, locked: state.locked, color: state.style.color, lineWidth: state.style.lineWidth,
    extra: { tradeCanvas: native },
  };
}

/** TradeCanvas owns tools, selection and undo. Only user changes cross the
 * storage boundary. Loading a scope never writes converted legacy records. */
export function useNativeDrawings(chart: Chart | undefined, workspace: DrawingWorkspace | undefined,
  symbol: string, interval: ReviewTimeframe) {
  const current = useRef({ workspace, symbol, interval });
  current.current = { workspace, symbol, interval };
  const previous = useRef(new Map<string, string>());
  // TradeCanvas uses a page-local counter. Public drawings have a global
  // primary key, so a new tab must never reuse another symbol's drawing id.
  const storedIds = useRef(new Map<string, string>());
  const nativeIds = useRef(new Map<string, string>());
  const synced = useRef<DrawingToolState[] | null>(null);

  useEffect(() => {
    if (!chart || !workspace?.ready) return;
    const rows = workspace.drawings;
    if (synced.current === rows) return;
    synced.current = rows;
    const native = rows.map((row) => {
      const id = nativeIds.current.get(row.id) ?? row.id;
      storedIds.current.set(id, row.id);
      return toNative({ ...row, id });
    }).filter((item): item is DrawingState =>
      item !== null && Boolean(chart.getDrawingToolDescriptor(item.type)));
    const same = native.length === previous.current.size &&
      native.every((item) => previous.current.get(item.id) === signature(item));
    if (same) return;
    chart.setDrawings(native);
    previous.current = new Map(chart.getDrawings().map((item) => [item.id, signature(item)]));
  }, [chart, workspace?.ready, workspace?.drawings]);

  useEffect(() => {
    if (!chart) return;
    const key = workspace?.key;
    let disposed = false;
    let scheduled = false;
    const commit = () => {
      scheduled = false;
      const { workspace: store, symbol, interval } = current.current;
      if (disposed || !store?.ready || key !== store.key) return;
      const before = previous.current;
      const next = new Map<string, string>();
      for (const item of chart.getDrawings()) {
        const fingerprint = signature(item);
        next.set(item.id, fingerprint);
        if (before.get(item.id) === fingerprint) continue;
        const id = storedIds.current.get(item.id) ?? crypto.randomUUID();
        storedIds.current.set(item.id, id);
        nativeIds.current.set(id, item.id);
        store.mutate(id, fromNative({ ...item, id }, symbol, interval));
      }
      for (const id of before.keys()) if (!next.has(id)) store.mutate(storedIds.current.get(id) ?? id, null);
      previous.current = next;
    };
    const schedule = () => {
      if (!scheduled) { scheduled = true; queueMicrotask(commit); }
    };
    const select = ({ payload }: { payload: { primary: string | null } }) =>
      current.current.workspace?.setSelectedDrawingId(payload.primary && (storedIds.current.get(payload.primary) ?? payload.primary));
    const events = ['drawingCreate', 'drawingUpdate', 'drawingRemove'] as const;
    // 3.13 records a drag in undo history without emitting drawingUpdate.
    // Read the final anchors once on release, never on pointer movement.
    const finishDrag = () => { if (chart.getSelectedDrawingId()) schedule(); };
    window.addEventListener('pointerup', finishDrag, true);
    events.forEach((event) => chart.on(event, schedule));
    chart.on('drawingSelect', select);
    return () => {
      disposed = true;
      window.removeEventListener('pointerup', finishDrag, true);
      events.forEach((event) => chart.off(event, schedule));
      chart.off('drawingSelect', select);
    };
  }, [chart, workspace?.key]);
}
