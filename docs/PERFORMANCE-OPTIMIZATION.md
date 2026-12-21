# TraderTrain-Vela 性能优化实施记录

实施日期为 2026-12-18，基线为客户端 0.3.12 对应的提交 `ee41559`。所有测试使用本地行情或隔离的浏览器测试档案。

## 计划实施结果

| 阶段 | 实施内容 | 目标 | 实测结果 |
| --- | --- | --- | --- |
| P0 · K 线查询 | 按可披露区间二分定位，按需构造结果，复用查询接口 | 耗时下降 ≥70% | 1324.76 → 0.78 ms，下降 99.9% |
| P0 · PF 时区 | 每根分钟 K 线复用一次美东时间解析，按同一结果判断交易日及休市 | PF 时间路径耗时下降约 50% | 完整 PF 分钟推进下降 52.3% |
| P0 · 聚合 | 直接读取 int64 时间戳的两个字，按桶比较定点价格，仅输出时缩放 | 耗时下降 ≥20% | 105.47 → 40.51 ms，下降 61.6% |
| P1 · SMC / ICT | 摆动点只计算一次，结构扫描使用游标，杀区复用当前时间窗 | 耗时下降 ≥20% | 72.58 → 45.89 ms，下降 36.8% |
| P1 · PF 快照 | 直接计算日账本一致性目标，预提交模拟器省去无订阅者的 UI 快照 | 耗时下降 ≥20% | 355.65 → 133.50 ms，下降 62.5% |
| P1 · 多指标 | 原生指标直接读 Vela K 线，绘制型指标省去空结果数组，FLOW 依据数据版本及参数去重 | 降低重复计算及刷新 | 绘制型指标工作负载 108.46 → 45.82 ms，下降 57.8% |
| P2 · 图表交互 | Chrome 实测早期回放、视口移动、真实鼠标拖动与滚轮、周期切换 | 接近稳定 60 FPS | 视口测试和实际鼠标测试均约 60 FPS |
| P2 · 长期运行 | 年分片及其派生缓存统一 LRU 淘汰，镜像限制 40,000 根，释放指标订阅及定时器 | 缓存有界，重复操作内存稳定 | 年缓存最多 3 个，预热后重复切周期堆内存 67 / 66 / 66 MB |

微基准使用三个独立样本的中位数，涉及 2,404、8,000、20,000 根 NQ K 线、完整 ES 年分片、250 日 PF 账本以及 20,000 根 PF 分钟推进。兼容的全量指标结果数组路径耗时由 107.44 ms 降至 91.83 ms，下降 14.5%。原生绘制路径的收益更大。

## 浏览器实测

Chrome 隔离配置载入真实 ES 2007–2009 年行情，在 2007-06-15 的回放游标测试。多指标场景包含 SMC、ICT、FVG、HTF、三种 FLOW 绘制指标和 Pine EMA。视口移动与缩放每轮 72 帧。

| 指标 | 基线 | 优化后 |
| --- | ---: | ---: |
| 无额外指标视口帧率 | 59.19 FPS | 60.00 FPS |
| 多指标视口帧率 | 60.02 FPS | 60.00 FPS |
| 多指标帧间隔 P95 | 16.8 ms | 16.8 ms |
| 切换 5m | 214.2 ms | 178.0 ms |
| 切换 15m | 295.1 ms | 219.9 ms |
| 切换 1h | 199.9 ms | 174.4 ms |
| 切换 1d | 170.1 ms | 156.7 ms |
| 切回 1m | 149.8 ms | 156.3 ms |
| 连续推进 12 根 | 14.2 ms | 11.9 ms |
| 浏览器长任务最大耗时 | 98 ms | 68 ms |

优化后实际 CDP 鼠标拖动和滚轮测试采集 97 个动画帧，帧率 60 FPS，P95 16.8 ms，视口实际发生变化。初始载入堆内存约 31 MB，切换周期和预热指标后的堆内存约 68 MB，重复三个切换循环后稳定在 66 MB。该基准为本机隔离 Chrome 测试，最终用户机器的 FPS 仍取决于窗口大小、GPU、Pine 脚本及数据量。单次 1m 切回及首次定位耗时存在小幅波动。

## 正确性验证

- 以 2020 年 ES、NQ、GC 的原始年分片逐根对比优化前后的 1m 至 1d 输出，时间戳、OHLC、成交量完全一致。
- ES 2007、NQ 2012、GC 2020 的独立聚合审计通过，无重复、倒序时间戳或聚合差异。
- NQ 的 SMC / FLOW 计算结果及绘制载荷与基线对拍一致，原生 `time` 数据输入与业务 `timestamp` 数据输入结果一致。
- 原 Fast Anything 三组工作负载输出一致。图表返回 10,440 根查询结果，指标产生 4,864,640 个结果，交易工作负载完成 201 笔并通过 Journal 对账。
- Node 单元回归 250 项通过，覆盖游标封顶、形成中的高周期 K 线、PF 夏令时与日结、挂单及 SL/TP、账户恢复、年缓存淘汰等。
- Chrome 普通回放跨周期及缺口、PF 下单及恢复、区间过期、挑战结算、预提交再披露、GC 括号单与 Journal 对账通过。

