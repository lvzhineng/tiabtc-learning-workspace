import { memo, useEffect, useRef, useState } from 'react';
import { Shuffle } from 'lucide-react';
import type { ReviewTimeframe } from '@/domain/timeframe';
import { toast } from '@/ui/feedback/toast';
import { pickRandomReplayTime } from './random-replay';
import { pickRandomUsDay, supportsUsDayReplay, type UsDayReplay } from './us-day-replay';

interface Props {
  market: 'perpetual' | 'cfd';
  symbol: string;
  timeframe: ReviewTimeframe;
  disabled: boolean;
  onBegin: () => void;
  onStart: (symbol: string, cursorTimeMs: number) => void;
  onStartDay?: (symbol: string, session: UsDayReplay) => void;
}

export const RandomReplayControl = memo(function RandomReplayControl({
  market,
  symbol,
  timeframe,
  disabled,
  onBegin,
  onStart,
  onStartDay,
}: Props) {
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState('');
  const requestRef = useRef<AbortController | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);
  const isUsDay = market === 'cfd' && supportsUsDayReplay(symbol) && Boolean(onStartDay);

  const startRandomReplay = async (singleDay = false) => {
    if (disabled || requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setPending(true);
    setProgress('正在准备抽取…');
    onBegin();
    try {
      if (singleDay && onStartDay) {
        const session = await pickRandomUsDay(symbol, controller.signal, '1', (message) => {
          if (!controller.signal.aborted) setProgress(message);
        });
        if (!controller.signal.aborted) onStartDay(symbol, session);
      } else {
        const result = await pickRandomReplayTime(market, symbol, timeframe, controller.signal);
        if (!controller.signal.aborted) onStart(symbol, result.cursorTimeMs);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        toast.error(cause instanceof Error ? cause.message : '随机复盘加载失败，请重试');
      }
    } finally {
      if (!controller.signal.aborted) {
        requestRef.current = null;
        setPending(false);
      }
    }
  };

  return (
    <div className="random-replay-control" aria-busy={pending}>
      {isUsDay && (
        <button
          type="button"
          className="ui-btn tv-toolbar-btn"
          disabled={disabled || pending}
          title="随机抽取近 1 年内完整美股交易日，纽约 09:30 开始、16:00 结束；跳过休市、提前收盘与缺失行情"
          onClick={() => void startRandomReplay(true)}
        >
          <Shuffle size={13} />
          <span>随机美股一天</span>
        </button>
      )}
      <button
        type="button"
        className="ui-btn tv-toolbar-btn"
        disabled={disabled || pending}
        onClick={() => void startRandomReplay()}
        title={`从 ${symbol} 的历史日期随机选取已收盘 K 线，不扫描全部历史；按右方向键逐根推进`}
      >
        <Shuffle size={13} />
        <span>随机复盘</span>
      </button>
      {pending && (
        <button
          type="button"
          className="ui-btn tv-toolbar-btn"
          onClick={() => {
            requestRef.current?.abort();
            requestRef.current = null;
            setPending(false);
          }}
        >
          取消抽取
        </button>
      )}
      {pending && <span className="random-replay-progress" role="status">{progress}</span>}
    </div>
  );
});
