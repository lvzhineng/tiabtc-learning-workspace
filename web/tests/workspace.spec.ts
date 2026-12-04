import { test, expect, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import type { ReviewSession } from '../src/api/review-session-api';
import type { PersistedDrawing } from '../src/domain/drawing';

const base = Date.UTC(2024, 0, 1);
const intervals: Record<string, number> = { '1': 60_000, '5': 300_000, '15': 900_000, '60': 3_600_000, '240': 14_400_000, D: 86_400_000, W: 604_800_000 };
const tradeId = (index: number) => String(index).repeat(64);
const trades = [1, 2, 3].map((index) => ({ id: tradeId(index), sequence: index, instrument: 'BTC-USDT-SWAP', direction: '多',
  leverage: 10, margin: 100, entryPrice: 100, exitPrice: 102, profit: index * 10, returnRate: 10,
  turnover: 100, size: 1, maxPositionValue: 100, fee: 1, entryTime: new Date(base + index * 86_400_000).toISOString(),
  exitTime: new Date(base + index * 86_400_000 + 3_600_000).toISOString(), holdingMinutes: 60, amplitude: 1, sourceNote: '原始备注' }));
const positions = trades.map((trade, index) => ({ venue: index === 1 ? 'gate' : 'bitget', positionId: String(index + 1),
  unifiedSymbol: 'BTC/USDT:USDT', chartSymbol: 'BTCUSDT', side: 'long', status: 'closed', entryPrice: 100,
  exitPrice: 102, contracts: 1, leverage: 10, marginMode: 'cross', hedged: false, realizedPnl: 10, netPnl: 9,
  funding: 0, openFee: 0.5, closeFee: 0.5, entryTimeMs: Date.parse(trade.entryTime), exitTimeMs: Date.parse(trade.exitTime),
  note: index === 1 ? '仓位已保存笔记' : '', tagIds: index === 0 ? [1] : [], fills: [] }));

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Failed requests remain visible as test failures rather than silent toasts.
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  (page as Page & { regressionErrors?: string[] }).regressionErrors = errors;
});
test.afterEach(async ({ page }) => {
  expect((page as Page & { regressionErrors?: string[] }).regressionErrors).toEqual([]);
});

async function mockApi(page: Page, requests: string[] = []) {
  await page.route('**/bitlang-trades.json', (route) => route.fulfill({ json: { source: 'fixture', generatedAt: new Date(base).toISOString(), trades } }));
  await page.route('**/videos.json*', (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\//, async (route) => {
    const request = route.request(); const url = new URL(request.url()); const path = url.pathname; const params = url.searchParams;
    if (!path.startsWith('/api/')) { await route.continue(); return; }
    requests.push(path);
    let response: unknown;
    if (path === '/api/symbols' || path === '/api/cfd/symbols') response = {
      symbols: (path.includes('cfd') ? ['XAUUSD', 'EURJPY', 'NAS100'] : ['BTCUSDT']).map((symbol) => ({ symbol, name: symbol })),
    };
    else if (path === '/api/chart/config') response = { offlineMode: false };
    else if (path === '/api/paper-trades') response = { trades: [] };
    else if (path === '/api/state') response = { records: {} };
    else if (path === '/api/videos/source') response = { url: '', total: 0 };
    else if (path === '/api/settings') response = { invites: { gate: '', bitget: '' } };
    else if (path === '/api/performance') response = { capacity: 200, samples: [] };
    else if (path === '/api/bitlang-review') response = { notes: { [tradeId(2)]: '已保存复盘笔记' }, tags: [{ id: 1, name: '趋势', color: '#3b82f6' }], tagMap: { [tradeId(1)]: [1] } };
    else if (path.endsWith('/drawings')) {
      const id = params.get('tradeId') || params.get('positionId') || 'global';
      response = { drawings: [{ id: `line-${id}`, symbol: params.get('symbol'), interval: '15', toolType: 'TrendLine',
        points: [{ timestamp: base + 86_400_000, price: 100 }, { timestamp: base + 86_400_000 + 3_600_000, price: 101 }], options: { text: `画线 ${id}` } }] };
    } else if (path.endsWith('/candles')) {
      const step = intervals[params.get('interval') || '15'];
      const requestedAnchor = Number(params.get('replayCursor') || params.get('anchor') || params.get('entry') || base);
      const anchor = params.has('anchor') ? Math.min(requestedAnchor, Date.now() - 1000 * step) : requestedAnchor;
      const count = params.has('before') || params.has('after') ? Number(params.get('limit') || 1000) : 1000;
      const start = params.has('before') ? Number(params.get('before')) - count * step
        : params.has('after') ? Number(params.get('after')) + step : Math.floor(anchor / step) * step - 500 * step;
      const candles = Array.from({ length: count }, (_, index) => ({ timestamp: start + index * step, open: 100, high: 102, low: 99, close: 101, volume: 10 }));
      response = { candles, source: path.includes('cfd') ? 'gate-cfd' : 'sqlite', volumeAvailable: !path.includes('cfd'), candleVenue: 'bybit' };
    } else if (path === '/api/position-review') response = { configured: false, venues: { bitget: false, gate: false }, syncedAt: null, balance: null, positions, tags: [{ id: 1, name: '趋势', color: '#3b82f6' }] };
    else throw new Error(`Unexpected fixture API: ${request.method()} ${path}`);
    await route.fulfill({ json: response });
  });
}