回归时同步修正了仍使用 XAUUSD 的离线演练、依赖默认保护价的旧 PF 测试档案，以及安装程序残留的 0.3.7 版本字段。GC 演练的实际净盈亏和 Journal 复算均为 $95.40。

## 复测方法

在项目目录用 PowerShell 导出基线，基准过程不修改当前分支。

```powershell
New-Item -ItemType Directory -Force .cache/vela-baseline
git archive --format=tar --output=.cache/vela-baseline.tar ee41559 app package.json
tar -xf .cache/vela-baseline.tar -C .cache/vela-baseline
node --expose-gc tools/benchmark_performance.mjs .cache/vela-baseline
python tools/test_prop_firm_store_browser.py --performance --baseline-root .cache/vela-baseline
python tools/test_prop_firm_store_browser.py --performance
```

这两组基准依赖本地 `data/bin` 的 ES、NQ、GC 行情。浏览器基准使用临时 IndexedDB 和临时 Chrome 配置。

## 第二轮 P0 优化

本轮以 0.3.15 的提交 `80042e0` 为基线，处理高周期重复加载和原生普通指标整窗重算。

| 优化项目 | 基线 | 优化后 |
| --- | ---: | ---: |
| 早期日线冷加载 | 385.47 ms / 读取 20 个年分片 | 103.76 ms / 读取 5 个年分片 |
| 相同日线窗口重复加载 | 347.56 / 366.50 ms | 1.03 / 0.89 ms |
| 全 20 年日线重复加载 | 381.05 ms / 184.95 MiB | 0.27 ms / 0 MiB |
| 6 个原生指标，2,404 根尾根更新 P50 | 5.22 ms | 0.56 ms |
| 6 个原生指标，8,000 根尾根更新 P50 | 17.54 ms | 0.91 ms |
| 6 个原生指标，20,000 根尾根更新 P50 | 49.96 ms | 3.00 ms |
| 6 个原生指标，20,000 根尾根更新 P95 | 86.68 ms | 6.20 ms |

日线测试使用真实 ES 2007–2026 行情及文件读取替代 IndexedDB 存储接口。完整 20 年日线输出和相同可见窗口输出均通过 SHA-256 对拍。原始年分片与解码器保留三年 LRU，高周期聚合使用独立的 8 MiB 估算内存预算，其他聚合周期使用独立的 24 MiB 预算。高周期首载按视口大小调整回放跑道，耗尽时走原有回放续载逻辑。

普通原生指标使用共享 K 线快照和时间索引，尾根变化按实际指标规则更新结果，重用未发生变化的序列点。历史更正、回退、补充更早历史与参数变化会重新完整计算。压力测试使用真实 NQ 行情、6 个普通指标和 30 次尾根更新，验证优化前后全部序列点完全一致。指标时间测量包含宿主 JavaScript 计算及 Vela 输出构建。

隔离 Chrome 真实行情测试的拖动和滚轮达到约 60 FPS，重复切换周期后堆内存稳定在 58 MB。原生指标在实际图表中的回放推进和周期切换值对拍、PF 考试恢复及预提交回归通过。

基线目录可复用已有归档。以下命令复测本轮 P0。

```powershell
New-Item -ItemType Directory -Force .cache/p0-baseline-80042e0
git archive --format=tar --output=.cache/p0-baseline-80042e0.tar 80042e0 app package.json
tar -xf .cache/p0-baseline-80042e0.tar -C .cache/p0-baseline-80042e0
node --expose-gc tools/benchmark_p0.mjs .cache/p0-baseline-80042e0
python tools/test_prop_firm_store_browser.py --audit-period
python tools/test_prop_firm_store_browser.py --performance
```

高周期（4h/1d）首载深度按视口限制为至少 1500 根；继续左移/缩放超过该窗口时由 `_checkOlder` 以新锚点重载更早窗口并恢复视口，不会截断更早历史。

## 第二轮 P1 优化

沿用 `80042e0` 基线，处理 PF 考试长账本、撮合扫描与报告页阻塞问题。

| 优化项目 | 基线 | 优化后 |
| --- | ---: | ---: |
| PF 预提交，100 笔历史成交及完成挂单 | 1.12 ms/分钟 | 0.07 ms/分钟 |
| PF 预提交，1,000 笔历史成交及完成挂单 | 10.82 ms/分钟 | 0.09 ms/分钟 |
| PF 预提交，5,000 笔历史成交及完成挂单 | 52.82 ms/分钟 | 0.07 ms/分钟 |
| 撮合 20,000 根 NQ K 线，1,000 笔已完成挂单 | 170.98 ms | 1.32 ms |
| 撮合 20,000 根 NQ K 线，10,000 笔已完成挂单 | 1,745.49 ms | 1.01 ms |

