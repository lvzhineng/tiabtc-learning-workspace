# 本地 API 契约

本文件是 React 前端与 `study_server.py` 之间的接口约定，供改动接口或排查前后端字段漂移时对照。所有接口只监听 `127.0.0.1:8765`，是本地只读/复盘 API，不提供交易写接口。

## 通用约定

- 请求与响应均为 UTF-8 JSON；响应大于 1 KB 且客户端接受 gzip 时会压缩返回。
- 时间字段统一使用 Unix 毫秒；界面按 `Asia/Shanghai` 显示。
- 成功响应为 HTTP 200，创建类接口（如新建复盘、标签、会话）返回 201。
- 失败响应统一为 `{"error": "<可读中文说明>"}`：
  - 400：参数、格式或业务校验失败
  - 404：接口或复盘会话等资源不存在
  - 501：服务器不支持该 HTTP 方法
  - 409：仓位同步正在进行中（`SyncInProgressError`）
  - 502：交易所/行情上游不可用
- GET 接口永远不会返回明文 API Key、Secret、Passphrase；仓位复盘状态只返回 `configured` / `venues` 布尔值与同步元数据。`/api/position-review` 的响应中不得出现 `apiKey`、`secret`、`passphrase` 或 `*_enc` 字段。
- 行情接口的响应通常包含 `candles`、`source`、`warning`，按场景附带 `candleVenue`、`truncated`、`volumeAvailable`、`entry`、`exit` 等字段；单次响应最多约 3000 根 K 线。
- 各入口的缓存与画图作用域互相隔离：永续/CFD/仓位/Bit浪浪画图分别写入不同表，前端封装也必须走对应模块。

## 健康检查与诊断

| 方法 | 路径 | 响应要点 |
| --- | --- | --- |
| GET | `/api/health` | `service`、`version`、`capabilities[]` |
| GET | `/api/performance` | `capacity`（200）、`samples[]`；每条含 `operation`、`durationMs`，慢请求附带 `status`，不含请求载荷 |
| GET | `/api/chart/config` | `offlineMode: boolean` |
| PUT | `/api/chart/config` | 请求体 `{offlineMode: boolean}`，返回 `{offlineMode}` |
| GET | `/api/settings` | 邀请链接等设置（不含密钥） |
| POST | `/api/settings/invites` | 保存邀请链接 |

### 可观测性

普通访问日志记录时间、客户端地址、方法、路径和状态码。耗时达到 `SLOW_REQUEST_LOG_MS`（默认 500ms）的 JSON 请求还会写入 `/api/performance` 并打印一行 `[http] slow METHOD /path status=... ...ms`。两种日志及性能样本均省略查询参数与请求体。

## 学习状态与视频目录

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | `{"records": {videoId: {status, note, updatedAt, bookmarked}}}` |
| PUT | `/api/state/{videoId}` | 更新/删除单条学习记录；`updatedAt` 必须带时区 |
| GET | `/api/videos/source` | 学习清单来源信息 |
| POST | `/api/videos/refresh` | 从 YouTube 频道/播放列表增量刷新清单 |
| GET | `/api/symbols` | `{"symbols": [{symbol, name, custom}]}` |
| POST | `/api/symbols` | 新增自定义永续合约 |
| GET | `/api/symbols/search?q=&limit=` | 永续目录搜索，含 `offlineMode` 与可选 `warning` |

## 行情复盘（Bybit 永续）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/chart/candles` | 按 `anchor` / `before` / `after` / `replayCursor` / `cutoff` / `limit` 读取 K 线，返回 Bybit 永续行情 |
| GET | `/api/chart/drawings` | `{"drawings": [...]}`，按 symbol 返回，不按周期过滤 |
| POST | `/api/chart/drawings` | 保存单条画图 |
| PUT | `/api/chart/drawings` | 按 symbol 批量替换画图 |
| DELETE | `/api/chart/drawings` | 传 `videoId`、`symbol`、`interval`，传 `id` 删除单条，省略或留空将清空该品种所有周期的公共画图 |