test('long replay with real chart remains bounded, keeps viewport and reloads an evicted rewind edge', async ({ page }) => {
  await mockApi(page);
  await page.route('**/__retention_test', (route) => route.fulfill({ contentType: 'text/html', body: `<div id="root"></div><script type="module">
import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => (type) => type;
window.__vite_plugin_react_preamble_installed__ = true;
</script><script type="module" src="/tests/retention-harness.tsx"></script>` }));
  await page.goto('/__retention_test');
  const state = page.locator('#state');
  await expect(state).toHaveAttribute('data-count', '1000');
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  const heapBytes = async () => {
    await session.send('HeapProfiler.collectGarbage');
    const { metrics } = await session.send('Performance.getMetrics');
    return metrics.find((item) => item.name === 'JSHeapUsedSize')!.value;
  };
  let warmHeapBytes = 0;
  const started = Date.now();
  const extensions = 60;
  for (let index = 0; index < extensions; index++) {
    const last = Number(await state.getAttribute('data-last'));
    await page.locator('#reveal').click();
    await expect(state).toHaveAttribute('data-anchor', String(last + 60_000 - 120 * 60_000));
    const anchor = await state.getAttribute('data-anchor');
    await page.locator('#prefetch').click();
    await expect.poll(async () => Number(await state.getAttribute('data-last'))).toBeGreaterThan(last);
    expect(Number(await state.getAttribute('data-count'))).toBeLessThanOrEqual(12_000);
    await expect(state).toHaveAttribute('data-anchor', anchor!);
    if (index === 47) warmHeapBytes = await heapBytes();
  }
  const performancePath = test.info().outputPath('replay-performance.json');
  await writeFile(performancePath, JSON.stringify({
    extensions, activeCandles: Number(await state.getAttribute('data-count')), durationMs: Date.now() - started,
    warmHeapBytes, finalHeapBytes: await heapBytes(),
  }, null, 2));
  await test.info().attach('replay-performance.json', { contentType: 'application/json', path: performancePath });
  expect(Number(await state.getAttribute('data-first'))).toBeGreaterThan(base);
  const edgeCursor = Number(await state.getAttribute('data-first')) + 60_000;
  await page.locator('#edge').click();
  await expect(state).toHaveAttribute('data-cursor', String(edgeCursor));
  const cursor = Number(await state.getAttribute('data-cursor'));
  await page.locator('#rewind').click();
  await expect(state).toHaveAttribute('data-cursor', String(cursor - 60_000));
  expect(Number(await state.getAttribute('data-count'))).toBeLessThanOrEqual(12_000);
});

