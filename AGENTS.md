# TiaBTC Workspace Agent Guide

本文件是后续 AI 与开发者修改本项目时的首要工程说明。开始工作前，应先阅读本文件以及与任务直接相关的代码；不要依据历史迁移文档推断当前架构。

## 1. 项目目标

本项目是一个本地运行的交易学习与复盘工作台，包含五个入口：

1. **顺序学习**：导入任意 YouTube 频道或播放列表，管理学习状态，并从视频发布时间进入行情复盘。TiaBTC 频道是示例模板，不是唯一目录。
2. **行情复盘**：查看 Bybit 永续合约历史 K 线、成交量、自由回放、持久化画图与 10,000 U 模拟交易（含逐仓市价/限价、以损定仓、止盈止损、强平、资金曲线与归档保存记录；交易计划深链激活时停用；旧 `paper_trades` 历史记录只读保留）。
3. **bit浪浪实盘分析**：读取导入的历史交割单，左侧选择交易，右侧显示对应 K 线、成交量和开平仓标记。
4. **仓位复盘**：读取本机保存的 Bitget UTA / Gate 永续 / Gate CFD 只读密钥，手动同步历史仓位与当前持仓，所有交易所仓位汇聚在同一列表，右侧显示对应 K 线、开平仓标记，并支持备注与标签。
5. **全球市场**：独立读取 Gate 公共 TradFi 行情，动态读取品种/分类目录，提供分类、跨分类搜索与本机自选收藏；默认隐藏杠杆档位变体。原有黄金 XAUUSD、白银 XAGUSD、纳斯达克100 NAS100、标普500 US500、日经225 JPN225 作为无目录时的回退。支持自由回放、持久化画图以及与永续复盘共用的 10,000 U 模拟交易与保存记录（交易计划深链激活时停用）；不显示成交量。数据来源标注「Gate CFD」，内部 tab / API / 缓存键仍使用 `cfd`。

默认入口是顺序学习。项目只保留 React/Vite 前端入口，不要重新引入旧版独立 HTML 页面。不要把仓位复盘与 bit浪浪交割单、模拟交易混为一类。

## 2. 当前架构

```text
start-workspace.cmd (Windows) / start-workspace.command (macOS)
    └─ start-workspace.ps1 / start-workspace.sh
       ├─ React 18 + Vite + TypeScript     http://127.0.0.1:3000
       └─ Python ThreadingHTTPServer API   http://127.0.0.1:8765
          ├─ CCXT / Bybit USDT Perpetual   （K 线主源）
          ├─ Gate 公共 CFD / TradFi        （独立行情缓存，无需密钥）
          ├─ CCXT / Bitget UTA             （仓位复盘私有账户 + 非 BTC/ETH K 线）
          ├─ CCXT / Gate USDT Perpetual    （仓位复盘私有账户 + 非 BTC/ETH K 线）
          └─ tiabtc-review.sqlite
```

- 前端目录：`web/`
- 前端入口：`web/src/app/AppShell.tsx`
- 后端入口：`study_server.py`
- Bybit 行情提供器：`market_data_provider.py`
- Bitget 仓位/回退行情提供器：`bitget_position_provider.py`
- Gate 仓位/回退行情提供器：`gate_position_provider.py`
- Gate CFD 公共行情提供器：`gate_cfd_provider.py`；独立缓存与画图：`cfd_replay_data.py`
- SQLite 数据库：`tiabtc-review.sqlite`
- 视频快照：`web/public/videos.json`
- 学习清单工作副本：`video-catalog.csv`（gitignore；未导入时回退 Tia 示例 CSV）
- 邀请链接：`config.defaults.json` / `config.local.json` / 环境变量 / 设置页（`app_settings`）（由根目录 CSV 生成；可一键从 YouTube 频道增量刷新）
- Bit浪浪交割单快照：`web/public/bitlang-trades.json`
- 一键启动：`start-workspace.cmd`（Windows）/ `start-workspace.command`（macOS，内部调用 `start-workspace.sh`）
- 运行日志与本地密钥材料：`.run/`（已 gitignore；含 `credential-key`）

Python 后端是纯 API 服务。禁止恢复项目目录静态文件服务；数据库、源代码和配置文件不能通过 8765 端口访问。

依赖约束：`ccxt>=4.5.56,<5`（Bitget UTA 需要 `params.uta=True`，旧版会忽略）、`cryptography`（本地加密 API 密钥），以及 `tzdata`（Windows 下 zoneinfo 时区数据库支持）。

## 3. 不可破坏的业务约束

### 3.1 行情数据

