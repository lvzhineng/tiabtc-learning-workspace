import { useEffect, useState } from 'react';
import { Link2 } from 'lucide-react';
import { toast } from '@/ui/feedback/toast';

type RecordTarget = { venue: string; positionId: string } | { tradeId: string };

export function CopyRecordLink({ target }: { target: RecordTarget }) {
  return <button type="button" className="posrev-detail-toggle" aria-label="复制交易链接" title="复制本机交易链接" onClick={async () => {
    const url = new URL('/', window.location.href);
    url.searchParams.set('tab', 'venue' in target ? 'positions' : 'bitlang');
    url.hash = new URLSearchParams(target).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      toast.success('已复制本机交易链接');
    } catch {
      toast.warning('无法写入剪贴板，请检查浏览器权限');
    }
  }}><Link2 size={13} /> 复制链接</button>;
}

// Resolve only against the complete, loaded list. A missing ID must never
// silently display the first trade on the current page.
export function useRecordLink(
  tab: 'positions' | 'bitlang', ready: boolean, selectedKey: string | undefined,
  resolve: (id: string, venue: string) => string | undefined, reveal: (key: string) => void,
) {
  const [request, setRequest] = useState(() => {
    const field = tab === 'positions' ? 'positionId' : 'tradeId';
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const params = hash.has(field) ? hash : new URLSearchParams(window.location.search);
    return params.has(field) ? { id: params.get(field)!, venue: params.get('venue') ?? '' } : null;
  });
  const [target, setTarget] = useState<string | null>(null);
  const [arrived, setArrived] = useState(false);
  const [missing, setMissing] = useState(false);
  const clear = () => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('tab') === tab) {
      for (const key of ['venue', 'positionId', 'tradeId']) url.searchParams.delete(key);
      url.hash = '';
      window.history.replaceState(null, '', url);
    }
    setRequest(null);
  };
  useEffect(() => {
    if (!request || !ready || missing) return;
    if (!target) {
      const key = request.id && resolve(request.id, request.venue);
      if (!key) { setMissing(true); return; }
      setTarget(key);
      reveal(key);
    } else if (!arrived && selectedKey === target) {
      setArrived(true);
    } else if (arrived && selectedKey !== target) {
      clear();
    }
  }, [request, ready, missing, target, arrived, selectedKey, resolve, reveal]);
  if (!request || arrived || !ready) return null;
  return <div className="bitlang-state" role="status">{missing ? <>
    <span>{tab === 'positions' ? '未找到该仓位，请核对平台和仓位编号。' : '当前交割单中未找到该笔交易。'}</span>
    <button type="button" className="bitlang-state-action" onClick={clear}>返回列表</button>
  </> : '正在定位交易…'}</div>;
}