PF JavaScript 基准使用相同的真实 NQ 分钟数据及构造账本，存储接口使用内存模拟。优化前后的完整账户状态逐字段对拍一致。Chrome 临时 IndexedDB 上，含 1,000 笔历史成交、1,000 笔完成挂单及 2 笔活动挂单的平静行情，实际 20 次预提交平均约 0.89 ms/分钟（含事务提交）。

- 考试账本 schema 升至 3。每分钟仅提交当前账户状态、活动挂单及新增成交/完成挂单。历史基账本按追加事件分片保存，达到 128 个事件分片时合并。所有分片、游标、版本号及考试结束时的活动指针在同一事务中更新。原 schema 1/2 记录迁移时保留备份。
- 撮合通过活动挂单集合按原有下单顺序处理；完成历史仍可查询。成交、触发、撤销及恢复保持原有止损、止盈、跳空及手续费规则。平静行情仅刷新浮动盈亏和考试状态，不重建交易表格。回放交易面板只构建最近 30 笔明细。
- 报告共享权益曲线和统计计算；500 笔及以上成交通过 Web Worker 计算统计、日历和 Journal 对账。逐笔交易每页 100 笔，支持全账本排序。交易日历每页 90 天；数据变化会更新缓存，过期任务结果会被丢弃。
- 回归中补齐考试跨缺口跑道的保护，普通回放的内部续载入口不能绕过考试预提交，考试只通过已保存行情的揭示流程推进。

10,000 笔报告的基线同步计算耗时 266.22 ms。本轮 Node CPU 对拍中优化后的完整计算函数耗时 306.42 ms，统计、曲线、日历和 Journal 结果完全一致。Chrome 中同规模报告首屏同步渲染耗时 18.60 ms，重复查看耗时 5.80 ms；后台计算期间可继续翻页和排序，因此完整计算耗时不等同于界面阻塞时间。

最终 Node 回归 258 项通过，ESLint 0 error、41 项既有 warning。Chrome 通过增量账本、版本迁移与回退、事件分片压缩、预提交中断恢复、成功/失败/到期、跨缺口、GC、证书、拆分图表、控制台报告及离线演练等回归。

复测命令（复用第二轮 P0 的归档目录）：

```powershell
node --expose-gc tools/benchmark_p1.mjs .cache/p0-baseline-80042e0
python tools/test_prop_firm_store_browser.py
python tools/test_prop_firm_store_browser.py --precommit
python tools/test_prop_firm_store_browser.py --app
python tools/test_prop_firm_store_browser.py --dashboard
python tools/test_prop_firm_store_browser.py --passing
python tools/test_prop_firm_store_browser.py --drill
npm run lint
```

## 第二轮 P2 优化

基线为 `fc36719`（0.3.16），使用本地真实期货行情及同一 Node 环境执行对拍。

| 优化项目 | 基线 | 优化后 |
| --- | ---: | ---: |
| 100,000 次美东时间/交易日转换 | 632.55 ms | 8.66 ms |
| ICT 杀区与 FVG 载荷（270 次计算） | 26.71 ms | 15.58 ms |
| 四个原生 SMC/ICT 指标，2,404 根尾根更新 P50 | 0.82 ms | 0.57 ms |
| 四个原生 SMC/ICT 指标，8,000 根尾根更新 P50 | 0.93 ms | 0.63 ms |
| 四个原生 SMC/ICT 指标，20,000 根尾根更新 P50 | 2.23 ms | 1.57 ms |

美东时间转换按 UTC 日缓存 ICU 计算出的偏移区间，DST 切换日定位实际转换分钟；缓存最多保留 512 天，1970–2100 年之外继续调用原始格式化器。晚盘交易日同时缓存下一日日期。1974、1975、2006、2007、2012、2024、2026、2100 年切换日共 23,040 分钟对拍，交易日、休市边界及时间全部一致。

SMC 结构指标在确认摆动点时更新事件，保留末根之前的检查点；HTF 仅重建末桶及新增桶。参数变更、历史更正、回退、补历史、遗漏输入版本均走完整计算。FVG/ICT 从最新缺口倒序寻找所需数量，避免为不会显示的旧区间计算填补状态。真实 ES/NQ/GC 的 2,404、8,000、20,000 根窗口及多组参数、真实 NQ 的 30 次更新，载荷和绘制原语与 0.3.16 基线一致。

最终 Node 回归 266 项全部通过，ESLint 0 error、41 项既有 warning。隔离 Chrome 的 PF 预提交、成功/失败及到期、报告、周期切换、离线演练均通过；真实行情多指标交互约 60 FPS，实际鼠标拖动及滚轮 P95 为 16.9 ms，重复切周期的堆内存稳定在 58–59 MB。

```powershell
New-Item -ItemType Directory -Force .cache/p2-baseline-fc36719
git archive --format=tar --output=.cache/p2-baseline-fc36719.tar fc36719 app package.json
tar -xf .cache/p2-baseline-fc36719.tar -C .cache/p2-baseline-fc36719
node --expose-gc tools/benchmark_p2.mjs .cache/p2-baseline-fc36719
```