- **加密货币行情复盘 / bit浪浪 / 顺序学习进复盘** 的 K 线唯一在线来源仍是 **CCXT 封装的 Bybit USDT 永续合约**。这些 K 线不得改走非 CCXT 源。
- **GC 黄金期货已退役**：不恢复入口、样本自动下载或运行时 GC 分支；旧 `gc_candles` 与 GC 画线保留，不迁移成 CFD。
- **全球市场（CFD）** 独立顶部入口读取 Gate 公共 `/tradfi/symbols/{symbol}/klines`，不走 Gate 永续或私有账户接口；只写 `cfd_candles` / `cfd_cache_ranges`，休市空区间记为已查询范围，不作为加密连续行情缺口修复。每页最多500根，单次响应最多3000根；5m 优先原生，只有明确不支持时才由1m聚合。品种目录走公共 `/tradfi/symbols` 与 `/tradfi/symbols/categories`，共用行情请求锁/限频，缓存一小时、手动刷新间隔至少60秒；`.run/cfd-symbols.json` 保存最近目录及历史已知品种，不引入数据库迁移。不得按休市状态删除品种，不推断或截断杠杆后缀；单字母股票代码有效。目录扩展必须同步兼容画线、书签、偏好及复盘档案校验。
- **OI/CVD 已退役**：不要恢复行情复盘 OI/CVD 开关、副图、`GET /api/chart/flow` 或启动预热。旧 `market_oi_*` / `market_cvd_*` 表若已存在则保留历史数据；新库不再创建，也不再自动更新。
- CFD 缓存范围带 `cache_version`：旧范围默认为0，版本1可能漏掉结束秒的 K 线。保留原始行情，按请求窗口重新核验后才记为2。Gate 的 end_time 是不含结束秒的上界，传入工作台闭区间结束毫秒整除1000后加1，不全库重下。未收盘及收盘缓冲区仅内存复用30秒，不记为永久范围，收盘后重读；日/周缓存额外容纳夏令时的一小时时长差异，不平移时间戳。前端 Gate CFD 仓位（含 Exness 指数参考）分片同样30秒过期。回退到旧版代码前须停止后端、备份范围元数据并移除新增 `cache_version` 列（旧代码按5列插入）；K线、画线和仓位无需删除。
- 上述三个入口的 K 线共用 `market_candles` 和 `market_cache_ranges`。
- **仓位复盘** K 线规则：
  - Exness 文件导入仓位优先走独立 Exness 原生行情，见下文；BTCUSD 不走 Bybit；
  - `BTCUSDT` / `ETHUSDT` 走 Bybit（现有 `market_candles` / `market_cache_ranges`）；
  - 其余合约走该仓位所属交易所（Bitget 或 Gate），写入独立表 `venue_market_candles` / `venue_market_cache_ranges`，禁止与 Bybit 缓存混写；
  - 本所拉取失败且 Bybit 目录确认有该合约时，再回退 Bybit 并在响应 `warning` 中说明；前端窗口缓存 key 必须带 candle venue，避免 Bitget/Gate 同名合约混写。
- 单次 K 线响应上限约 **3000** 根（`MAX_CANDLES_PER_RESPONSE`）。过长仓位/交易窗口截在开仓附近，响应带 `truncated`；前端窗口缓存走 `web/src/api/candle-window-cache.ts` 分片 LRU。不要为了「一次看完全程」去掉该上限。
- 活动图表最多保留 **12000** 根，统一通过 `web/src/chart/candle-retention.ts` 合并和裁切；延展后按时间恢复视口，未来预取保留回放游标，回退到淘汰边界先补历史。不要恢复无限累加数组。
- SQLite 是本地行情缓存，不是独立行情源。
- 请求时应优先读取 SQLite，只下载缺失区间，并合并相邻缓存范围。
- 支持周期：`1`、`5`、`15`、`60`、`240`、`D`、`W`。
- 加密货币 K 线必须包含 `volume`，成交量使用独立副图展示。CFD 是明确例外：API 返回 OHLC 与 `volumeAvailable: false`，不伪造成交量；共享图表适配的数值占位不得展示，CFD 不显示成交量副图或读数。
- CCXT 请求需要遵守限频；不要移除现有锁、请求去重和缺口缓存机制。
- 向左/向右延展时若缓存有缺口，可能先返回局部数据并后台补齐，图表会出现时间轴空白（断层）；修改加载策略时不要破坏现有缓存合并语义。

### 3.2 时间

- API、领域对象和图表内部时间统一使用 **Unix 毫秒**。
- TradeCanvas 的 `Chart`、指标、画线和系统标记均使用 Unix 毫秒。回放游标由工作台管理，传给引擎的行情只含已揭示部分。
- 交易数据中的 `entryTime`、`exitTime` 必须带明确时区。
- 用户界面统一按 `Asia/Shanghai` 显示。
- 十字线完整时间格式为：`YYYY-MM-DD HH:mm 周X`。
- 不要通过固定加减 8 小时修正显示，应使用显式时区转换。
- 「交易时段」使用东京/伦敦/纽约现货常规时段作为亚盘/欧盘/美盘参考，可多选；计算使用 Asia/Tokyo、Europe/London、America/New_York 并适配夏令时。亚盘保留午休，日线/周线不画条带，节假日不做交易日历修正。偏好保存 `sessionBands`，兼容旧 `showUsSessionBands`；各工作台分别记忆。