test('ArrowRight starts replay, bookmarks restore in their market and CFD has no paper requests', async ({ page }) => {
  const requests: string[] = [];
  await mockApi(page, requests);
  await page.goto('/?tab=review');
  await expect(page.getByRole('button', { name: '添加时间书签' })).toBeEnabled();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('自由复盘', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '添加时间书签' }).click();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(2);
  await page.reload();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(2);
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  requests.length = 0;
  await expect(page.getByRole('button', { name: '添加时间书签' })).toBeEnabled();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /模拟交易/ })).toHaveCount(0);
  await expect(page.getByText('成交量', { exact: true })).toHaveCount(0);
  expect(requests).not.toContain('/api/paper-trades');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('自由复盘', { exact: true })).toBeVisible();
});

test('Gate CFD approval links pause at the entry bar, keep levels read-only and reset on navigation', async ({ page }) => {
  await mockApi(page);
  let catalogReady = false;
  await page.route('**/api/cfd/symbols', async (route) => {
    // Simulate initial directory registration on a backend with no local snapshot.
    await new Promise((resolve) => setTimeout(resolve, 100));
    catalogReady = true;
    await route.fulfill({ json: { symbols: [{ symbol: 'XAUUSD' }, { symbol: 'EURJPY' }, { symbol: 'NAS100' }] } });
  });
  const relevantRequests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/drawings') || path === '/api/review-sessions') relevantRequests.push(`${request.method()} ${path}`);
    if (request.url().includes('symbol=EURJPY') && (path.endsWith('/candles') || path.endsWith('/drawings'))) {
      expect(catalogReady).toBe(true);
    }
  });
  await page.addInitScript(() => localStorage.setItem('tiabtc-review-session-cfd-v1', JSON.stringify({ id: 'previous-archive' })));
  const entryLink = '/?tab=cfd&symbol=EURJPY&t=2026-11-23T06:25:00%2B08:00&side=short&entry=173.84&sl=174.11407142857144&tp=173.735&id=01';
  const controls = page.locator('.free-replay-controls');
  const chartReadout = page.locator('.chart-readout-bar');
  const labels = page.locator('.chart-drawing-overlay text');
  await page.goto(entryLink);
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('EURJPY');
  await expect(page.getByRole('button', { name: '5m', exact: true })).toHaveClass('active');
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:25');
  await expect(chartReadout).toContainText('2026-11-23 06:25');
  await expect(labels).toHaveText(['入场', '止损', '止盈 2R']);
  await expect(labels.first().locator('..')).toHaveAttribute('pointer-events', 'none');
  await page.keyboard.press('ArrowRight');
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:30');
  await page.reload();
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:25');
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  expect(new URL(page.url()).searchParams.get('id')).toBe('01');
  await page.getByRole('button', { name: '行情复盘', exact: true }).click();
  expect(new URL(page.url()).search).toBe('?tab=review');
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:25');
  await page.goto(`/?tab=cfd&symbol=NAS100&interval=15&t=${base}&swing=110&id=02`);
  await expect(page.getByRole('button', { name: '15m', exact: true }).last()).toHaveClass('active');
  await expect(labels).toHaveText(['波段目标']);
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(labels).toHaveCount(0);
  await expect(page).toHaveURL(/\?tab=cfd$/);
  await page.goto(entryLink);
  await expect(labels).toHaveCount(3);
  await page.getByRole('button', { name: '全球市场品种' }).click();
  await page.getByRole('searchbox', { name: '搜索全球市场品种' }).fill('NAS100');
  await page.locator('[data-cfd-symbol-option]').filter({ hasText: 'NAS100' }).click();
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('NAS100');
  await expect(labels).toHaveCount(0);
  await expect(page).toHaveURL(/\?tab=cfd$/);
  expect(relevantRequests.every((request) => request.startsWith('GET '))).toBe(true);
});

test('CFD approval errors stay in Global Markets and video links keep their own context', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?tab=cfd');
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('XAUUSD');
  await expect(page.getByRole('button', { name: '1h', exact: true })).toHaveClass('active');
  await page.goto('/?tab=cfd&symbol=EURJPY&t=invalid');
  await expect(page.getByText(/策略审批链接的入场时间无效/)).toBeVisible();
  await page.goto(`/?tab=cfd&symbol=UNKNOWN&t=${base}`);
  await expect(page.getByText(/Gate CFD 品种目录中没有 UNKNOWN/)).toBeVisible();
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('XAUUSD');
  await page.goto(`/?tab=review&symbol=BTCUSDT&videoId=one&videoTitle=fixture&anchorTimeMs=${base}&t=${base}`);
  await expect(page.getByText(/正在复盘视频: fixture/)).toBeVisible();
  expect(new URL(page.url()).searchParams.has('t')).toBe(false);
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=cfd$/);
});

