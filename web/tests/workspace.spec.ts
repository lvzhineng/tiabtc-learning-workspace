import { test, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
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
  const sessions = new Map<string, ReviewSession>();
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
    else if (path === '/api/review-sessions' && request.method() === 'POST') {
      const draft = request.postDataJSON();
      const id = 'fixture-' + draft.market;
      const record = { ...draft, id, symbol: draft.state.symbol, drawingCount: 0, createdAt: '', updatedAt: '' };
      sessions.set(id, record);
      response = record;
    } else if (path === '/api/review-sessions') {
      response = { sessions: [...sessions.values()].filter((item) => item.market === params.get('market')) };
    } else if (path.startsWith('/api/review-sessions/fixture-') && !path.endsWith('/drawings')) {
      const id = path.split('/').at(-1)!;
      const record = sessions.get(id)!;
      if (request.method() === 'PUT') Object.assign(record, request.postDataJSON());
      response = record;
    }
    else if (path === '/api/sim-trading/state') response = {
      account: { id: 'default', initialBalance: 10000, balance: 10000, feeMaker: 0.0002, feeTaker: 0.00055, defaultLeverage: 10 },
      openPositions: [], pendingOrders: [], closedPositions: [], savedRecords: [], equityCurve: [],
    };
    else if (path === '/api/state') response = { records: {} };
    else if (path === '/api/videos/source') response = { url: '', total: 0 };
    else if (path === '/api/settings') response = { invites: { gate: '', bitget: '' } };
    else if (path === '/api/storage/summary') response = {
      databaseBytes: 0, walBytes: 0, reclaimableBytes: 0, totalCandleRows: 0, caches: [],
      retiredFlow: { tableCount: 0, tables: [], rows: 0 },
      assets: { positions: positions.length, notes: 0, tags: 0, drawings: 0, reviewSessions: 0, learningItems: 0 },
    };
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
      const source = params.get('source') === 'exness' ? 'exness' : 'gate-cfd';
      response = { candles, source: path.includes('cfd') ? source : 'sqlite', volumeAvailable: !path.includes('cfd'), candleVenue: 'bybit' };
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

test('TradeCanvas replay starts with ArrowRight, isolates bookmarks and never requests paper trading', async ({ page }) => {
  const requests: string[] = [];
  await mockApi(page, requests);
  await page.goto('/?tab=review');
  const chart = page.locator('[data-chart-engine="tradecanvas"] canvas').first();
  await expect(chart).toBeVisible();
  await expect(page.locator('.chart-readout-bar')).toContainText('Vol:');
  await expect(page.getByRole('button', { name: '模拟交易', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('自由复盘', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '指标', exact: true }).click();
  await page.getByRole('searchbox').fill('RSI');
  await page.getByText('Relative Strength Index', { exact: true }).click();
  await page.keyboard.press('Escape');
  const rsi = page.getByRole('button', { name: '设置 RSI 14', exact: true });
  await expect(rsi).toHaveCount(1);
  await page.locator('.review-toolbar-more summary').click();
  await page.getByRole('button', { name: '添加时间书签' }).click();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(2);
  await page.reload();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(2);
  await expect(rsi).toHaveCount(1);
  expect(requests).not.toContain('/api/paper-trades');
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  requests.length = 0;
  await page.mouse.move(800, 450);
  await page.locator('.review-toolbar-more summary').click();
  await expect(page.getByRole('button', { name: '添加时间书签' })).toBeEnabled();
  await expect(page.getByLabel('回放时间书签').locator('option')).toHaveCount(1);
  await expect(rsi).toHaveCount(0);
  await expect(page.getByRole('button', { name: '模拟交易', exact: true })).toBeVisible();
  await expect(page.getByText('成交量', { exact: true })).toHaveCount(0);
  expect(requests).not.toContain('/api/paper-trades');
  await page.locator('.review-toolbar-more summary').click();
  await page.getByRole('application').hover();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('自由复盘', { exact: true })).toBeVisible();
});

async function withSimServer(run: (port: string) => Promise<void>) {
  const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  test.skip(!existsSync('../' + python), 'Requires the workspace Python environment');
  // Only simulated trades reach the temporary Python server. Market data stays deterministic.
  const server = spawn(python, ['-B', '-c', `
from test_sim_trading import SimTradingHttpApiTests
fixture = SimTradingHttpApiTests()
try:
    fixture.setUp()
    print(fixture.port, flush=True)
    input()
finally:
    fixture.doCleanups()
`], { cwd: '..' });
  try {
    const lines = createInterface({ input: server.stdout });
    const { value: port } = await lines[Symbol.asyncIterator]().next();
    expect(port).toMatch(/^\d+$/);
    await run(port!);
  } finally {
    server.stdin.end('\n');
  }
}

test('dual touch uses only completed minutes, retries the same TP and updates the curve', async ({ page }) => {
  await withSimServer(async port => {
    await mockApi(page);
    let requests = 0;
    let start = 0;
    const batches: unknown[] = [];
    await page.route('**/api/chart/candles?*', async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('interval') !== '1') return route.fallback();
      requests++;
      start = Number(params.get('after')) + 1;
      const count = (Number(params.get('cutoff')) - start) / 60_000 + 1;
      expect(count).toBeGreaterThanOrEqual(5);
      expect(count).toBeLessThanOrEqual(240);
      const candles = Array.from({ length: count }, (_, i) => ({
        timestamp: start + i * 60_000, open: i === 0 ? 100 : 101, high: i === 1 ? 102 : 101,
        low: i === 3 ? 99 : 100, close: 101, volume: 1,
      }));
      return route.fulfill({ json: { candles, source: 'sqlite' } });
    });
    await page.route('**/api/sim-trading/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/settle')) {
        batches.push(route.request().postDataJSON().events);
        if (batches.length === 1) return route.fulfill({ status: 409, json: { error: '模拟重试' } });
      }
      await route.fulfill({ response: await route.fetch({ url: `http://127.0.0.1:${port}${path}` }) });
    });
    await page.goto('/?tab=review');
    await expect(page.locator('.chart-readout-bar')).toContainText('Vol:');
    await page.keyboard.press('ArrowRight');
    await page.locator('.sim-toolbar-toggle').click();
    const panel = page.locator('.sim-panel');
    const drawer = page.locator('.sim-drawer');
    await panel.getByLabel('止损价格').fill('99');
    await panel.getByLabel('止盈价格').fill('102');
    await panel.locator('.sim-submit-btn').click();
    await expect(drawer.locator('tbody')).toContainText('BTCUSDT');
    expect(requests).toBe(0);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.review-banner-error')).toContainText('模拟重试');
    expect(batches[0]).toMatchObject([{ closeReason: 'TP', timeMs: start + 120_000, exitPrice: 102 }]);
    await page.locator('.review-banner-error button').click();
    await expect(drawer).toContainText('当前无持仓');
    expect(batches).toEqual([batches[0], batches[0]]);
    expect(requests).toBe(1);
    await drawer.getByText('本次历史').click();
    await expect(drawer.locator('tbody')).toContainText('止盈');
    await drawer.getByText('统计与曲线').click();
    await expect(drawer.locator('.sim-curve-svg')).toBeVisible();
    await drawer.locator('.sim-curve-svg').hover();
    await expect(drawer.locator('.sim-curve-tooltip')).toBeVisible();
  });
});