### 3.3 图表视口

- 点击 Bit浪浪或仓位复盘中的任意交易/仓位后，该笔的开平仓区间必须位于图表中央。
- 切换周期后仍必须重新定位所选交易/仓位，不能停留在旧周期视口。
- 向左或向右接近边界时可以自动延展 K 线。
- 延展和缩放不能把视口强制跳到最右端。
- 追加新 K 线时必须保持用户当前可视范围。
- 双击 K 线用于定位对应时间，不要覆盖该交互。
- 进入行情复盘页面并完成首屏 K 线加载后，键盘 `ArrowRight` 必须可以直接开始或推进自由回放，不要求先点击图表、工具栏或回放按钮获取焦点。
- 尚未进入回放时，首次按 `ArrowRight` 应以图表当前定位时间为起点进入自由回放；已有回放上下文时，每次按键推进下一根 K 线。焦点位于输入框、文本域或下拉框时不得触发该快捷键。
- 共享图表使用 TradeCanvas 的 ChartWidget、原生指标选择器、图例、画图栏和对象树。默认使用 TradeCanvas defineIndicator 和 ta.ema 的 EMA 20 / 60 / 120 均线组，整组显隐。使用 getIndicatorSetup 和 applyIndicatorSetup 按 perpetual/cfd/position/bitlang 分别记忆指标，兼容旧 EMA 配置。不要将图表全量布局跨品种恢复。
- CFD 回放跨缺口时通过 `/api/cfd/verify-gap` 按两端开盘时间核验。仅当 Gate 返回两端且中间无报价时放行，空响应、缺少端点或请求失败均不能判定为休市。缓存中的已查询范围不等于已确认休市。
- 指标只使用已揭示 K 线，美股单日可包含图上前一交易日的常规时段，不含当日未来、盘前或盘后。12000 根活动图表上限继续生效。

### 3.4 画图

- 画完一个图形后，工具必须自动回到选择指针。
- **行情复盘**画图通过 `/api/chart/drawings` 持久化，写入 `chart_drawings`。
- **仓位复盘**画图通过 `/api/position-review/drawings` 按 `(venue, position_id)` 持久化，写入 `position_drawings`；list **不按周期过滤**，切换 15m/1h 仍加载该仓位全部画线。
- **Bit浪浪实盘分析**画图通过 `/api/bitlang-review/drawings` 按交割单 `trade_id` 持久化，写入 `bitlang_trade_drawings`；list **不按周期过滤**，切换周期仍加载该笔全部画线；切换交易后加载对应交易的画线。后端不要求交割单行存在于 SQLite。
- 三套画图表禁止混写。前端封装分别走 `drawing-api.ts` / `position-review-api.ts` / `bitlang-review-api.ts`。
- CFD 画图独立走 `/api/cfd/drawings` 与 `cfd-drawing-api.ts`，写入 `cfd_drawings`；按品种隔离，list 不按周期过滤，支持撤销/重做；禁止写入前三套表。
- 交易计划深链使用 `?tab=cfd&symbol=…&t=…` 进入全球市场，或用 `tab=review` 进入 Bybit USDT 永续行情复盘。Bybit 行情复盘、公共画线及档案接受目录内或已有缓存的有效合约，打开深链无需写入 `custom_symbols`。链接打开自由复盘，入场点与价位临时展示，价位线仅在手动「保存本次复盘」时随独立档案保存。展示计划时停用模拟交易。
- 视频发布时间标记、交易/仓位开平仓标记以及模拟交易的开平仓/止盈止损/强平/挂单覆盖线均属于只读画布标注（System Marker / TradePricePrimitive），禁止写入任何 drawings 表（`chart_drawings` / `cfd_drawings` / `position_drawings` / `bitlang_trade_drawings`）。
- 不要把 Bit浪浪交割单、仓位复盘同步仓位与模拟交易混为一类。

### 3.5 Bit浪浪交割单

- 浏览器读取 `web/public/bitlang-trades.json`，运行时不直接读取 Excel。
- 原始工作簿只读；重新导入使用 `scripts/import_bitlang_trades.py`。
- `BTC-USDT-SWAP` 等交割单名称只在适配层转换为 Bybit Symbol，例如 `BTCUSDT`。
- 左侧筛选、排序和分页不能修改原始交易数组。
- 持仓时间筛选口径是：`holdingMinutes` **严格大于**用户输入的分钟数。
- 工作台内含 **K 线复盘**与**交割单看板**两个视图，不要为看板新增顶部入口。看板日记跳转到某笔交易时，应切回 K 线并定位该交易。
- 可编辑备注与标签走独立 SQLite 表与 `/api/bitlang-review`，按交割单 `id`（导入时 sha256）持久化；**不得覆盖** JSON 里的 `sourceNote`，也不得写入 `position_notes` / `position_tags` / `position_tag_map`。
- `GET /api/bitlang-review` 须在同一只读事务中组装 notes / tags / tagMap；后端不读取交割单 JSON。
- 前端封装在 `web/src/api/bitlang-review-api.ts`，不要在组件内直接拼请求。
- 画图按交割单 `id` 持久化到 `bitlang_trade_drawings`；刷新后仍在，切换周期保留，切换交易隔离。禁止写入 `chart_drawings` / `position_drawings`。
- 看板时间窗按快照最晚开仓时间裁切，不要用 `Date.now()`。