test('explicitly saving a CFD approval creates an independent archive with the temporary levels', async ({ page }) => {
  await mockApi(page);
  let archive: ReviewSession | null = null;
  let drawings: PersistedDrawing[] = [];
  const archivePosts: string[] = [];
  await page.route(/\/api\/review-sessions(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      const draft = request.postDataJSON();
      drawings = draft.drawings;
      archive = { id: 'approval-archive', title: draft.title, market: draft.market, symbol: draft.state.symbol,
        state: draft.state, drawingCount: drawings.length, createdAt: '', updatedAt: '' };
      archivePosts.push(path);
      await route.fulfill({ status: 201, json: archive });
    } else if (path.endsWith('/drawings')) {
      await route.fulfill({ json: { drawings } });
    } else if (path.endsWith('/approval-archive')) {
      await route.fulfill({ json: archive });
    } else {
      await route.fulfill({ json: { sessions: [] } });
    }
  });
  const publicDrawingWrites: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname === '/api/cfd/drawings') publicDrawingWrites.push(request.method());
  });
  await page.goto(`/?tab=cfd&symbol=XAUUSD&t=${base}&entry=100&sl=99&tp=102`);
  const labels = page.locator('.chart-drawing-overlay text');
  await expect(labels).toHaveText(['入场', '止损', '止盈 2R']);
  expect(archivePosts).toHaveLength(0);
  await page.getByText('复盘档案', { exact: true }).click();
  await page.getByRole('button', { name: '保存本次复盘' }).click();
  await expect(page.getByRole('button', { name: '新建复盘' })).toBeVisible();
  await expect(page).toHaveURL(/\?tab=cfd$/);
  expect(archivePosts).toEqual(['/api/review-sessions']);
  expect(archive).toMatchObject({ market: 'cfd', state: { symbol: 'XAUUSD', timeframe: '5', replay: {
    startTimeMs: base - 6 * 3_600_000, cursorTimeMs: base + intervals['5'], speed: 1,
  } } });
  expect(drawings.filter((drawing) => drawing.toolType === 'HorizontalLine').map((drawing) => drawing.options.text))
    .toEqual(['入场', '止损', '止盈 2R']);
  await page.reload();
  await expect(labels).toHaveText(['入场', '止损', '止盈 2R']);
  expect(publicDrawingWrites).toHaveLength(0);
});