test('simulation settles once after retry, shares the account with CFD and archives in an isolated database', async ({ page }) => {
  await withSimServer(async port => {
    await mockApi(page);
    let attempts = 0;
    await page.route('**/api/sim-trading/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/settle') && ++attempts === 1) {
        return route.fulfill({ status: 409, json: { error: '模拟结算中断' } });
      }
      const response = await route.fetch({ url: `http://127.0.0.1:${port}${path}` });
      await route.fulfill({ response });
    });
    await page.goto('/?tab=review');
    await expect(page.locator('.chart-readout-bar')).toContainText('Vol:');
    await page.keyboard.press('ArrowRight');
    await page.locator('.sim-toolbar-toggle').click();
    const panel = page.locator('.sim-panel');
    const drawer = page.locator('.sim-drawer');
    await panel.getByText('以损定仓', { exact: true }).click();
    await panel.getByLabel('单笔风险金额').fill('50');
    await panel.getByLabel('止损价格').fill('90');
    await expect(panel.locator('.sim-submit-btn')).toBeDisabled();
    await panel.getByLabel('止损价格').fill('100');
    await expect(panel.locator('.sim-preview-card')).toContainText('-50.00');
    await panel.getByText('按保证金', { exact: true }).click();
    await panel.locator('.sim-submit-btn').click();
    await expect(drawer.locator('tbody')).toContainText('BTCUSDT');
    const tp = page.locator('[data-sim-action="pos-tp"]');
    const cursor = page.locator('.free-replay-cursor');
    const beforePlacement = await cursor.innerText();
    await tp.click();
    await expect(page.locator('.sim-overlay-banner')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await page.keyboard.press('1');
    await expect(cursor).toHaveText(beforePlacement);
    await tp.click();
    await expect(page.locator('.sim-overlay-banner')).toHaveCount(0);
    expect(attempts).toBe(0);
    await drawer.getByRole('button', { name: '50%' }).click();
    await expect(drawer.locator('tbody')).toContainText('250.00 U');
    const progress = () => page.evaluate(() => localStorage.getItem('tiabtc-sim-settled-watermarks-v1'));
    const lastSettled = await progress();
    expect(lastSettled).toBeTruthy();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.review-banner-error')).toContainText('模拟结算中断');
    expect(await progress()).toBe(lastSettled);
    const failedAt = await page.locator('.free-replay-cursor').innerText();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.free-replay-cursor')).toHaveText(failedAt);
    await page.locator('.review-banner-error button').click();
    await expect(drawer).toContainText('当前无持仓');
    expect(attempts).toBe(2);
    expect(await progress()).not.toBe(lastSettled);
    await drawer.getByText('本次历史').click();
    await expect(drawer.locator('tbody')).toContainText('止损');
    await page.locator('.app-header-reveal').hover({ force: true });
    await page.getByRole('button', { name: '全球市场', exact: true }).click();
    await expect(drawer.locator('tbody')).toContainText('BTCUSDT');
    await expect(page.locator('.chart-readout-bar')).toContainText('XAUUSD');
    await page.mouse.move(800, 450);
    await page.keyboard.press('ArrowRight');
    await panel.getByText('限价', { exact: true }).click();
    await panel.getByPlaceholder('输入限价').clear();
    await expect(panel.getByPlaceholder('输入限价')).toHaveValue('');
    await panel.getByPlaceholder('输入限价').fill('100');
    await panel.locator('.sim-submit-btn').click();
    await drawer.getByText('当前挂单').click();
    await expect(drawer.locator('tbody')).toContainText('XAUUSD');
    await page.keyboard.press('ArrowRight');
    await drawer.getByText('当前持仓').click();
    await expect(drawer.locator('tbody')).toContainText('XAUUSD');
    await drawer.getByText('保存记录', { exact: true }).click();
    await page.getByText('仅保存阶段快照，继续当前账户').click();
    await page.getByRole('button', { name: '保存阶段快照' }).click();
    await expect(drawer.locator('tbody')).toContainText('XAUUSD');
    await drawer.getByText('保存记录', { exact: true }).click();
    await page.getByRole('button', { name: '保存并重置账户' }).click();
    await expect(drawer).toContainText('当前无持仓');
    await page.reload();
    await drawer.getByText('已保存记录').click();
    await expect(drawer.locator('.sim-record-card')).toHaveCount(2);
    await drawer.locator('.sim-record-card').filter({ hasText: '归档' }).click();
    await expect(drawer.locator('tbody tr')).toHaveCount(2);
    await expect(drawer.locator('tbody')).toContainText('归档平仓');
    await expect(page.locator('.sim-toolbar-equity-badge')).toContainText('10,000 U');
  });
});