### 3.6 仓位复盘（Bitget UTA + Gate + Exness文件）

- **Exness 本机CSV（兼容入口）**：`exness_importer.py` 在未连接API时于启动时及每30秒检查项目相对目录 `data/exness/*.csv`，可手动「检查文件」；API连接后停止自动扫描。只读取单一账户的 Exness UTC 导出，交易记录导入本机。`venue=exness`，按 ticket 聚合仓位、按实际平仓明细保留分批平仓；文件哈希与明细签名去重，异常文件整笔事务回滚，原始文件只读且 gitignore。无成交ID时无法可靠识别历史明细的价格/时间更正，冲突需人工核对，不删除旧明细。
- Exness 新增 `exness_import_files` / `exness_trade_legs` 两张表；仓位、备注、标签、画线复用既有表并按 `(exness, position_id)` 隔离。停用导入代码即可回滚功能，保留导入数据；不影响其他来源。
- **Exness API 交易同步**：`exness_position_sync.py` 复用已保存连接和签名 GET 通道，读取 limits、成交历史与当前持仓快照；统一手动同步，沿用409锁，无后台私有账户轮询。按平台历史年龄/时间窗限制分页增量读取，成交ID去重，分批平仓按原生position_id归属。新增 `exness_api_deals` / `exness_api_positions` 辅助表，不删除旧仓位、备注、标签、画线或文件；旧CSV仅严格核对ID、品种、方向、开仓时间/价格/手数后关联。连接后停用自动文件扫描，已API关联的仓位不得被CSV覆盖。回滚停用同步代码，保留两表和已同步数据。
- **Exness 原生行情**：`exness_market_provider.py` 仅签名 GET，不含交易写接口。按实际品种请求原生 Bid K线，不硬编码仅支持BTC/黄金。官方暂不支持的指数通过明确映射（USTEC→NAS100、US500→US500、JP225→JPN225）使用 Gate CFD 参考行情，缓存只写CFD表，响应与界面持续说明报价差异；成交价和盈亏仍属Exness。其它品种不猜测映射、不回退Bybit。`BTCUSDT` / `NAS100` 仅作为已有仓位/画线的内部别名保留，不更写历史行；界面显示原始 Exness 品种。
- Exness 连接走 `/api/position-review/exness-connection`，验证成功后沿用 Fernet 将密钥写入 `app_settings`；GET 仅返回 configured/currency/marketKey。Gateway 仅接受官方 API 管理页主/替代域名，发现后只允许 HTTPS Exness 接入点，不转发鉴权重定向。全局请求串行限频，429不自动循环重试；前端独立连接面板，连接后加入统一手动同步。
- Exness 余额快照通过 `app_settings.exness_balance_scope` 标注账户来源，状态只展示当前连接匹配的权益；旧快照在首次保存连接前补记原账户范围，兼容已有数据，也防止旧账户延迟同步串入新账户。不新增表、不改历史仓位；回滚可停用范围判断并保留该设置键。
- `exness_replay_data.py` 只增量写 `exness_market_candles` / `exness_market_cache_ranges`，按账户网关派生scope、原始品种、周期隔离；前端缓存使用响应的 `exness:` scope，禁止与其它平台混写。最多1000根分页、单次3000根、图表12000根；只取交易附近和指标预热窗口，休市空段不补造。未收盘原生K线可显示、30秒复用，但不记为永久覆盖范围；过滤上游多返的结束边界K线。停用接入代码即可回滚功能，已有行情与画线保留。
- Exness 图表隐藏成交量，成交时间/价格沿用真实成交，Bid图与Ask成交可有点差。API记录携带账户币种，未关联CSV显示文件原值/未标注币种；不推算净盈亏、杠杆、保证金或ROI，连接账户币种不擅自视为所有CSV的币种。CSV或API只有部分平仓时不将仓位标成已完全平仓。
- **Exness USD 统计特例**：按用户约定，明确标注为 USD 的 Exness 交易及账户权益按 1 USD = 1 USDT 并入 USDT 汇总。仅统计分组使用 `positionStatisticsCurrency`，原币种显示继续使用 `positionCurrency` / `positionCurrencyLabel`；禁止回写原始币种、盈亏、费用或数据库。侧栏总计、看板金额及曲线、周期对比、日历、标签、品种榜与权益采用一致口径，并提供说明。Gate CFD 的 USD、Exness 其它币种及币种未知的 CSV 继续单列，不擅自推算未知数据。无需迁移；回滚前端代码即可恢复原币种分组。
- 仓位复盘连接配置统一放在「账户管理」抽屉，平台配置、本机文件检查和缓存审计按需展开；Exness 已配置状态和笔数不常驻侧栏。抽屉打开时背景 inert、焦点限制在抽屉内，关闭后恢复焦点并清空未保存凭据；不记忆弹窗或密钥草稿。同步时间放按钮提示，异常保留简短入口查看详情。

