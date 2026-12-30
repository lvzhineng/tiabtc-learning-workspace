import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, HardDrive, RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  cleanupStorageCaches,
  exportWorkspaceBackup,
  fetchStorageSummary,
  restoreWorkspaceBackup,
  type StorageSummary,
} from '@/api/workspace-settings-api';
import { clearStoredSimSessionState } from '@/features/sim-trading/useSimTrading';
import { confirmDialog } from '@/ui/feedback/confirm';
import { toast } from '@/ui/feedback/toast';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function StorageBackupPanel() {
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchStorageSummary();
      setSummary(data);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '读取存储信息失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const toggleTarget = (key: string) => {
    setSelectedTargets((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  const handleExport = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const backup = await exportWorkspaceBackup();
      const json = JSON.stringify(backup, null, 2);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `tiabtc-backup-${stamp}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      toast.success('已导出用户资产备份包（含笔记、画图、标签、复盘档案、模拟交易、学习状态及只读 API 凭据）');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '导出备份失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectRestoreFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(await file.text()) as Record<string, unknown>;
    } catch {
      toast.error('无法解析备份文件，请确认是有效的 JSON 备份包');
      return;
    }

    const confirmed = await confirmDialog({
      title: '合并恢复用户资产',
      message:
        '将合并恢复笔记、画图、标签、复盘档案、模拟记录、仓位、学习状态及只读 API 凭据。同主键记录以备份为准，未包含的记录保持不变。本轮模拟账户仅在本机没有交易和委托时整体恢复。是否继续？',
      confirmText: '确认恢复',
      cancelText: '取消',
    });
    if (!confirmed) return;

    setBusy(true);
    try {
      const result = await restoreWorkspaceBackup(parsed);
      clearStoredSimSessionState();
      const totalRestored = Object.values(result.restored).reduce((sum, n) => sum + n, 0);
      if (result.warnings.length > 0) {
        toast.warning(`已恢复 ${totalRestored} 条记录（${result.warnings[0]}）`);
      } else {
        toast.success(`已恢复 ${totalRestored} 条资产记录，刷新页面后即可生效`);
      }
      await loadSummary();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '恢复备份失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCleanup = async () => {
    if (busy || selectedTargets.length === 0) return;
    const confirmed = await confirmDialog({
      title: '清理本地行情缓存并压缩数据库',
      message:
        '清理所选行情缓存或退役表不会影响笔记、画图、标签、复盘档案和仓位记录。清理后将执行 VACUUM 压缩磁盘空间，所需行情后续可按需重新拉取。是否继续？',
      confirmText: '确认清理',
      cancelText: '取消',
      isDanger: true,
    });
    if (!confirmed) return;

    setBusy(true);
    try {
      const result = await cleanupStorageCaches(selectedTargets, true);
      const removed = Object.values(result.deletedRows).reduce((sum, n) => sum + n, 0);
      toast.success(
        `已清理 ${removed.toLocaleString()} 行缓存，释放 ${formatBytes(result.freedBytes)}`
      );
      setSelectedTargets([]);
      await loadSummary();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '清理缓存失败');
    } finally {
      setBusy(false);
    }
  };

  const totalDbBytes = (summary?.databaseBytes ?? 0) + (summary?.walBytes ?? 0);

  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <h4>
          <HardDrive size={14} /> 数据备份与存储管理
        </h4>
        <button
          type="button"
          className="settings-inline-btn"
          onClick={() => void loadSummary()}
          disabled={loading || busy}
          title="刷新存储统计"
        >
          <RefreshCw size={12} /> 刷新
        </button>
      </div>

      <p className="settings-hint">
        导出包包含笔记、画图、标签、复盘档案、模拟交易、学习进度、仓位与只读 API 凭据，不含可再生的 K 线缓存。备份文件含只读 API 凭据，请勿公开分享。
      </p>

      <div className="settings-action-row">
        <button
          type="button"
          className="settings-inline-btn primary"
          onClick={() => void handleExport()}
          disabled={busy}
        >
          <Download size={13} /> 导出用户资产包
        </button>
        <button
          type="button"
          className="settings-inline-btn"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
        >
          <Upload size={13} /> 导入并合并恢复
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => void handleSelectRestoreFile(e)}
        />
      </div>

      {summary ? (
        <div className="storage-summary-box">
          <div className="storage-stat-grid">
            <div className="storage-stat-item">
              <span className="storage-stat-label">数据库总占用</span>
              <strong>{formatBytes(totalDbBytes)}</strong>
            </div>
            <div className="storage-stat-item">
              <span className="storage-stat-label">K 线缓存行数</span>
              <strong>{summary.totalCandleRows.toLocaleString()}</strong>
            </div>
            <div className="storage-stat-item">
              <span className="storage-stat-label">用户资产（仓位/画图/笔记/档案）</span>
              <strong>
                {summary.assets.positions} / {summary.assets.drawings} / {summary.assets.notes} /{' '}
                {summary.assets.reviewSessions}
              </strong>
            </div>
          </div>

          <div className="storage-cleanup-list">
            {summary.retiredFlow.tableCount > 0 ? (
              <label className="storage-check-row">
                <input
                  type="checkbox"
                  checked={selectedTargets.includes('retired_flow')}
                  onChange={() => toggleTarget('retired_flow')}
                  disabled={busy}
                />
                <span>
                  已退役 OI/CVD 历史表（{summary.retiredFlow.tableCount} 张，
                  {summary.retiredFlow.rows.toLocaleString()} 行，可安全释放）
                </span>
              </label>
            ) : null}
            {summary.caches.map((cache) => (
              <label key={cache.key} className="storage-check-row">
                <input
                  type="checkbox"
                  checked={selectedTargets.includes(cache.key)}
                  onChange={() => toggleTarget(cache.key)}
                  disabled={busy || (cache.candleRows === 0 && cache.rangeRows === 0)}
                />
                <span>
                  {cache.label}（{cache.candleRows.toLocaleString()} 根 K 线）
                </span>
              </label>
            ))}
          </div>

          <div className="settings-action-row">
            <button
              type="button"
              className="settings-inline-btn danger"
              onClick={() => void handleCleanup()}
              disabled={busy || selectedTargets.length === 0}
            >
              <Trash2 size={13} /> 清理所选缓存并压缩磁盘
            </button>
          </div>
        </div>
      ) : (
        <p className="settings-hint">{loading ? '正在统计本地存储…' : '暂无存储统计'}</p>
      )}
    </section>
  );
}