test('Exness Bid replay never settles Gate simulated trades', async ({ page }) => {
  const paths: string[] = [];
  await mockApi(page, paths);
  await page.route('**/api/cfd/symbols', (route) => route.fulfill({ json: {
    exnessConfigured: true, symbols: [{ symbol: 'XAUUSD', categoryId: 1, exnessSupported: true }],
  } }));

  const simState = {
    account: {
      id: 'default',
      initialBalance: 10000,
      balance: 10000,
      feeMaker: 0.0002,
      feeTaker: 0.00055,
      defaultLeverage: 10,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    },
    openPositions: [
      {
        id: 'gate-xau',
        accountId: 'default',
        market: 'cfd',
        quoteSource: 'gate',
        symbol: 'XAUUSD',
        side: 'LONG',
        status: 'OPEN',
        leverage: 10,
        margin: 500,
        initialMargin: 500,
        quantity: 50,
        initialQuantity: 50,
        entryPrice: 100,
        exitPrice: null,
        tpPrice: 101.5,
        slPrice: 99.5,
        liqPrice: 90.5,
        openFee: 2.75,
        closeFee: 0,
        realizedPnl: -2.75,
        riskAmount: null,
        closeReason: null,
        note: '',
        openedAtMs: base,
        closedAtMs: null,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'exness-xau',
        accountId: 'default',
        market: 'cfd',
        quoteSource: 'exness',
        symbol: 'XAUUSD',
        side: 'LONG',
        status: 'OPEN',
        leverage: 10,
        margin: 500,
        initialMargin: 500,
        quantity: 50,
        initialQuantity: 50,
        entryPrice: 100,
        exitPrice: null,
        tpPrice: 105,
        slPrice: 95,
        liqPrice: 90.5,
        openFee: 2.75,
        closeFee: 0,
        realizedPnl: -2.75,
        riskAmount: null,
        closeReason: null,
        note: '',
        openedAtMs: base,
        closedAtMs: null,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      },
    ],
    closedPositions: [] as Array<Record<string, unknown>>,
    pendingOrders: [
      {
        id: 'gate-ord',
        accountId: 'default',
        market: 'cfd',
        quoteSource: 'gate',
        symbol: 'XAUUSD',
        side: 'LONG',
        orderType: 'LIMIT',
        status: 'PENDING',
        limitPrice: 100.2,
        leverage: 10,
        margin: 200,
        quantity: 20,
        tpPrice: null,
        slPrice: null,
        riskAmount: null,
        createdAtMs: base,
        filledAtMs: null,
        cancelledAtMs: null,
        positionId: null,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      },
    ],
    equityCurve: [],
    savedRecords: [],
  };

  // Exness bars pierce Gate's TP/SL/limit (99.2..101.8) without touching Exness TP/SL (95..105);
  // Gate bars pierce both Gate's and Exness's TP/SL (90..110).
  await page.route('**/api/cfd/candles?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const source = params.get('source') ?? 'gate';
    const step = intervals[params.get('interval') || '60'];
    const requestedAnchor = Number(params.get('replayCursor') || params.get('anchor') || base);
    const anchor = params.has('anchor') ? Math.min(requestedAnchor, Date.now() - 1000 * step) : requestedAnchor;
    const count = Number(params.get('limit') || 1000);
    // Mirror the CFD API's replay window, including bars after the cursor.
    const start = params.has('after') ? Number(params.get('after')) + step
      : params.has('before') ? Number(params.get('before')) - count * step
      : Math.floor(anchor / step) * step - Math.floor(count * 0.75) * step;
    const ohlc =
      source === 'exness'
        ? { open: 100, high: 101.8, low: 99.2, close: 100.5 }
        : { open: 100, high: 110, low: 90, close: 100 };
    const candles = Array.from({ length: count }, (_, index) => ({
      timestamp: start + index * step,
      ...ohlc,
    }));
    return route.fulfill({ json: { candles, source: source === 'exness' ? 'exness' : 'gate-cfd', volumeAvailable: false } });
  });

  const placedOrders: Array<Record<string, unknown>> = [];
  const settledEvents: Array<Record<string, unknown>> = [];

  await page.route('**/api/sim-trading/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    paths.push(path);
    if (path === '/api/sim-trading/state') {
      return route.fulfill({ json: simState });
    }
    if (path === '/api/sim-trading/orders' && request.method() === 'POST') {
      const payload = request.postDataJSON() as Record<string, unknown>;
      placedOrders.push(payload);
      const newPos = {
        ...simState.openPositions[1],
        id: `exness-new-${placedOrders.length}`,
        quoteSource: payload.quoteSource,
        entryPrice: Number(payload.price ?? 100.5),
        tpPrice: null,
        slPrice: null,
        openedAtMs: Number(payload.timeMs ?? base),
      };
      simState.openPositions = [newPos, ...simState.openPositions];
      return route.fulfill({ json: { state: simState, position: newPos } });
    }
    if (path === '/api/sim-trading/settle' && request.method() === 'POST') {
      const body = request.postDataJSON() as { events: Array<Record<string, unknown>> };
      settledEvents.push(...body.events);
      const closedIds = new Set(
        body.events
          .filter((ev) => ev.type === 'CLOSE_POSITION')
          .map((ev) => String(ev.positionId))
      );
      const filledIds = new Set(
        body.events
          .filter((ev) => ev.type === 'FILL_ORDER')
          .map((ev) => String(ev.orderId))
      );
      simState.openPositions = simState.openPositions.filter((p) => !closedIds.has(p.id));
      simState.pendingOrders = simState.pendingOrders.filter((o) => !filledIds.has(o.id));
      return route.fulfill({ json: { state: simState, appliedCount: body.events.length } });
    }
    return route.fulfill({ json: { state: simState } });
  });

  await page.addInitScript(() => localStorage.setItem('tiabtc-cfd-ui-v1', JSON.stringify({ preferredSource: 'exness' })));
  await page.goto('/?tab=cfd');
  await expect(page.locator('.chart-readout-bar')).toContainText('XAUUSD');

  // Exness Bid mode enables simulated trading and displays the Exness Bid source badge.
  await expect(page.locator('.sim-toolbar-toggle')).toBeEnabled();
  await expect.poll(() => paths.includes('/api/sim-trading/state')).toBe(true);
  await page.locator('.sim-toolbar-toggle').click();
  const panel = page.locator('.sim-panel');
  const drawer = page.locator('.sim-drawer');
  await expect(panel).toContainText('Exness Bid');
  await expect(drawer.locator('tbody')).toContainText('Exness');
  await expect(drawer.locator('tbody')).toContainText('Gate');

  // Advancing replay in Exness Bid never settles Gate CFD positions or pending limit orders.
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.free-replay-controls')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  expect(settledEvents).toEqual([]);

  // User can place simulated orders directly under Exness Bid with quoteSource === 'exness'.
  await panel.locator('.sim-submit-btn').click();
  await expect.poll(() => placedOrders.length).toBe(1);
  expect(placedOrders[0]).toMatchObject({
    market: 'cfd',
    quoteSource: 'exness',
    symbol: 'XAUUSD',
  });
  expect(settledEvents).toEqual([]);

  // Double-click can focus a past bar but must respect the same floor as ArrowLeft.
  const cursor = page.locator('.free-replay-cursor');
  const entryTime = await cursor.innerText();
  const canvas = await page.locator('.review-chart-area canvas').first().boundingBox();
  if (!canvas) throw new Error('Missing chart');
  await page.mouse.dblclick(canvas.x + canvas.width * 0.3, canvas.y + canvas.height * 0.4);
  await expect(page.getByText(/回放不能退到最近的模拟成交/)).toBeVisible();
  await expect(cursor).toHaveText(entryTime);

  // Keep the price stable while a close-all confirmation is awaiting a decision.
  await page.keyboard.press('Space');
  await expect(page.locator('.free-replay-status-pill')).toHaveClass(/is-playing/);
  await drawer.getByRole('button', { name: '全部平仓' }).click();
  await expect(page.locator('.confirm-overlay')).toBeVisible();
  const confirmedAt = await cursor.innerText();
  await page.waitForTimeout(1200); // More than one tick at 1x.
  await expect(cursor).toHaveText(confirmedAt);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(cursor).not.toHaveText(confirmedAt);
  await page.mouse.click(canvas.x + canvas.width * 0.3, canvas.y + canvas.height * 0.4);
  await page.keyboard.press('Space');
  await expect(page.locator('.free-replay-status-pill')).not.toHaveClass(/is-playing/);

  // Switching to Gate CFD settles ONLY Gate's position & order, never Exness Bid positions.
  await page.getByRole('button', { name: 'Gate CFD', exact: true }).click();
  await expect(panel).toContainText('Gate CFD');
  // The label switches before the asynchronous Gate candle request completes.
  await expect(panel.locator('.sim-symbol-strip-mark')).toHaveText(/^100(?:\.0+)?$/);
  expect(settledEvents).toEqual([]);
  const gateCursor = await page.locator('.free-replay-cursor').innerText();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.free-replay-cursor')).not.toHaveText(gateCursor);
  await expect.poll(() => settledEvents.length).toBeGreaterThan(0);
  expect(settledEvents.some((ev) => ev.positionId === 'gate-xau')).toBe(true);
  expect(settledEvents.some((ev) => ev.orderId === 'gate-ord')).toBe(true);
  expect(settledEvents.some((ev) => String(ev.positionId ?? '').startsWith('exness-'))).toBe(false);
});

