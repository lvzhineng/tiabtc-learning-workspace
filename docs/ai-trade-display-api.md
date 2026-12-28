# 交易复盘链接

在本机启动工作台。打开「行情复盘」或「全球市场」，选择「更多 → 粘贴交易 JSON」，粘贴一笔交易对象或同一工作台的交易数组，点「在新标签页打开」。也可由脚本生成链接。

[查看 BTCUSDT 分批平仓示例](http://127.0.0.1:3000/?tab=review#plan=%7B%22symbol%22%3A%22BTCUSDT%22%2C%22source%22%3A%22bybit%22%2C%22interval%22%3A%225%22%2C%22entryTime%22%3A%222026-11-17T15%3A00%3A00%2B08%3A00%22%2C%22side%22%3A%22long%22%2C%22entry%22%3A64518.2%2C%22sl%22%3A64300%2C%22tp%22%3A%5B64600%2C65000%5D%2C%22exits%22%3A%5B%7B%22time%22%3A%222026-11-17T15%3A10%3A00%2B08%3A00%22%2C%22price%22%3A64600%7D%2C%7B%22time%22%3A%222026-11-17T15%3A30%3A00%2B08%3A00%22%2C%22price%22%3A64560%7D%5D%2C%22mode%22%3A%22full%22%2C%22id%22%3A%22demo%22%7D)。以下为演示数据，成交价格仅用于说明格式。

```json
{
  "symbol": "BTCUSDT",
  "source": "bybit",
  "interval": "5",
  "entryTime": "2026-11-17T15:00:00+08:00",
  "side": "long",
  "entry": 64518.2,
  "sl": 64300,
  "tp": [
    64600,
    65000
  ],
  "exits": [
    {
      "time": "2026-11-17T15:10:00+08:00",
      "price": 64600
    },
    {
      "time": "2026-11-17T15:30:00+08:00",
      "price": 64560
    }
  ],
  "mode": "full",
  "id": "demo"
}
```

只定位入场时间时，最少传入 `{"symbol":"BTCUSDT","entryTime":1794898800000}`。缺少方向、价格或实际成交记录时可省略相应字段。

## 用脚本生成链接

```js
function reviewUrl(tab, plan, index = 1, origin = 'http://127.0.0.1:3000') {
  const url = new URL('/', origin)
  url.searchParams.set('tab', tab)
  const fragment = new URLSearchParams({ plan: JSON.stringify(plan) })
  if (index !== 1) fragment.set('index', String(index))
  url.hash = fragment.toString()
  return url.href
}

const link = reviewUrl('cfd', [
  { symbol: 'EURJPY', source: 'gate', entryTime: '2026-11-23T06:30:00+08:00',
    side: 'short', entry: 173.84, sl: 174.114, tp: 173.735 },
  { symbol: 'XAUUSD', source: 'exness', entryTime: '2026-11-23T16:00:00+08:00',
    interval: '15', mode: 'full' }
])
```

`tab=review` 进入 Bybit USDT 永续行情复盘，`tab=cfd` 进入全球市场。单笔和多笔使用同一格式，多笔可用「上一笔」「下一笔」切换，`index` 从 1 开始。当前笔的周期、展示模式和行情源调整会更新地址栏，其他笔保持原设置。单次最多 50 笔，JSON 文本最多 16000 个 UTF-16 代码单元。某些聊天或表格软件可能会截断长链接，遇到这种情况可拆分数组或直接粘贴 JSON。

浏览器通过 `GET /` 打开前端。使用 `#plan` 时，浏览器不会把片段随页面请求发送到服务器。图表仍按品种和时间请求行情。链接包含整组原始输入，能被浏览器历史、剪贴板和收到链接的人读取。只填写展示所需字段，不要放入凭据或账户隐私信息。

## 交易字段

| 字段 | 含义 |
| --- | --- |
| `symbol` | 必填。永续合约用 BTCUSDT 等紧凑代码，全球市场用 XAUUSD、EURJPY、NAS100 等目录代码。 |
| `entryTime` | 必填。Unix 毫秒或带时区 ISO 8601。最早为 1500000000000 毫秒，所有时间均不得晚于当前时间。页面显示北京时间。 |
| `source` | 行情复盘使用 `bybit`。全球市场可指定 `gate` 或 `exness`，省略时沿用本机行情偏好。Exness 需已连接且支持该品种，否则显示 Gate CFD 参考报价并提示。 |
| `mode` | 默认 `replay` 暂停在入场 K 线收盘处。选择 `full` 查看全程及后续行情。 |
| `interval` | 默认 `5`。支持 `1`、`5`、`15`、`60`、`240`、`D`、`W`。 |
| `side` | `long` 或 `short`，也可用多、空。 |
| `entry`、`sl`、`swing` | 入场、止损、波段目标价。各价位均为有限正数，单位与行情源一致。 |
| `tp` | 一个止盈价，或按计划顺序排列的最多 10 个止盈价，例如 `[64600,65000]`。 |
| `exits` | 按时间升序提供的平仓明细数组，最多 30 笔。每项含 `time` 和 `price`，时间不能早于入场。仅展示传入的成交，不推算数量、盈亏或是否全部平仓。 |
| `id` | 计划的展示编号或短标题，最多 100 个字符。 |

回放时只展示已揭示时段内的平仓点，平仓时间恰好等于下一根开盘时会等到该时段揭示。切周期保留进度，刷新回到所选周期的入场 K 线。「查看全程」聚焦入场到最后一笔平仓，可点「从入场回放」重新开始。首次全程加载保留入场前约 150 根预热区间，最多请求 1000 根。超出窗口或遇到休市时保留成交摘要并提示，可切换更大周期。没有行情的位置不补造 K 线。

蓝线为入场，红色和绿色区域分别指向止损与最后一个止盈目标，紫色标记代表实际传入的平仓点。R 表示目标价差与止损价差之比，不包含手续费。临时标记不写入公共画线，手动「保存本次复盘」可将计划水平线复制进独立档案。要保留原始分批成交和整组交易，请使用「复制交易链接」。

原有表格链接仍支持 `?tab=review&symbol=BTCUSDT&t=1794898800000&interval=5` 形式，`t` 对应 `entryTime`。手动拼接时区中的加号需写为 `%2B`。

## 打开本机已有交易

在「仓位复盘」或「bit浪浪实盘分析」选中一笔，点「复制链接」。工作台会按 ID 切到 K 线视图，必要时放宽列表筛选并跳到对应页。找不到记录会提示核对，不会自动同步账户。

- 仓位使用 `/?tab=positions#venue=gate&positionId=…`。必须同时指定平台和原始仓位编号，平台可为 `gate`、`bitget`、`gate-cfd` 或 `exness`。
- 交割单使用 `/?tab=bitlang#tradeId=…`，传入快照中的交易 ID。
- 编号按字符串传递，用 `URLSearchParams` 编码。此类链接只包含定位信息，需要接收方本机存在对应数据。