- **Gate CFD / TradFi** 为独立仓位来源 `venue=gate-cfd`，复用仓位复盘入口与既有仓位表，不新增顶部入口。私有账户适配在 `gate_cfd_position_provider.py`，仅调用签名 GET `/tradfi/positions`、`/tradfi/positions/history`、`/tradfi/users/assets`；当前 CCXT 不支持 TradFi，使用 Gate APIv4 HMAC-SHA512 鉴权，无账户写接口。
- CFD 密钥单独 Fernet 加密保存为 `gate-cfd_api_key_enc` / `gate-cfd_api_secret_enc`，不隐式启用已配置的 Gate 永续密钥；GET 只返回 `venues['gate-cfd']`。历史查询最多一个月，已同步记录持续保留；手动同步与现有 409 锁共用。
- CFD 仓位 K 线只走 Gate 公共 TradFi，复用 `cfd_candles` / `cfd_cache_ranges`，允许已同步仓位的其它 CFD 品种；全球市场使用公共动态品种目录并保留历史已知品种。休市不补造 K 线、不修复连续缺口、无成交量、不回退 Bybit；3000 根响应与 12000 根图表上限继续生效。
- CFD 数量为手，盈亏及账户权益为 USD；列表与看板不得与 USDT 汇总相加。仓位列表和账户看板默认近 7 天，看板默认全部平台，交易统一展示，金额按实际币种统计，金额图表可选币种，不能按平台默认隐藏交易。未知历史杠杆 / 保证金不推算，CFD 不套用永续 ROI 公式。不从开平仓摘要合成分批成交。
- CFD 仓位沿用稳定 MT5 `position_id`，禁止按近似开仓时间迁移其他 CFD 仓位的备注。备注 / 标签 / 画图均按 `(gate-cfd, position_id)` 保存；画图写 `position_drawings`，禁止写全球市场 `cfd_drawings`。无需建表或迁移历史数据；回滚停用代码即可，新记录保留。

- 仓位复盘顶部入口由 `AppShell.tsx` 的 `positions` tab 管理；默认入口仍是顺序学习。
- 仓位复盘内含 **K 线复盘**与**账户看板**两个视图，不要为看板新增顶部入口。看板日记跳转到某笔仓位时，应切回 K 线并定位该仓位。
- 支持 **Bitget UTA** 与 **Gate USDT 永续** 只读同步；Bitget CCXT 调用必须带 `uta=True`。Gate 鉴权只需 API Key + Secret（无 Passphrase）。不要实现下单、改单、撤单或任何交易写接口。
- 两所密钥分别 Fernet 加密后写入 `app_settings`；对称密钥文件为 `.run/credential-key`。GET 接口只返回 `configured` 与 `venues.bitget/gate` 布尔值，**永不回传明文密钥**。
- 同步为手动触发（`POST /api/position-review/sync`），对已配置的交易所各拉取约 90 天已平仓 + 当前持仓，写入同一 `exchange_positions` 列表（按 `venue` 区分）；不要改成后台轮询或自动实盘跟单。
- 并发同步：已有同步进行中时再次 `POST /api/position-review/sync` 返回 **409**，前端提示稍后再试；不要改成排队自动重试或后台轮询。
- `GET /api/position-review` 须在同一只读事务中组装 positions / tags / fills / balance / `configured` / `venues`。
- `GET /api/position-review/cache-audit` 只读对照 `venue_market_cache_ranges` 与实际 K 线连续性；禁止自动改写缓存范围。
- 仓位按 `(venue, position_id)` upsert；备注与标签不因同步被覆盖。开仓合成 ID 在平仓后若能按 symbol/side/开仓时间匹配，应迁移备注/标签到交易所 `positionId`。
- 前端仓位复盘 API 封装在 `web/src/api/position-review-api.ts`，不要在组件内直接拼私有账户请求。
- 备注、标签、仓位-标签映射走 `/api/position-review/notes|tags|position-tags`；筛选与排序只作用于列表视图，不修改库内原始仓位行。
- 领域对象需带 `venue`；图表 symbol 使用紧凑 USDT 形式（如 `BTCUSDT`、`INTCUSDT`）。
- Gate 开仓杠杆优先读 `lever`，否则逐仓读 `leverage`、全仓读 `cross_leverage_limit`。已平仓历史接口不含杠杆时允许为空，并从匹配的开仓行继承。
- 仓位画图走 `/api/position-review/drawings`，写入 `position_drawings`；禁止写入 `chart_drawings` / `bitlang_trade_drawings`。
- 除上述 Exness 本机CSV外，不扩展其它文件导入或 AI 分析；再扩展其他交易所前必须单独评估 CCXT 能力与鉴权差异。

## 4. 数据安全