test('CFD replay verifies a gap before revealing a repaired bar or crossing a confirmed break', async ({ page }) => {
  await mockApi(page);
  const start = Date.parse('2026-12-09T01:30:00+08:00');
  const bar = (i: number) => ({ timestamp: start + i * 300_000, open: 100, high: 105, low: 99, close: 101 });
  const candles = [...Array.from({ length: 200 }, (_, i) => bar(i - 199)), bar(2), bar(15), bar(16)];
  await page.route('**/api/cfd/candles?*', route => route.fulfill({ json: { candles } }));
  let checks = 0;
  await page.route('**/api/cfd/verify-gap?*', route => {
    const params = new URL(route.request().url()).searchParams;
    checks++;
    expect(Number(params.get('left'))).toBe(bar(checks < 3 ? 0 : 2).timestamp);
    expect(Number(params.get('right'))).toBe(bar(checks < 3 ? 2 : 15).timestamp);
    return route.fulfill({ json: { confirmedBreak: checks === 3, candles: checks === 2 ? [bar(1)] : [] } });
  });
  await page.goto('/?tab=cfd&symbol=NAS100&interval=5&t=' + start);
  const controls = page.locator('.free-replay-controls');
  await expect(controls).toContainText('当前 K 线: 2026-12-09 01:30');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.review-banner-error')).toContainText('回放已暂停');
  await expect(controls).toContainText('01:30');
  for (const time of ['01:35', '01:40', '02:45']) {
    await page.keyboard.press('ArrowRight');
    await expect(controls).toContainText(time);
  }
  expect(checks).toBe(3);
  await page.keyboard.press('ArrowLeft');
  await expect(controls).toContainText('01:40');
});

test('Bybit replay checks both edges of a claimed cache gap and never treats it as a break', async ({ page }) => {
  await mockApi(page);
  const bar = (i: number) => ({ timestamp: base + i * 900_000, open: 100, high: 105, low: 99, close: 101, volume: 10 });
  let checks = 0;
  await page.route('**/api/chart/candles?*', route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has('cutoff')) {
      expect(Number(params.get('after'))).toBe(base - 1);
      expect(Number(params.get('cutoff'))).toBe(bar(2).timestamp);
      checks++;
      return route.fulfill({ json: { candles: checks === 1 ? [bar(0), bar(2)] : [bar(0), bar(1), bar(2)] } });
    }
    const candles = Array.from({ length: 300 }, (_, i) => i - 200).filter(i => i !== 1).map(bar);
    return route.fulfill({ json: { candles } });
  });
  await page.goto('/?tab=review&symbol=BTCUSDT&interval=15&t=' + base);
  const controls = page.locator('.free-replay-controls');
  await expect(controls).toContainText('当前 K 线: 2024-01-01 08:00');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.review-banner-error')).toContainText('回放已暂停');
  await expect(controls).toContainText('08:00');
  await page.keyboard.press('ArrowRight');
  await expect(controls).toContainText('08:15');
  expect(checks).toBe(2);
});

