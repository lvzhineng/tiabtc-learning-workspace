import { requestJson } from './http';
import type { VideoCatalogSource } from './video-api';

export const AFFILIATE_DISCLOSURE =
  '通过此链接注册，作者可能获得交易手续费返佣；你可在设置中自行改邀请码。';

export const TIA_TEMPLATE_URL = 'https://www.youtube.com/@tiabtc';

export type InviteSettings = {
  gate: string;
  bitget: string;
  gateConfigured: boolean;
  bitgetConfigured: boolean;
};

export type ProxySettings = {
  url: string;
  effectiveUrl: string;
};

export type ProxyTestResult = {
  ok: boolean;
  latencyMs: number;
  proxyUsed: string;
  error: string | null;
};

export type WorkspaceSettings = {
  invites: InviteSettings;
  videoSource: VideoCatalogSource;
  proxy?: ProxySettings;
};

export async function fetchWorkspaceSettings(
  signal?: AbortSignal
): Promise<WorkspaceSettings> {
  return requestJson<WorkspaceSettings>('/api/settings', { signal });
}

export async function saveInviteUrls(payload: {
  gate: string;
  bitget: string;
}): Promise<WorkspaceSettings> {
  return requestJson<WorkspaceSettings>('/api/settings/invites', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function saveProxySetting(url: string): Promise<WorkspaceSettings> {
  return requestJson<WorkspaceSettings>('/api/settings/proxy', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export async function testProxySetting(url?: string): Promise<ProxyTestResult> {
  return requestJson<ProxyTestResult>('/api/settings/proxy/test', {
    method: 'POST',
    body: JSON.stringify(url === undefined ? {} : { url }),
  });
}

export type StorageCacheGroupSummary = {
  key: 'bybit' | 'cfd' | 'venue' | 'exness';
  label: string;
  candleRows: number;
  rangeRows: number;
};

export type StorageSummary = {
  databaseBytes: number;
  walBytes: number;
  reclaimableBytes: number;
  totalCandleRows: number;
  caches: StorageCacheGroupSummary[];
  retiredFlow: {
    tableCount: number;
    tables: string[];
    rows: number;
  };
  assets: {
    positions: number;
    notes: number;
    tags: number;
    drawings: number;
    reviewSessions: number;
    learningItems: number;
  };
};

export type StorageCleanupResult = {
  ok: boolean;
  targets: string[];
  deletedRows: Record<string, number>;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  vacuumed: boolean;
};

export type StorageRestoreResult = {
  ok: boolean;
  restored: Record<string, number>;
  warnings: string[];
};

export async function fetchStorageSummary(signal?: AbortSignal): Promise<StorageSummary> {
  return requestJson<StorageSummary>('/api/storage/summary', { signal });
}

export async function exportWorkspaceBackup(): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('/api/storage/export');
}

export async function restoreWorkspaceBackup(
  payload: Record<string, unknown>
): Promise<StorageRestoreResult> {
  return requestJson<StorageRestoreResult>('/api/storage/restore', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function cleanupStorageCaches(
  targets: string[],
  vacuum = true
): Promise<StorageCleanupResult> {
  return requestJson<StorageCleanupResult>('/api/storage/cleanup', {
    method: 'POST',
    body: JSON.stringify({ targets, vacuum }),
  });
}