- 不删除或覆盖 `tiabtc-review.sqlite`。
- 不批量修改历史 K 线、画图、学习状态、模拟交易或已同步仓位复盘数据。
- 数据库变更必须先说明表结构、兼容方式、回滚方案和历史数据影响。
- 仓位复盘相关新表（仅增量，不改既有 Bybit 行情表语义）：
  - `exchange_positions`、`position_notes`、`position_tags`、`position_tag_map`、`position_fills`、`position_drawings`
  - `venue_market_candles`、`venue_market_cache_ranges`
- bit浪浪本机备注/标签/画图相关新表（仅增量，不改交割单 JSON 与仓位复盘表语义）：
  - `bitlang_trade_notes`、`bitlang_trade_tags`、`bitlang_trade_tag_map`、`bitlang_trade_drawings`
  - 回滚：`DROP` 这四张表即可；交割单快照与仓位数据不受影响
- 已退役的行情复盘 OI/CVD 历史表（只可能存在于旧库，不改既有 Bybit 行情表语义，不主动删除）：
  - `market_oi_15m`、`market_oi_15m_cache_ranges`
  - 旧表 `market_oi_1h`、`market_oi_1h_cache_ranges` 保留不删
- 不执行生产数据库写操作。
- 10,000 U 模拟交易相关新表（仅增量，不改旧 `paper_trades` 表或任何行情/画线表语义，并已纳入 `storage_admin.py` 备份与恢复）：
  - `sim_accounts`、`sim_positions`、`sim_orders`、`sim_equity_snapshots`、`sim_saved_records`
  - 回滚：停用 `/api/sim-trading/*` 路由与前端模拟交易面板即可，可按需单独 `DROP` 这五张表；旧 `paper_trades` 及所有复盘数据不受影响
- CFD 只增量新增 `cfd_candles`（symbol/interval/timestamp 主键、OHLC）、`cfd_cache_ranges`（symbol/interval/起止毫秒/刷新时间）、`cfd_drawings`（symbol/id 主键、原周期、JSON、创建/更新时间）。不修改旧表语义或历史数据；回滚停用入口/API后可单独移除这三张表。旧 `gc_candles` 不主动删除，新库不再创建。
- 不将账号、密码、Token、API Key、Secret、Passphrase、代理地址或连接串写入仓库、文档示例或提交信息。
- `.run/credential-key` 与加密后的交易所密钥只存本机；用户若在聊天中粘贴过密钥，应提醒其在交易所侧轮换。
- 不覆盖用户未确认的工作区改动，不执行 `git reset --hard` 或类似破坏性命令。
- 清理文件前先通过引用搜索确认其不属于当前运行链路。

## 5. 修改原则

- 保持最小变更，沿用现有目录、组件、API 封装和 CSS Token。
- 不创建新的独立入口；导航统一由 `AppShell.tsx` 管理。
- 公共 Bybit 行情请求走 `web/src/api/market-api.ts`；仓位复盘走 `web/src/api/position-review-api.ts`；bit浪浪备注/标签/画图走 `web/src/api/bitlang-review-api.ts`。不要在组件内散落新的行情或账户请求。
- CFD 公共行情走 `web/src/api/cfd-api.ts`，画图走 `web/src/api/cfd-drawing-api.ts`；页面复用 `ChartWorkspace` 的 cfd 模式，记忆键与永续隔离。永续与 CFD 共用 10,000 U 模拟交易账户（`/api/sim-trading/*`，封装在 `web/src/api/sim-trading-api.ts`），交易计划深链激活时停用。
- 不为一次修复引入大型框架或新的状态管理库。
- 用户提示走全局 toast / 确认框（`web/src/ui/feedback/`）；确认框打开时给 `.app-shell` 加 `inert`。不要回退到原生 `alert` / `confirm`。
- 筛选、排序、分页、周期、当前选中项和工作台内部视图等非敏感界面偏好，应通过 `web/src/ui/persistence/local-ui-state.ts` 做容错的本机记忆；顶部默认入口仍是顺序学习。禁止记忆 API 密钥、笔记草稿、弹窗、错误、加载态或其它短暂操作状态。
- 不批量格式化无关文件。
- 性能优化应优先考虑：
  - 避免重复网络请求和 JSON 解析；
  - 避免图表鼠标事件中的线性扫描；
  - 增量追加而不是全量重建；
  - 保持视口而不是自动 `fitContent`；
  - 大列表使用 memo、延迟筛选和分页。

## 6. 重要文件