test('the legacy EMA trio becomes one native toggle, preserving other indicators and visibility', async ({ page }) => {
  await mockApi(page);
  await page.addInitScript(() => {
    const key = 'tiabtc-tradecanvas-indicators-perpetual-v1';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ indicators: [
      ...[20, 60, 120].map(period => ({ id: 'ema', instanceId: 'ema-' + period, params: { period, source: 'close' },
        style: { colors: ['#137abc'], lineWidths: [3] } })),
      { id: 'rsi', instanceId: 'rsi-1', params: { period: 14 } },
    ] }));
  });
  await page.goto('/?tab=review');
  const toggle = (action: string) => page.getByRole('button', { name: action + ' EMA 20 60 120', exact: true });
  const legend = page.getByRole('button', { name: 'EMA 20 60 120', exact: true });
  await legend.hover();
  await toggle('隐藏').click();
  await expect(toggle('显示')).toHaveCount(1);
  await page.reload();
  await expect(toggle('显示')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '设置 RSI 14', exact: true })).toHaveCount(1);
  await legend.hover();
  await toggle('显示').click();
  await expect(toggle('隐藏')).toHaveCount(1);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('tiabtc-tradecanvas-indicators-perpetual-v1')!));
  expect(saved.indicators[0].style.colors).toEqual(['#137abc', '#137abc', '#137abc']);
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
  const labels = page.locator('.chart-drawing-overlay text[pointer-events="none"]');
  const entryMarker = page.getByRole('img', { name: '做空入场 · 173.84' });
  await page.goto(entryLink);
  await expect(page.locator('.sim-toolbar-toggle')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('EURJPY');
  await expect(page.getByRole('button', { name: '5m', exact: true })).toHaveClass('active');
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:25');
  await expect(chartReadout).toContainText('2026-11-23 06:25');
  await expect(labels).toHaveText(['入场', '止损', '止盈']);
  await expect(labels.first().locator('..')).toHaveAttribute('pointer-events', 'none');
  await expect(page.getByRole('region', { name: '交易计划' })).toContainText('173.84');
  await expect(entryMarker.locator('circle')).toBeVisible();
  await expect(entryMarker.locator('line')).toHaveAttribute('y2', /^[1-9]\d*$/);
  await page.keyboard.press('ArrowRight');
  await expect(controls).toContainText('当前 K 线: 2026-11-23 06:30');
  await page.getByRole('button', { name: '定位入场' }).click();
  await expect(entryMarker.locator('circle')).toBeVisible();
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
  const timeMarker = page.getByRole('img', { name: '入场时间', exact: true });
  await expect(timeMarker).toBeVisible();
  await expect(timeMarker.locator('circle')).toHaveCount(0);
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(labels).toHaveText(['波段目标']);
  await expect(page).toHaveURL(/interval=60/);
  await page.getByRole('button', { name: '关闭交易计划' }).click();
  await expect(timeMarker).toHaveCount(0);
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

test('Bybit approval opens an unregistered perpetual, reveals the entry bar and isolates market data', async ({ page }) => {
  const paths: string[] = [];
  await mockApi(page, paths);
  await page.route('**/api/chart/candles?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('symbol') === 'UNKNOWNUSDT') {
      return route.fulfill({ status: 400, json: { error: 'Bybit USDT 永续目录中没有 UNKNOWNUSDT' } });
    }
    return route.fallback();
  });
  const symbolWrites: string[] = [];
  const candleSymbols: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/symbols' && request.method() !== 'GET') symbolWrites.push(request.method());
    if (url.pathname === '/api/chart/candles') {
      const symbol = url.searchParams.get('symbol') ?? '';
      candleSymbols.push(symbol);
    }
  });
  await page.goto(`/?tab=review&symbol=LTCUSDT&interval=15&t=${base}&side=long&entry=100.5&sl=99.4&tp=101.5`);
  await expect(page.getByRole('region', { name: '交易计划' })).toContainText('Bybit USDT 永续');
  await expect(page.locator('.sim-toolbar-toggle')).toHaveCount(0);
  expect(paths).not.toContain('/api/sim-trading/state');
  await expect(page.getByRole('img', { name: '做多入场 · 100.5' }).locator('circle')).toBeVisible();
  await expect(page.getByRole('button', { name: '15m', exact: true })).toHaveClass('active');
  const controls = page.locator('.free-replay-controls');
  await expect(controls).toContainText('当前 K 线: 2024-01-01 08:00');
  await page.keyboard.press('ArrowRight');
  await expect(controls).toContainText('当前 K 线: 2024-01-01 08:15');
  expect(paths).not.toContain('/api/cfd/candles');
  expect(paths).not.toContain('/api/paper-trades');
  expect(candleSymbols).toContain('LTCUSDT');

  await page.reload();
  await expect(controls).toContainText('当前 K 线: 2024-01-01 08:00');
  await page.locator('.app-header-reveal').hover({ force: true });
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=cfd$/);
  await expect(page.getByRole('region', { name: '交易计划' })).toHaveCount(0);
  await page.locator('.app-header-reveal').hover({ force: true });
  await page.getByRole('button', { name: '行情复盘', exact: true }).click();
  await expect(controls).toContainText('当前 K 线: 2024-01-01 08:00');
  await page.locator('.chart-canvas-price-pane').hover({ position: { x: 200, y: 200 } });
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(page).toHaveURL(/interval=60/);
  await expect(page.getByRole('region', { name: '交易计划' })).toContainText('LTCUSDT');
  await page.getByRole('button', { name: '关闭交易计划' }).click();
  await expect(page).toHaveURL(/\?tab=review$/);
  await expect(page.getByRole('region', { name: '交易计划' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'LTCUSDT', exact: true })).toBeVisible();

  await page.goto(`/?tab=review&symbol=UNKNOWNUSDT&t=${base}&entry=100`);
  await expect(page.getByText(/Bybit USDT 永续目录中没有 UNKNOWNUSDT/)).toBeVisible();
  await expect(page).toHaveURL(/symbol=UNKNOWNUSDT/);
  expect(symbolWrites).toEqual([]);
});

