# AI 单子展示接口

Agent 从交易计划中提取品种、入场时间、方向和价位，生成链接交给用户。每条链接展示一笔计划，由 `tab` 选择行情来源和工作台。

## 调用方式

- 方法和路径为 `GET /`，用 URL 查询参数传入计划。打开后返回工作台 HTML，交易计划由浏览器渲染。
- 本机前端地址默认为 `http://127.0.0.1:3000/`。工作台需已启动。使用自定义地址时，以用户浏览器能访问的工作台前端地址为准。
- 打开链接为只读展示。用户可在页面通过「复盘档案 → 保存本次复盘」把计划价位线保存到独立档案。

- [打开 Bybit BTCUSDT 多单示例，北京时间 2026-11-17 15:00](http://127.0.0.1:3000/?tab=review&symbol=BTCUSDT&interval=5&t=1794898800000&side=long&entry=64518.2&sl=64300&tp=65000&id=bybit-demo)
- [打开 Gate CFD EURJPY 空单示例，北京时间 2026-11-23 06:30](http://127.0.0.1:3000/?tab=cfd&symbol=EURJPY&interval=5&t=1795386600000&side=short&entry=173.84&sl=174.114&tp=173.735&id=example-01)

## 参数

| 参数 | 必填 | 格式和含义 |
| --- | --- | --- |
| `tab` | 是 | `review` 打开「行情复盘」，读取 Bybit USDT 永续。 `cfd` 打开「全球市场」，读取 Gate CFD。 |
| `symbol` | 是 | Bybit 使用 `BTCUSDT`、`ETHUSDT` 等紧凑的 USDT 永续代码。Gate CFD 使用 `EURJPY`、`XAUUSD`、`NAS100` 等目录代码。 |
| `t` | 是 | 入场标注时间。使用 Unix 毫秒整数，或带时区的 ISO 8601，例如 `2026-11-23T06:30:00+08:00`。取值从 `1500000000000` 起，且不得晚于浏览器当前时间。 |
| `interval` | 否 | K 线周期。可选 `1`、`5`、`15`、`60`、`240`、`D`、`W`，分别对应 1 分钟、5 分钟、15 分钟、1 小时、4 小时、日线、周线。省略时为 `5`。 |
| `side` | 否 | `long`（做多）或 `short`（做空）。兼容 `多` 和 `空`。 |
| `entry` | 否 | 计划入场价。蓝色实线及入场价圆点。省略时，图表只标记可定位的入场时间。 |
| `sl` | 否 | 计划止损价。红色虚线。 |
| `tp` | 否 | 计划止盈价。绿色虚线。 |
| `swing` | 否 | 计划波段目标价。橙色虚线。 |
| `id` | 否 | 显示在计划摘要中的编号或短标题。页面取去除首尾空白后的前 100 个字符。 |

四个价位均使用所选品种及行情来源的报价单位，传有限正数，使用小数点。只传原计划给出的参数。缺少品种或可定位的时间时，先补齐这两个字段。方向和价位缺失时可直接省略。优先用 `URLSearchParams` 构造查询串。若手动拼接，必须将时区里的 `+` 编码为 `%2B`。

- Bybit 在线时，目录中的 USDT 永续合约可直接打开，包括尚未加入本机合约列表的 `LTCUSDT`。如需预先核对，可请求 `GET /api/symbols/search?q=LTCUSDT&limit=1`，精确匹配返回的 `symbols[].symbol`。离线时使用本机已有的 Bybit 行情。
- Gate CFD 品种可通过 `GET /api/cfd/symbols` 核对，匹配返回的 `symbols[].symbol`。使用目录代码。

## Agent 生成链接示例

下面的 JavaScript 接收已确认的品种代码和 Unix 毫秒。ISO 8601 输入自带明确时区时，可先用 `Date.parse()` 得到毫秒。

```js
function buildTradeDisplayUrl(signal, origin = 'http://127.0.0.1:3000') {
  const url = new URL('/', origin)
  const tab = signal.tab ?? 'cfd'
  if (tab !== 'review' && tab !== 'cfd') {
    throw new Error('tab 必须是 review 或 cfd')
  }
  const symbol = signal.symbol?.trim().toUpperCase()
  const symbolPattern = tab === 'review' ? /^[A-Z0-9]{3,15}USDT$/ : /^[A-Z0-9][A-Z0-9._-]{0,39}$/
  if (!symbol || !symbolPattern.test(symbol)) {
    throw new Error('请提供所选市场的有效品种代码')
  }
  if (!Number.isSafeInteger(signal.t) || signal.t < 1500000000000 || signal.t > Date.now()) {
    throw new Error('t 必须是有效的历史 Unix 毫秒')
  }
  url.searchParams.set('tab', tab)
  url.searchParams.set('symbol', symbol)
  url.searchParams.set('t', String(signal.t))

  for (const key of ['interval', 'side', 'entry', 'sl', 'tp', 'swing', 'id']) {
    const value = signal[key]
    if (value != null && String(value).trim() !== '') {
      url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

const link = buildTradeDisplayUrl({
  tab: 'review',
  symbol: 'BTCUSDT',
  interval: '5',
  t: Date.parse('2026-11-17T15:00:00+08:00'),
  side: 'long',
  entry: 64518.2,
  sl: 64300,
  tp: 65000,
  id: 'bybit-demo',
})
```

Agent 可以直接返回可点击的链接，并在链接文字中注明品种、方向和入场价。只生成链接时，交付状态写「复盘链接已生成」。需要确认实际呈现时，在浏览器检查「交易计划」摘要里的品种、方向、北京时间和价位。

## 页面结果

| 情况 | 页面表现 |
| --- | --- |
| 入场时间对应已收盘 K 线 | 回放暂停在该根 K 线。蓝色竖线指向该线，有入场价时以实心圆标记计划价。 |
| 入场时间落在可定位的短缺口 | 显示行情缺失提示，有入场价时在空档以空心圆标记计划价。 |
| 休市或缺少可定位的行情 | 摘要仍显示交易计划及价位。 |
| 入场时间、品种代码格式或周期无效 | 页面提示参数问题。 |
| Bybit 目录中无此合约或目录暂不可用 | 页面保留原交易计划，并显示合约校验结果。目录恢复后可点「重试」。 |
| Gate CFD 目录中无此品种 | 页面提示并切换到可用品种。 |
| 可选方向或价位无效 | 页面提示并忽略相应字段，其余有效字段照常展示。 |

页面时间统一显示为北京时间。拖动后可点「定位入场」重新聚焦，按右方向键逐根推进。刷新有效的计划链接会重新定位入场。切换品种或周期、退出或重新开始回放时，当前计划参数和临时标记会被清除。
