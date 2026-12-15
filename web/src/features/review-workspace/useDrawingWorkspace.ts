import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as serverDrawingApi from '@/api/drawing-api';
import * as cfdDrawingApi from '@/api/cfd-drawing-api';
import { reviewSessionDrawingApi } from '@/api/review-session-api';
import {
  deleteBitlangDrawing, fetchBitlangDrawings, saveBitlangDrawing, type BitlangDrawingScope,
} from '@/api/bitlang-review-api';
import {
  deletePositionDrawing, fetchPositionDrawings, savePositionDrawing, type PositionDrawingScope,
} from '@/api/position-review-api';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { deserializeDrawing, serializeDrawing } from '@/features/drawings/drawing-engine';
import type { DrawingToolState } from '@/features/drawings/drawing-types';
import { toast } from '@/ui/feedback/toast';

const DRAWING_SCOPE = '__global__';
type DrawingPersistence = 'server' | 'memory' | 'position' | 'bitlang' | 'cfd' | 'session';
type ExtraDrawingScope = PositionDrawingScope | BitlangDrawingScope | { reviewSessionId: string };

export function useDrawingWorkspace(
  symbol: string,
  timeframe: ReviewTimeframe,
  persistence: DrawingPersistence = 'server',
  extraScope?: ExtraDrawingScope,
  suspended = false,
  loadEnabled = true
) {
  const reviewSessionId = extraScope && 'reviewSessionId' in extraScope ? extraScope.reviewSessionId : '';
  const [drawingSaveCount, setDrawingSaveCount] = useState(0);
  const onDrawingMutation = useCallback((delta: 1 | -1) => setDrawingSaveCount((count) => Math.max(0, count + delta)), []);
  const sessionApi = useMemo(() => reviewSessionDrawingApi(reviewSessionId, onDrawingMutation), [reviewSessionId, onDrawingMutation]);
  const { deleteDrawing, fetchDrawings, saveDrawing } =
    persistence === 'session' ? sessionApi : persistence === 'cfd' ? cfdDrawingApi : serverDrawingApi;
  const positionVenue =
    extraScope && 'venue' in extraScope ? extraScope.venue : '';
  const positionId =
    extraScope && 'positionId' in extraScope ? extraScope.positionId : '';
  const bitlangTradeId =
    extraScope && 'tradeId' in extraScope ? extraScope.tradeId : '';
  const drawingWorkspaceKey =
    persistence === 'session'
      ? `session:${reviewSessionId}:${symbol}`
      : persistence === 'memory'
      ? `${persistence}:${symbol}:${timeframe}`
      : persistence === 'position'
        ? `${persistence}:${positionVenue}:${positionId}:${symbol}`
        : persistence === 'bitlang'
          ? `${persistence}:${bitlangTradeId}:${symbol}`
          : `${persistence}:${symbol}`;
  const [drawings, setDrawings] = useState<DrawingToolState[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [hydratedWorkspaceKey, setHydratedWorkspaceKey] = useState('');
  const ready = loadEnabled && hydratedWorkspaceKey === drawingWorkspaceKey && !suspended;
  const confirmed = useRef(new Map<string, DrawingToolState>());
  const pending = useRef(new Map<string, Promise<void>>());
  const revision = useRef(0);
  const loadInterval = useRef(timeframe);
  loadInterval.current = timeframe;

  useEffect(() => {
    const controller = new AbortController();
    const epoch = ++revision.current;
    pending.current = new Map();
    confirmed.current = new Map();
    setDrawings([]);
    setSelectedDrawingId(null);
    setHydratedWorkspaceKey('');
    if (!loadEnabled) return;
    const interval = loadInterval.current;
    const { signal } = controller;
    const request = persistence === 'memory' ? Promise.resolve([])
      : persistence === 'position' ? fetchPositionDrawings({ venue: positionVenue, positionId }, symbol, interval, signal)
      : persistence === 'bitlang' ? fetchBitlangDrawings({ tradeId: bitlangTradeId }, symbol, interval, signal)
      : fetchDrawings(DRAWING_SCOPE, symbol, interval, signal);
    void request.then((rows) => {
      if (signal.aborted || revision.current !== epoch) return;
      const loaded = rows.map(deserializeDrawing).filter((item) => item.symbol === symbol);
      confirmed.current = new Map(loaded.map((item) => [item.id, item]));
      setDrawings(loaded);
      setHydratedWorkspaceKey(drawingWorkspaceKey);
    }).catch(() => {
      if (!signal.aborted) toast.error('加载画图失败，已暂停画图编辑，请刷新页面后重试');
    });
    return () => { controller.abort(); revision.current++; };
  }, [drawingWorkspaceKey, persistence, loadEnabled, symbol, positionVenue, positionId, bitlangTradeId, fetchDrawings]);

  // Native undo/redo, group edits and erasing use the same ordered, per-id
  // write queue. A response from a previous trade must never touch this view.
  const mutate = useCallback((id: string, drawing: DrawingToolState | null) => {
    if (!ready) return;
    const epoch = revision.current;
    const queue = pending.current;
    const replace = (row?: DrawingToolState | null) => setDrawings((rows) =>
      !row ? rows.filter((item) => item.id !== id)
        : rows.some((item) => item.id === id)
          ? rows.map((item) => item.id === id ? row : item) : [...rows, row]);
    replace(drawing);
    if (persistence === 'memory') return;
    const operation = (queue.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (drawing) {
        const payload = serializeDrawing(drawing);
        const result = persistence === 'position' ? await savePositionDrawing({ venue: positionVenue, positionId }, payload)
          : persistence === 'bitlang' ? await saveBitlangDrawing({ tradeId: bitlangTradeId }, payload)
          : await saveDrawing(payload);
        if (revision.current === epoch) confirmed.current.set(id, deserializeDrawing(result));
      } else {
        if (persistence === 'position') await deletePositionDrawing({ venue: positionVenue, positionId }, symbol, timeframe, id);
        else if (persistence === 'bitlang') await deleteBitlangDrawing({ tradeId: bitlangTradeId }, symbol, timeframe, id);
        else await deleteDrawing(id, DRAWING_SCOPE, symbol, timeframe);
        if (revision.current === epoch) confirmed.current.delete(id);
      }
    });
    queue.set(id, operation);
    void operation.catch((reason: unknown) => {
      if (revision.current === epoch && queue.get(id) === operation) replace(confirmed.current.get(id));
      toast.error('保存画图记录失败，' + (reason instanceof Error ? reason.message : '请检查网络'));
    }).finally(() => {
      if (queue.get(id) === operation) queue.delete(id);
    });
  }, [ready, persistence, positionVenue, positionId, bitlangTradeId, symbol, timeframe, saveDrawing, deleteDrawing]);

  const flushDrawingSaves = useCallback(async () => {
    const queue = pending.current;
    const waiting = queue.size > 0;
    while (queue.size) await Promise.all(queue.values());
    await sessionApi.flushMutations();
    if (waiting) await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, [sessionApi]);

  // Keep the workspace object referentially stable so memoized chart panels can
  // skip re-rendering unless drawings or readiness actually change.
  return useMemo(() => ({
    key: drawingWorkspaceKey, ready, drawings, mutate, selectedDrawingId, setSelectedDrawingId,
    flushDrawingSaves, savingDrawings: drawingSaveCount > 0,
  }), [drawingWorkspaceKey, ready, drawings, mutate, selectedDrawingId, flushDrawingSaves, drawingSaveCount]);
}

export type DrawingWorkspace = ReturnType<typeof useDrawingWorkspace>;