test('CFD approval errors stay in Global Markets and video links keep their own context', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?tab=cfd');
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('XAUUSD');
  await expect(page.getByRole('button', { name: '1h', exact: true })).toHaveClass('active');
  await page.goto('/?tab=cfd&symbol=EURJPY&t=invalid');
  await expect(page.getByText(/交易链接的入场时间无效/)).toBeVisible();
  await page.clock.setFixedTime(new Date(base + 2_000));
  await page.goto(`/?tab=cfd&symbol=NAS100&t=${base}&entry=100`);
  await expect(page.getByText(/入场时间暂无对应的 Gate CFD K 线/)).toBeVisible();
  await expect(page.getByRole('region', { name: '交易计划' })).toContainText('100');
  await expect(page.getByRole('img', { name: '计划入场 · 100', exact: true }).locator('circle')).toHaveAttribute('fill', '#fff');
  await expect(page.getByRole('img', { name: '入场 · 100', exact: true })).toHaveCount(0);
  await expect(page.locator('.free-replay-controls')).toContainText('当前 K 线: 2024-01-01 07:55');
  await page.goto(`/?tab=cfd&symbol=UNKNOWN&t=${base}`);
  await expect(page.getByText(/Gate CFD 品种目录中没有 UNKNOWN/)).toBeVisible();
  await expect(page.getByRole('button', { name: '全球市场品种' })).toContainText('XAUUSD');
  await page.goto(`/?tab=review&symbol=BTCUSDT&videoId=one&videoTitle=fixture&anchorTimeMs=${base}&t=${base}`);
  await expect(page.getByText(/正在复盘视频: fixture/)).toBeVisible();
  expect(new URL(page.url()).searchParams.has('t')).toBe(false);
  await page.getByRole('button', { name: '全球市场', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=cfd$/);
});

test('trade marker follows the chart during continuous drag without changing replay time', async ({ page }) => {
  await mockApi(page);
  const plan = { symbol: 'BTCUSDT', entryTime: base, interval: '5', entry: 100, sl: 99, tp: [101, 102] };
  await page.goto('/?tab=review#' + new URLSearchParams({ plan: JSON.stringify(plan) }));
  const marker = page.getByRole('img', { name: '入场 · 100' }).locator('circle');
  await expect(marker).toBeVisible();
  const plot = page.locator('[data-review-plot]');
  const box = (await plot.boundingBox())!;
  const x = Math.round(box.x + box.width * 0.35);
  const y = Math.round(box.y + box.height * 0.45);
  await page.mouse.move(x, y);
  await page.mouse.down();
  const start = await marker.evaluate((circle, x0) => {
    const startX = Number(circle.getAttribute('cx'));
    const errors: number[] = [];
    // TradeCanvas handles document mousemove; sample after it schedules the
    // frame. Pointermove fires earlier and would observe the previous frame.
    const onMove = (event: MouseEvent) => {
      const expected = startX + event.clientX - x0;
      requestAnimationFrame(() => errors.push(Math.abs(Number(circle.getAttribute('cx')) - expected)));
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', () => {
      window.removeEventListener('mousemove', onMove);
      circle.setAttribute('data-drag-errors', JSON.stringify(errors));
    }, { once: true });
    return startX;
  }, x);
  await page.mouse.move(x + 240, y, { steps: 40 });
  await page.mouse.up();
  await expect.poll(async () => Number(await marker.getAttribute('cx')) - start).toBeCloseTo(240, 0);
  const samples: number[] = JSON.parse((await marker.getAttribute('data-drag-errors'))!);
  // Allow coalesced input on a busy machine, but reject a systematic one-step lag.
  expect(samples.length).toBeGreaterThan(10);
  expect(samples.filter((error) => error < 1).length).toBeGreaterThan(samples.length * 0.8);
  await expect(page.locator('.free-replay-controls')).toContainText('当前 K 线: 2024-01-01 08:00');
});

test('JSON trade links hide future fills, reveal the full trade and switch records independently', async ({ page }) => {
  await mockApi(page);
  const plan = [
    { symbol: 'BTCUSDT', entryTime: base, entry: 100, sl: 99, tp: [101, 102],
      exits: [{ time: base + 600000, price: 101 }, { time: base + 1800000, price: 102 }] },
    { symbol: 'ETHUSDT', entryTime: base, interval: '15', entry: 101 },
  ];
  await page.goto('/?tab=review#' + new URLSearchParams({ plan: JSON.stringify(plan) }));
  await expect(page.getByRole('img', { name: '入场 · 100' })).toBeVisible();
  await expect(page.locator('.review-plan-exits')).toHaveCount(0);
  await expect(page.getByRole('img', { name: /平仓/ })).toHaveCount(0);
  await page.getByRole('button', { name: '查看全程' }).click();
  await expect(page.getByRole('img', { name: /平仓/ })).toHaveCount(2);
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('button', { name: '查看全程' })).toBeVisible();
  await expect(page.locator('.review-plan-exits')).toHaveCount(0);
  await expect(page.getByRole('img', { name: '入场 · 100' })).toBeVisible();
  await page.getByRole('button', { name: '查看全程' }).click();
  await expect(page.getByRole('button', { name: '定位交易' })).toBeEnabled();
  await page.getByRole('button', { name: '15m', exact: true }).click();
  await expect(page.getByRole('button', { name: '定位交易' })).toBeEnabled();
  await page.getByRole('button', { name: '下一笔', exact: true }).click();
  await expect(page.locator('.review-setup-banner')).toContainText('ETHUSDT');
  await expect(page.locator('.review-plan-exits')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.review-setup-banner')).toContainText('ETHUSDT');
  await page.getByRole('button', { name: '上一笔', exact: true }).click();
  await expect(page.getByRole('button', { name: '从入场回放' })).toBeVisible();
  await expect(page.getByRole('img', { name: /平仓/ })).toHaveCount(2);
});