## 全球市场（Gate CFD）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/cfd/symbols` | 动态品种目录，支持 `refresh=1`；失败时回退历史已知品种 |
| GET | `/api/cfd/candles` | 支持 `anchor` / `before` / `after` / `replayCursor` / `cutoff` / `limit`；`volumeAvailable: false` |
| GET | `/api/cfd/verify-gap` | `symbol`、`interval`、`left`、`right`；返回 `{"candles": [...], "confirmedBreak": boolean}` |
| GET | `/api/cfd/drawings` | `{"drawings": [...]}`，按品种隔离 |
| POST/PUT/DELETE | `/api/cfd/drawings` | 保存 / 批量替换 / 删除 CFD 画图。删除传 `symbol`、`interval`，缺少非空 `id` 将清空该品种所有周期的画图 |

## Bit浪浪交割单

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/bitlang-review` | `{"notes": {}, "tags": [], "tagMap": {}}`，同一只读快照组装 |
| GET | `/api/bitlang/candles?symbol=&interval=&entry=&exit=` | 交割单 K 线窗口 |
| GET | `/api/bitlang-review/drawings` | `{"drawings": [...]}`，按 `tradeId` 隔离、不按周期过滤 |
| POST/PUT/DELETE | `/api/bitlang-review/drawings` | 保存 / 批量替换 / 删除。删除传 `tradeId`、`symbol`、`interval`，缺少非空 `id` 将清空该笔交易的画图 |
| POST | `/api/bitlang-review/notes` | 保存本机笔记，不覆盖交割单原始备注 |
| POST/DELETE | `/api/bitlang-review/tags` | 新建 / 删除标签 |
| POST | `/api/bitlang-review/trade-tags` | 保存交易-标签映射 |

## 仓位复盘

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/position-review` | 同一只读事务返回 `configured`、`venues`、`syncedAt`、`balance`、`balances`、`positions`、`tags`、`exnessImport`、`exnessMarket` |
| GET | `/api/position-review/candles` | 支持仓位窗口与 `before`/`after` 延展；按仓位所属交易所选择行情源，响应带 `candleVenue` / `warning` |
| GET | `/api/position-review/cache-audit` | 只读缓存审计，不改写缓存范围 |
| GET | `/api/position-review/exness-import` | 本机 Exness CSV 检查结果 |
| GET | `/api/position-review/exness-connection` | Exness 连接状态，不含密钥 |
| POST | `/api/position-review/credentials` | 保存 Bitget / Gate / Gate CFD 只读密钥 |
| POST | `/api/position-review/exness-connection` | 验证并保存 Exness 连接 |
| POST | `/api/position-review/sync` | 手动同步；并发时返回 409 |
| GET | `/api/position-review/drawings` | `{"drawings": [...]}`，按 `(venue, positionId)` 隔离 |
| POST/PUT/DELETE | `/api/position-review/drawings` | 保存 / 批量替换 / 删除。删除传 `venue`、`positionId`、`symbol`、`interval`，缺少非空 `id` 将清空该平台该仓位的画图 |
| POST | `/api/position-review/notes` | 保存仓位备注 |
| POST/DELETE | `/api/position-review/tags` | 新建 / 删除标签 |
| POST | `/api/position-review/position-tags` | 保存仓位-标签映射 |

## 复盘会话

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/review-sessions?market=perpetual\|cfd` | 会话列表（摘要，不含完整 state） |
| POST | `/api/review-sessions` | 新建会话，201 |
| GET | `/api/review-sessions/{id}` | 会话详情 |
| PUT | `/api/review-sessions/{id}` | 更新标题/状态等 |
| GET | `/api/review-sessions/{id}/drawings` | 会话画图 |
| POST | `/api/review-sessions/{id}/drawings` | 保存单条会话画图 |
| PUT | `/api/review-sessions/{id}/drawings` | 批量替换会话画图 |
| DELETE | `/api/review-sessions/{id}/drawings?id=` | 删除会话画图 |

## 模拟交易（历史兼容）

模拟交易入口已下线，接口仅保留历史记录读取/兼容：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/paper-trades` | 返回 `{"trades": [...]}` |
| POST | `/api/paper-trades` | 保存历史模拟订单 |
| DELETE | `/api/paper-trades?id=` | 删除历史模拟订单 |

## 测试保障

- `test_api_contract.py` 校验健康检查、核心 JSON 结构、错误响应 `{"error": ...}` 以及仓位复盘响应不得泄露密钥字段。
- `test_market_cache_core.py` 覆盖范围合并、缺口检测、交易窗口截断和数据库结构版本迁移。
- 其余行为回归见 `test_study_server.py` 与 `test_review_sessions.py`。