test('pending review filter persists; exports saved notes and drawing scopes survive timeframe changes', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?tab=bitlang');
  const rows = page.locator('.bitlang-trade-row');
  await expect(rows).toHaveCount(3);
  await page.getByRole('button', { name: '待复盘', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await page.reload();
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', { name: '待复盘', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await page.locator(`[data-review-id="${tradeId(2)}"]`).click();
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  await page.getByTitle('画图图层对象树', { exact: true }).click();
  await expect(page.locator('.tree-item-label')).toHaveText(`画线 ${tradeId(2)}`);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出复盘卡片' }).click();
  const download = await downloadPromise;
  const html = await readFile((await download.path())!, 'utf8');
  expect(html).toContain('已保存复盘笔记'); expect(html).toContain('data:image/png;base64,'); expect(html).toContain('原始备注');
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  await page.getByTitle('画图图层对象树', { exact: true }).click();
  await expect(page.locator('.tree-item-label')).toHaveText(`画线 ${tradeId(2)}`);
  await page.locator(`[data-review-id="${tradeId(1)}"]`).click();
  await page.getByTitle('画图图层对象树', { exact: true }).click();
  await expect(page.locator('.tree-item-label')).toHaveText(`画线 ${tradeId(1)}`);
  await page.getByTitle('关闭对象树', { exact: true }).click();
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.getByRole('button', { name: '近 7 天', exact: true }).click();
  await expect(page.getByLabel('相邻时段对比')).toBeVisible();
});

test('Gate CFD positions keep their market, drawings, currency and chart capability across reloads', async ({ page }) => {
  const requests: string[] = [];
  await mockApi(page, requests);
  const cfd = { ...positions[0], venue: 'gate-cfd', positionId: '101', unifiedSymbol: 'EURUSD', chartSymbol: 'EURUSD',
    contracts: 0.2, leverage: null, note: 'CFD 笔记', netPnl: 20 };
  await page.route('**/api/position-review', (route) => route.fulfill({ json: {
    configured: true, venues: { bitget: false, gate: false, 'gate-cfd': true }, syncedAt: null,
    balance: { total: 100 }, balances: { 'gate-cfd': { total: 500, currency: 'USD' } },
    positions: [...positions, cfd], tags: [],
  } }));
  await page.route('**/api/position-review/candles?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('venue') !== 'gate-cfd') return route.fallback();
    expect(params.get('venue')).toBe('gate-cfd');
    expect(params.get('symbol')).toBe('EURUSD');
    const step = intervals[params.get('interval') || '15'];
    const start = Math.floor((cfd.entryTimeMs - 100 * step) / step) * step;
    return route.fulfill({ json: { candles: Array.from({ length: 250 }, (_, index) => ({
      timestamp: start + index * step, open: 100, high: 102, low: 99, close: 101,
    })), candleVenue: 'gate-cfd', source: 'gate-cfd', volumeAvailable: false } });
  });
  await page.goto('/?tab=positions');
  await page.getByRole('button', { name: 'Gate CFD', exact: true }).click();
  await expect(page.locator('[data-review-id]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Gate CFD');
  const chart = page.locator('.chart-canvas-price-pane');
  await chart.hover({ position: { x: 200, y: 150 } });
  await expect(page.locator('.bitlang-candle-readout')).toContainText('开');
  await expect(page.locator('.bitlang-candle-readout')).not.toContainText('量');
  await page.getByTitle('画图图层对象树', { exact: true }).click();
  await expect(page.locator('.tree-item-label')).toHaveText('画线 101');
  await page.getByTitle('关闭对象树', { exact: true }).click();
  for (const name of ['1m', '5m', '15m', '1h', '4h', '1d', '1w']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
    await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Gate CFD');
  }
  await page.reload();
  await expect(page.locator('[data-review-id]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Gate CFD', exact: true })).toHaveClass(/active/);
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.getByLabel('账户市场').selectOption('cfd');
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(page.locator('.posdash-balance-chip')).toContainText('500.00 USD');
  await expect(page.locator('.posdash-container')).toContainText('Gate CFD');
  await expect(page.locator('.posdash-currency-unit').first()).toHaveText('USD');
  expect(requests).not.toContain('/api/paper-trades');
});

test('five entries, themes and position review queue/card/diagnostics remain usable', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: '顺序学习', exact: true })).toHaveClass(/active/);
  await page.getByRole('button', { name: '切换到亮色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  for (const name of ['行情复盘', '全球市场', 'bit浪浪实盘分析', '仓位复盘']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('button', { name, exact: true })).toHaveClass(/active/);
  }
  const rows = page.locator('[data-review-id]');
  await expect(rows).toHaveCount(3);
  await page.getByRole('button', { name: '待复盘', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await page.reload();
  await expect(rows).toHaveCount(1);
  await page.getByRole('button', { name: '待复盘', exact: true }).click();
  await page.locator('[data-review-id="gate::2"]').click();
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出复盘卡片' }).click();
  const html = await readFile((await (await downloaded).path())!, 'utf8');
  expect(html).toContain('仓位已保存笔记'); expect(html).toContain('Gate BTCUSDT');
  await page.getByRole('button', { name: '切换到暗色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '刷新性能记录', exact: true }).click();
  await expect(page.locator('.performance-table')).toContainText('GET /api/position-review');
  await page.screenshot({ path: test.info().outputPath('settings-performance.png') });
});