test('pasted JSON opens an encoded fragment without sending the plan in the query', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?tab=review');
  await page.locator('.review-toolbar-more summary').click();
  await page.getByRole('button', { name: '粘贴交易 JSON' }).click();
  const plan = { symbol: 'BTCUSDT', entryTime: '2024-01-01T08:00:00+08:00', id: '复盘 + 分批 & #1' };
  await page.getByLabel(/交易 JSON ·/).fill(JSON.stringify(plan));
  // Intercept the new tab before it can load the app or contact the API.
  await page.context().route('**/?tab=review', (route) => route.fulfill({ contentType: 'text/html', body: 'fixture' }));
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: '在新标签页打开' }).click();
  const tab = await opened;
  const url = new URL(tab.url());
  expect(url.search).toBe('?tab=review');
  expect(JSON.parse(new URLSearchParams(url.hash.slice(1)).get('plan')!)).toEqual(plan);
  await tab.close();
});

test('JSON trade links use the selected CFD source and label fallback quotes', async ({ page }) => {
  await mockApi(page);
  await page.route('**/api/cfd/symbols', (route) => route.fulfill({ json: {
    exnessConfigured: true, symbols: [{ symbol: 'XAUUSD', exnessSupported: true }, { symbol: 'NAS100' }],
  } }));
  const sources: string[] = [];
  await page.route('**/api/cfd/candles?*', async (route) => {
    sources.push(new URL(route.request().url()).searchParams.get('source') ?? 'gate');
    return route.fallback();
  });
  const plan = ['XAUUSD', 'NAS100', 'UNKNOWN'].map((symbol) => ({ symbol, source: 'exness', entryTime: base }));
  await page.goto('/?tab=cfd#' + new URLSearchParams({ plan: JSON.stringify(plan) }));
  await expect(page.locator('.review-setup-banner')).toContainText('Exness Bid');
  await expect.poll(() => sources[0]).toBe('exness');
  await page.getByRole('button', { name: 'Gate CFD', exact: true }).click();
  await expect(page.locator('.review-setup-banner')).toContainText('Gate CFD');
  await expect.poll(() => sources.at(-1)).toBe('gate');
  await page.getByRole('button', { name: '下一笔', exact: true }).click();
  await expect(page.getByText(/图中为 Gate CFD 参考报价/)).toBeVisible();
  await page.getByRole('button', { name: '下一笔', exact: true }).click();
  await expect(page.getByText(/全球市场目录中没有 UNKNOWN/)).toBeVisible();
  await page.getByRole('button', { name: '上一笔', exact: true }).click();
  await expect(page.locator('.review-setup-banner')).toContainText('NAS100');
});

test('record links resolve the correct venue and reject absent IDs', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?tab=positions#venue=gate&positionId=2');
  await expect(page.locator('.bitlang-chart-header .posrev-exchange-badge')).toHaveText('Gate');
  await page.goto('/?tab=positions#venue=bitget&positionId=2');
  await expect(page.getByText(/未找到该仓位/)).toBeVisible();
  await page.goto('/?tab=bitlang#tradeId=' + tradeId(2));
  await expect(page.locator('.bitlang-chart-header .posrev-header-pnl')).toContainText('+20.00 USDT');
  await page.goto('/?tab=bitlang#tradeId=missing');
  await expect(page.getByText(/当前交割单中未找到/)).toBeVisible();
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
      if (request.method() === 'PUT' && archive) Object.assign(archive, request.postDataJSON());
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
  const labels = page.locator('.chart-drawing-overlay text[pointer-events="none"]');
  await expect(labels).toHaveText(['入场', '止损', '止盈']);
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
    .toEqual(['入场', '止损', '止盈']);
  // Let pending viewport saves finish while the fixture still intercepts requests.
  const archiveStatus = page.locator('.review-archives-panel [role="status"]');
  await expect(archiveStatus).toHaveText('已保存');
  await page.reload();
  await checkDrawingTree(page, ['画线 global', '入场', '止损', '止盈']);
  await expect(archiveStatus).toHaveText('已保存');
  expect(publicDrawingWrites).toHaveLength(0);
});

async function checkDrawingTree(page: Page, names: string[]) {
  const toggle = page.getByRole('button', { name: '对象', exact: true });
  await toggle.click();
  const rows = page.locator('.tcw-tree-row[data-drawing-id]');
  await expect(rows).toHaveCount(names.length);
  for (const name of names) await expect(rows.filter({ hasText: name })).toHaveCount(1);
  await toggle.click();
}

