import { useEffect, useState } from 'react';
import { Globe, LayoutTemplate, Settings, Wifi, X } from 'lucide-react';
import {
  AFFILIATE_DISCLOSURE,
  fetchWorkspaceSettings,
  saveInviteUrls,
  saveProxySetting,
  testProxySetting,
  type InviteSettings,
} from '@/api/workspace-settings-api';
import { toast } from '@/ui/feedback/toast';
import { PerformancePanel } from './PerformancePanel';
import { StorageBackupPanel } from './StorageBackupPanel';
import '@/styles/shortcut-modal.css';
import '@/styles/settings-modal.css';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  pinnedHeader?: boolean;
  onTogglePinnedHeader?: (pinned: boolean) => void;
}

const EMPTY_INVITES: InviteSettings = {
  gate: '',
  bitget: '',
  gateConfigured: false,
  bitgetConfigured: false,
};

export function SettingsModal({
  isOpen,
  onClose,
  pinnedHeader = false,
  onTogglePinnedHeader,
}: SettingsModalProps) {
  const [gate, setGate] = useState('');
  const [bitget, setBitget] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [effectiveProxy, setEffectiveProxy] = useState('');
  const [testingProxy, setTestingProxy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setLoading(true);
    void fetchWorkspaceSettings()
      .then((settings) => {
        if (!active) return;
        setGate(settings.invites.gate || '');
        setBitget(settings.invites.bitget || '');
        setProxyUrl(settings.proxy?.url || '');
        setEffectiveProxy(settings.proxy?.effectiveUrl || '');
      })
      .catch((cause) => {
        if (!active) return;
        setGate(EMPTY_INVITES.gate);
        setBitget(EMPTY_INVITES.bitget);
        const errMsg = cause instanceof Error ? cause.message : '读取设置失败';
        toast.error(errMsg);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await saveInviteUrls({
        gate: gate.trim(),
        bitget: bitget.trim(),
      });
      const latest = await saveProxySetting(proxyUrl.trim());
      setGate(latest.invites.gate || '');
      setBitget(latest.invites.bitget || '');
      setProxyUrl(latest.proxy?.url || '');
      setEffectiveProxy(latest.proxy?.effectiveUrl || '');
      toast.success('设置已保存并立即生效');
    } catch (cause) {
      const errMsg = cause instanceof Error ? cause.message : '保存设置失败';
      toast.error(errMsg);
    } finally {
      setSaving(false);
    }
  };

  const handleTestProxy = async () => {
    if (testingProxy) return;
    setTestingProxy(true);
    try {
      const result = await testProxySetting(proxyUrl.trim());
      if (result.ok) {
        toast.success(`网络连通正常（${result.latencyMs}ms · ${result.proxyUsed}）`);
      } else {
        toast.error(result.error || '代理连通性测试失败');
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '测试失败');
    } finally {
      setTestingProxy(false);
    }
  };

  return (
    <div className="shortcut-modal-overlay" onClick={onClose} role="dialog" aria-modal="true">
      <div className="shortcut-modal-container settings-modal" onClick={(e) => e.stopPropagation()}>
        <header className="shortcut-modal-header">
          <div className="shortcut-modal-title">
            <Settings size={18} className="shortcut-modal-icon" />
            <h3>设置</h3>
          </div>
          <button
            type="button"
            className="shortcut-modal-close"
            onClick={onClose}
            title="关闭"
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </header>

        <div className="shortcut-modal-body settings-modal-body">
          {onTogglePinnedHeader ? (
            <section className="settings-section">
              <h4>
                <LayoutTemplate size={14} /> 界面偏好
              </h4>
              <label className="settings-toggle-row">
                <span>固定顶部导航栏（关闭自动隐藏，避免误触浏览器标签栏）</span>
                <input
                  type="checkbox"
                  checked={pinnedHeader}
                  onChange={(e) => onTogglePinnedHeader(e.target.checked)}
                />
              </label>
            </section>
          ) : null}

          <section className="settings-section">
            <h4>
              <Globe size={14} /> 网络代理
            </h4>
            <p className="settings-hint">
              支持 <code>http://</code>、<code>https://</code>、<code>socks5://</code>、
              <code>socks5h://</code>。保存后立即对全部行情与交易所接口生效；留空则自动沿用环境变量或系统代理。
            </p>
            <label className="settings-field">
              <span>代理地址</span>
              <div className="settings-proxy-row">
                <input
                  className="ui-input"
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="例如 http://127.0.0.1:7890（留空走系统代理）"
                  spellCheck={false}
                  disabled={loading || saving || testingProxy}
                />
                <button
                  type="button"
                  className="settings-inline-btn"
                  onClick={() => void handleTestProxy()}
                  disabled={loading || saving || testingProxy}
                >
                  <Wifi size={12} /> {testingProxy ? '测试中…' : '测试连通'}
                </button>
              </div>
            </label>
            <p className="settings-hint">
              当前生效：{effectiveProxy ? <code>{effectiveProxy}</code> : '直连 / 未检测到代理'}
            </p>
          </section>

          <section className="settings-section">
            <h4>交易所邀请链接</h4>
            <p className="settings-disclosure">{AFFILIATE_DISCLOSURE}</p>
            <p className="settings-hint">
              默认使用作者的 Gate / Bitget 邀请深度链接。Fork 可复制{' '}
              <code>config.local.example.json</code> 为 <code>config.local.json</code>
              后改成自己的链接，或设置环境变量 <code>TIA_GATE_INVITE_URL</code> /{' '}
              <code>TIA_BITGET_INVITE_URL</code>。
            </p>

            <label className="settings-field">
              <span>Gate 邀请 / 深度链接</span>
              <input
                className="ui-input"
                value={gate}
                onChange={(e) => setGate(e.target.value)}
                placeholder="https:// 或留空"
                spellCheck={false}
                disabled={loading || saving}
              />
            </label>
            <label className="settings-field">
              <span>Bitget 邀请 / 深度链接</span>
              <input
                className="ui-input"
                value={bitget}
                onChange={(e) => setBitget(e.target.value)}
                placeholder="https:// 或留空"
                spellCheck={false}
                disabled={loading || saving}
              />
            </label>
            {!gate.trim() && !bitget.trim() ? (
              <p className="settings-hint">
                当前未配置有效邀请链接。连接交易所时仍会显示说明，但不会出现注册按钮。
              </p>
            ) : null}
          </section>
          <StorageBackupPanel />
          <PerformancePanel />
        </div>

        <footer className="shortcut-modal-footer">
          <span>邀请链接只保存在本机，不会写入交易逻辑。</span>
          <button
            type="button"
            className="shortcut-btn-close"
            onClick={() => void handleSave()}
            disabled={loading || saving}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </footer>
      </div>
    </div>
  );
}