| 文件 | 责任 |
| --- | --- |
| `start-workspace.ps1` / `start-workspace.sh` | Windows / macOS：检查依赖、启动前后端、打开指定工作台 |
| `study_server.py` | API、数据库初始化、行情缓存、画图、模拟交易与仓位复盘持久化 |
| `sim_trading_store.py` | 10,000 U 模拟交易（永续 + CFD）逐仓账户、挂单、持仓、结算、资金曲线与归档记录存储 |
| `workspace_schema.py` | 当前功能所需的 SQLite 建表定义；不新建退役 OI/CVD 表 |
| `position_fill_assignment.py` | 跨交易所仓位成交归属与聚合 |
| `position_review_reader.py` | 同一只读快照中的仓位摘要与按交易所 / 合约 / 时间范围读取成交 |
| `performance_metrics.py` | 后端最多 200 条的内存性能记录，不保存载荷或密钥 |
| `market_data_provider.py` | CCXT Bybit 行情适配、代理、限频与永续目录 |
| `gate_cfd_provider.py` | Gate 公共 CFD 行情适配、限频与原生周期/5m备用聚合 |
| `exness_market_provider.py` | Exness只读Ed25519签名、账户接入点发现和原生Bid K线 |
| `exness_replay_data.py` | Exness按账户/品种/周期隔离的窗口缓存、分页与左右延展 |
| `cfd_replay_data.py` | CFD 独立行情范围缓存、历史分页与按品种持久化画图 |
| `bitget_position_provider.py` | CCXT Bitget UTA 只读仓位/余额与仓位复盘 K 线 |
| `gate_position_provider.py` | CCXT Gate USDT 永续只读仓位/余额、杠杆与仓位复盘 K 线 |
| `video_catalog.py` | 通用 YouTube 频道/播放列表导入、增量合并与 `videos.json` 重建；Tia 为示例模板 |
| `scripts/refresh_videos.py` | 命令行入口：`--url` / `--template tia` 刷新学习清单 |
| `workspace_config.py` | Gate/Bitget 邀请链接：defaults、local、env、设置页覆盖 |
| `web/src/app/AppShell.tsx` | 五个工作台导航、主题和连接状态 |
| `web/src/chart/ChartCanvas.tsx` | K 线、成交量、视口、十字线和边界加载 |
| `web/src/chart/chart-view.ts` | TradeCanvas ChartWidget、坐标、视口与只读标记 |
| `web/src/chart/review-indicators.ts` | 原生指标模板恢复、分工作台偏好和复盘价格范围 |
| `web/src/chart/native-drawings.ts` | 旧画线读取、原生画线事件与存储 ID 映射，原生参数保存在 options.tradeCanvas |
| `web/src/chart/chart-time.ts` | 毫秒/秒边界转换和北京时间格式化 |
| `web/src/features/review-workspace/ChartWorkspace.tsx` | 行情与视频复盘组合（含模拟交易侧栏、底部抽屉与只读图上覆盖） |
| `web/src/features/sim-trading/` | 10,000 U 模拟交易引擎（`sim-math.ts` / `sim-matcher.ts` / `useSimTrading.ts`）与 UI（`SimTradingPanel.tsx` / `SimTradingDrawer.tsx` / `SimSaveRecordModal.tsx`） |
| `web/src/api/sim-trading-api.ts` | 模拟交易后端 API 封装 |
| `web/src/features/review-workspace/useDrawingWorkspace.ts` | server/memory/position/bitlang/cfd/session 画线持久化和写入队列 |
| `web/src/features/bitlang/BitlangTradeWorkspace.tsx` | 交割单列表、筛选、K 线/看板切换和按交易持久化画图 |
| `web/src/features/bitlang/BitlangTradeChart.tsx` | 交割单图表、复制图表、按交易持久化画图 |
| `web/src/features/bitlang/BitlangTradePanel.tsx` | 复盘详情：概览、原始备注、本机笔记与标签 |
| `web/src/features/bitlang/BitlangDashboardWorkspace.tsx` | 交割单看板；日记跳转须切回 K 线并定位交易 |
| `web/src/features/position-review/PositionReviewWorkspace.tsx` | 仓位复盘编排：同步、筛选、K 线/看板切换 |
| `web/src/features/position-review/PositionReviewChart.tsx` | 仓位图表、按仓位持久化画图、来源与截断提示 |
| `web/src/features/position-review/PositionReviewPanel.tsx` | 密钥、筛选、列表、备注标签 |
| `web/src/features/position-dashboard/PositionDashboardWorkspace.tsx` | 账户看板；日记跳转须切回 K 线并定位仓位 |
| `web/src/api/market-api.ts` | 公共 Bybit 行情请求 |
| `web/src/api/position-review-api.ts` | 仓位复盘 API 封装 |
| `web/src/api/bitlang-review-api.ts` | bit浪浪本机备注/标签/画图 API 封装 |
| `web/src/api/candle-window-cache.ts` | 窗口 K 线分片 LRU |
| `web/src/chart/candle-retention.ts` | 活动图表 K 线数量边界与裁切后的视口时间映射 |
| `web/src/chart/useChartExport.ts` | 两套交易图表的复制与离线复盘卡片导出 |
| `web/src/features/review-workspace/review-ui-state.ts` | 行情 / CFD 工作台的偏好和回放坐标校验 |
| `web/tests/` / `scripts/benchmark_review.py` | 前端夹具回归与不访问生产库的合成性能基准 |
| `web/src/ui/persistence/local-ui-state.ts` | 非敏感界面偏好的 localStorage 容错读写与类型校验 |
| `web/src/ui/feedback/GlobalConfirmDialog.tsx` | 全局确认框 |
| `web/src/features/learning/LearningWorkspace.tsx` | 视频列表、通用 YouTube 导入、Tia 示例模板和学习状态 |
| `web/src/api/video-api.ts` | 学习清单刷新 / 来源 |
| `web/src/api/workspace-settings-api.ts` | 邀请链接与工作台设置 |
| `web/src/app/SettingsModal.tsx` | 设置：Gate / Bitget 邀请链接 |