test('Bitlang toggles all same-symbol trades independently of list filters and remembers the choice', async ({ page }) => {
  const requests: string[] = [];
  await mockApi(page, requests);
  await page.route('**/bitlang-trades.json', route => route.fulfill({ json: {
    source: 'fixture', generatedAt: new Date(base).toISOString(),
    trades: [trades[0], { ...trades[1], instrument: 'ETH-USDT-SWAP' }, trades[2]],
  } }));
  await page.goto('/?tab=bitlang');
  const pending = page.getByRole('button', { name: '待复盘', exact: true });
  await pending.click();
  await expect(page.locator('.bitlang-trade-row')).toHaveCount(1);
  const toggle = page.getByRole('button', { name: /^(显示|隐藏)其他交易$/ });
  await expect(toggle).toHaveAttribute('title', /BTCUSDT 的其他 1 笔交易/);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  requests.length = 0;
  await toggle.click();
  await expect(toggle).toHaveText('显示其他交易');
  expect(requests.filter(path => path.endsWith('/drawings') || path.endsWith('/candles'))).toEqual([]);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(toggle).toHaveText('显示其他交易');
  await pending.click();
  await page.locator(`[data-review-id="${tradeId(2)}"]`).click();
  await expect(toggle).toHaveCount(0);
  await page.locator(`[data-review-id="${tradeId(1)}"]`).click();
  await expect(toggle).toHaveText('显示其他交易');
  await toggle.click();
  await expect(toggle).toHaveText('隐藏其他交易');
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
  await checkDrawingTree(page, [`画线 ${tradeId(2)}`]);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出复盘卡片' }).click();
  const download = await downloadPromise;
  const html = await readFile((await download.path())!, 'utf8');
  expect(html).toContain('已保存复盘笔记'); expect(html).toContain('data:image/png;base64,'); expect(html).toContain('原始备注');
  await page.getByRole('button', { name: '1h', exact: true }).click();
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  await checkDrawingTree(page, [`画线 ${tradeId(2)}`]);
  await page.locator(`[data-review-id="${tradeId(1)}"]`).click();
  await checkDrawingTree(page, [`画线 ${tradeId(1)}`]);
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.getByRole('group', { name: '统计时间范围' }).getByRole('button', { name: '7 天', exact: true }).click();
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
  await page.getByRole('button', { name: /^筛选/ }).click();
  await page.getByRole('button', { name: 'Gate CFD', exact: true }).click();
  await page.getByRole('button', { name: /^筛选/ }).click();
  await page.locator('select:has(option[value="7d"])').selectOption('all');
  await expect(page.locator('[data-review-id]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
  await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Gate CFD');
  const chart = page.locator('.chart-canvas-price-pane');
  await chart.hover({ position: { x: 200, y: 150 } });
  await expect(page.locator('.bitlang-candle-readout')).toContainText('开');
  await expect(page.locator('.bitlang-candle-readout')).not.toContainText('量');
  await checkDrawingTree(page, ['画线 101']);
  for (const name of ['1m', '5m', '15m', '1h', '4h', '1d', '1w']) {
    await page.getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('button', { name: '导出复盘卡片' })).toBeEnabled();
    await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Gate CFD');
  }
  await page.reload();
  await expect(page.locator('[data-review-id]')).toHaveCount(1);
  await page.getByRole('button', { name: /^筛选/ }).click();
  await expect(page.getByRole('button', { name: 'Gate CFD', exact: true })).toHaveClass(/active/);
  await page.getByRole('button', { name: '看板', exact: true }).click();
  await page.getByLabel('账户市场').selectOption('cfd');
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(page.locator('.posdash-balance-chip')).toContainText('500.00 USD');
  await expect(page.locator('.posdash-container')).toContainText('Gate CFD');
  await expect(page.locator('.posdash-currency-unit').filter({ hasText: /^USD$/ })).toBeVisible();
  expect(requests).not.toContain('/api/paper-trades');
});

test('Exness edge retry restores the original partial window without reloading the trade', async ({ page }) => {
  await mockApi(page);
  const entryTimeMs = Date.now() - 86_400_000;
  const position = { ...positions[0], venue: 'exness', unifiedSymbol: 'BTCUSD', entryTimeMs,
    exitTimeMs: entryTimeMs + 60_000, currency: 'USD' };
  const marketKey = 'exness:fixture';
  let tradeRequests = 0;
  const earlierWindows: { before: string; retry: boolean }[] = [];
  await page.route('**/api/position-review', (route) => route.fulfill({ json: {
    configured: true, venues: { exness: true }, positions: [position], tags: [],
    exnessMarket: { configured: true, currency: 'USD', marketKey },
  } }));
  await page.route('**/api/position-review/candles?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const step = intervals[params.get('interval') ?? '5'];
    const before = params.get('before');
    const retry = params.get('retry') === '1';
    const rows = (start: number, count: number) => Array.from({ length: count }, (_, index) => ({
      timestamp: start + index * step, open: 100, high: 102, low: 99, close: 101,
    }));
    const batch = { source: 'exness', candleVenue: marketKey, volumeAvailable: false };
    if (params.has('after')) return route.fulfill({ json: { ...batch, candles: [] } });
    if (!before) {
      tradeRequests++;
      const start = Math.floor(entryTimeMs / step) * step - 25 * step;
      return route.fulfill({ json: { ...batch, candles: rows(start, 180) } });
    }
    earlierWindows.push({ before, retry });
    if (retry) return route.fulfill({ json: { ...batch, candles: rows(Number(before) - 120 * step, 120) } });
    if (earlierWindows.length === 1) return route.fulfill({ json: {
      ...batch, candles: rows(Number(before) - 5 * step, 5), warning: 'Exness行情连接中断，请检查网络后重试',
    } });
    return route.fulfill({ json: { ...batch, candles: [] } });
  });
  await page.goto('/?tab=positions');
  await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Exness · Bid');
  const warning = page.locator('.bitlang-chart-status.warning');
  const chart = await page.locator('.chart-canvas-price-pane').boundingBox();
  if (!chart) throw new Error('仓位图表未渲染');
  await page.mouse.move(chart.x + 280, chart.y + 260);
  await page.mouse.down();
  await page.mouse.move(chart.x + 680, chart.y + 260, { steps: 8 });
  await page.mouse.up();
  await expect(warning).toContainText('Exness行情连接中断');
  const initialTradeRequests = tradeRequests;
  const retryButton = warning.getByRole('button', { name: '重试' });
  await expect(retryButton).toHaveCSS('cursor', 'pointer');
  await expect(retryButton).toHaveCSS('border-radius', '6px');
  await retryButton.click();
  await expect(warning).toHaveCount(0);
  expect(earlierWindows.find((request) => request.retry)).toEqual({
    before: earlierWindows[0].before, retry: true,
  });
  expect(tradeRequests).toBe(initialTradeRequests);
  await expect(page.locator('.posrev-venue-badge')).toHaveText('K 线来源 Exness · Bid');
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
  await page.locator('select:has(option[value="7d"])').selectOption('all');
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
  await page.locator('.app-header-dock').hover();
  await page.getByRole('button', { name: '切换到暗色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '刷新性能记录', exact: true }).click();
  await expect(page.locator('.performance-table')).toContainText('GET /api/position-review');
  await page.screenshot({ path: test.info().outputPath('settings-performance.png') });
});