## 7. 工作流程

1. 阅读本文件及相关代码。
2. 使用 `rg` 确认入口、调用链和引用关系。
3. 检查 `git status`，区分用户已有改动和本次改动。
4. 说明问题原因和修改边界。
5. 使用 `apply_patch` 做最小修改。
6. 先做语法和静态检查，再按任务风险进行人工回归。
7. 输出改动文件、核心逻辑、风险点和人工回归建议。

未经用户明确允许：

- 不新增测试类或大批测试文件；
- 不执行编译、打包或部署；
- 不启动长期驻留的新服务；
- 不提交、推送或重置 Git；
- 不删除未确认文件。

允许进行与改动直接相关的只读检查、语法解析、`git diff --check` 和已有本地页面的功能验证。

## 8. 人工回归基线

涉及图表或行情时至少检查：

1. 五个顶部入口均可进入，默认打开顺序学习；全球市场与行情复盘分别进入。
2. 亮色/暗色主题可切换。
3. `1m/5m/15m/1h/4h/1d/1w` 能切换。
4. K 线与成交量副图同时显示。
5. 缩放、拖动和左右延展不跳动。
6. 十字线时间为北京时间完整格式。
7. Bit浪浪点击交易后开平仓区间居中。
8. Bit浪浪画图可保存；刷新后仍在；切周期仍在；切交易后加载该笔画图。
9. 行情复盘持久化画图仍可正常读取和保存。
10. 仓位复盘：保存 Bitget 或 Gate 只读密钥后可同步列表；两所仓位汇聚在同一列表；点击仓位后开平仓区间居中；切换周期后重新定位。
11. 仓位复盘：备注与标签可保存；画图按仓位持久化，刷新后仍在，切周期仍在；BTC/ETH 的 K 线来源显示 Bybit，其它合约显示该仓位所属交易所；本所失败且 Bybit 有该合约时回退 Bybit。
12. GET `/api/position-review` 与相关接口响应中不得出现明文 API Key/Secret/Passphrase。
13. 控制台没有未处理异常，接口错误能显示可理解的信息。
14. 行情复盘不存在「OI / CVD」开关或副图；页面不请求 `/api/chart/flow`，服务启动时不进行 OI/CVD 预热。
15. 仓位复盘账户看板可进入；日记跳转切回 K 线并居中。
16. 过长 1m 仓位出现截断提示，不一次拉全历史。
17. 同步进行中再次同步显示冲突（409），页面不被打挂。
18. 账户管理内「审计回退缓存」只读、不改库。
19. 全局确认框打开时后台不可操作。
20. bit浪浪：点击交易后开平仓区间居中；复盘详情抽屉可开关；复制图表可用；画图按交易持久化，刷新后仍在。
21. bit浪浪：本机备注/标签可保存且不覆盖交割单原始备注；看板可进入；日记跳转切回 K 线并居中。
22. 列表翻页、筛选、排序、周期和内部视图在刷新/重启后恢复；失效的交易对、标签或越界页码安全回退，且本机存储中不出现密钥和编辑草稿。
23. 行情复盘双击切入自由复盘后，刷新仍保留回放起点、当前揭示时间和速度（自动播放按暂停恢复），未来 K 线继续隐藏；退出自由回放后刷新不得重新进入回放。
24. 顺序学习可粘贴非 Tia 频道/播放列表并导入为按发布时间排序的清单；Tia 是「示例模板 / Tia」一键填入，不是唯一入口。同一来源刷新增量合并，已有标题与发布时间不被覆盖。
25. 仓位复盘账户管理中，平台连接展开后显示邀请披露（不只写「支持作者」）；CTA 链接随设置 / `config.local.json` / 环境变量变化。未配置时说明如何填写。README 有 MIT 许可与支持作者说明。
26. 仓位列表极端 ROI（`|roi| ≥ 999%`）只改展示为 `>±999%`，不改盈亏数字。
27. CFD 动态目录各分类与七个周期可切换；下拉支持跨分类搜索、自选收藏与本机记忆，杠杆变体默认隐藏，单字母股票可收藏；目录离线/失败回退，历史品种仍可读；无成交量副图/读数；自由回放支持 10,000 U 模拟交易与保存记录（交易计划深链时停用）；休市不造 K 线，右方向键推进实际行情；画图刷新/跨周期保留、切品种隔离；CFD 记忆与永续隔离；GC 不再触发样本下载。
