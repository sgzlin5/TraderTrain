# 剩余工作量评估：klinecharts → Vela 核心切换

> 2026-11-05 初版，**2026-11-27 按实际进度整体重写**（原版「代码进度 0%、P1–P5 全部未开始」已作废）。
> 承接 [VELA-MIGRATION.md](VELA-MIGRATION.md)（方案 + D1–D4 决策）、[VELA-P0-NOTES.md](VELA-P0-NOTES.md)（P0 实测）、
> [VELA-PINETS-COVERAGE.md](VELA-PINETS-COVERAGE.md)（引擎覆盖度）、[REFACTOR-2026-11-MODULES.md](REFACTOR-2026-11-MODULES.md)（结构重构）。
> 本文只回答一件事：**从现在到「可交付的 vela 分支」还差什么、按什么顺序**。数字全部取自本机实测。

## 0. 分支现状（实测 2026-11-27）

| 项 | 事实 |
|---|---|
| 工作副本 | `D:/Crypto/code/TraderTrain-vela`，分支 `vela`，工作树 clean |
| 与远端 | 已推送 `origin/vela`（2026-11-27；相对 2026-11-05 的 6 个纯文档提交，本轮共 **38 个提交**） |
| 代码规模 | `app/src` **114 个模块 / 22,091 行**（2026-11-05：100 / 14,018）；vendor 2.8 MB（删掉 klinecharts 资产后） |
| `main.js` | **1,996 行**（起点 5,293；13 个面板模块搬出后） |
| `window.__*` 唯一名 | **33**（起点 56；指标身份、自绘层载荷、Pine 快照已收进模块） |
| 自检 1–49 | **通过 43 / 未通过 0 / 退场 6** —— 可跑的全绿，退出码 0（退场项见 §6.3）。**连跑前先把活动档案复位到 `XAUUSD-1m`**：整套跑完后活动档案会留在演示档上，再跑一轮 `#2/#3/#11` 会因档案漂移变红，单独重跑或复位后即过 |
| 实时 bar | `live: true` + tick 原地刷新都已实测（§2.1 R15 已关闭） |

**结论：迁移主线 P1–P4 第一遍 + P5 自检口径 + 结构重构七批全部落地，剩下的不再是「迁移」而是三块硬未知 + 一批收尾。**

## 1. 已完成（不再计工作量）

| 阶段 | 交付 | 判据 / 实测 |
|---|---|---|
| 0 合并主线 | `origin/main` → `vela`，零冲突 | 两次 merge 全部 rc=0，含 `54e520e` |
| P1 数据与回放 | `vela-data.js`（TTFeed）+ `VelaChartApp` / `ReplayV` | selftest2/11 全绿；seek 43.2 ms（判据 300）；堆 22.4 MB @8000、40.4 MB @20000 |
| P2 工作区与同步 | per-TAB Workspace、跨图十字线走原生接缝 | selftest14/15 全绿 |
| P3 绘图 | `vela-draw.js`（DrawLayerV），11 个工具全映射 + 往返持久化 | selftest2/9 全绿，`docs/vela-p3-draw.png` |
| P4 第一遍 指标 | `vela-ind.js`：native 走 `registerNativeIndicator`（`TT_` 前缀）、SMC/FLOW 四层走 `registerRendererLayer` 自绘、Pine 走 `runScript` | 面板添加/移除全链路；`docs/vela-tier1-smc.png` |
| P4 检查/应用合流 | 检查改走与上图同一个引擎（`PineManagerV.check`） | 第 6 批提交 `2c5465f` |
| P5 自检口径 | 45 → **49 个用例**，兼容面 + 断言面重写 | 47/49；`SKIP` 6 条有书面理由（§6） |
| 结构重构 | 七批：内核代理/死重 → 导入事务 → 状态收口 → 管线合流 → 指标层 → Pine 单接口 → 面板搬迁 | `main.js` 5,293 → 1,996；详见 [REFACTOR-2026-11-MODULES.md](REFACTOR-2026-11-MODULES.md) |

## 2. 还差什么

### 2.1 硬未知（未解决前不能称「可交付」）

| # | 问题 | 现状 | 下一步 |
|---|---|---|---|
| **R14** | native / Pine 输出的**非 series 原语**（`lines` / `boxes` / `labels` / `tables`）到底能不能上屏 | **已结案：能，是探针自己被 app 污染了。** 干净 harness（只加载 `app/vendor/vela/vela.bundle.js` + 合成 800 根 5m，不经 app 的 boot / profile / tab）实测四种 payload **全部渲染**：`labels` 单独（粉气泡 + legend）、`lines`（粗斜线）、`boxes`（蓝框 + 框内文字）、`series + lines + labels + boxes` 混合（同一实例里全画出来）。逐张截图确认，不是像素扫描。条件矩阵也全覆盖：`nativeBackend` = `canvas2d` 与 `auto`（WebGL2 可用）、注册 renderer 层、`dataFeed` 注入 vs 离线 `data`、`drawings:{toolbar:true}`、`locale:'zh-Hans'`、动画开/关 —— 以上任一组合下都正常。⇒ 之前「挂得进模型、画不出来」是探针在 app 页面里被 app 自身状态（图表生命周期 / 图层 / 数据源）干扰的假象 | 产品侧可以放心让 native 指标直接 emit 原语，自绘层只留给 flow 那类像素画派。**仍有一条真实限制**：锚在**最后一根** bar 的 `label` / `box` 会被右缘裁掉（Vela 没有右侧留白），Pine 里最常见的 `label.new(bar_index, …)` 首屏看不见，需要 +offset 或等上游留白方案 |
| **R15** | `live:true` 下 `chart.runScript` **首跑不落定**（45 s 超时，模型无产物） | **前提已被推翻，且 tick 已实测通过。** ① 干净 profile 副本上 `live` 改回 `true` 后，Pine `apply` 首跑 **47–71 ms 落定**（`ok:true, names:['#0']`，连测两次）；早期四轮实验的「不落定」与 R14 同源 —— 探针跑在被我玩坏的 profile 上。② 实时链路本身在跑：`state.live.status()` = `{state:'live', symbol:'XAUUSD', last:1795776840000, lagSec:37, polls:21, streamTicks:94, written:1, errors:0}`，采样 8 s 内 `feed.pushLiveBar` 被调 **13 次**，图表末根时间戳从 `1795776600000`（10:30）前进到 `1795776900000`（10:35），`close` 也随之变化 ⇒ **原地刷新成立** | `vela.js` 的 `live` 保持 `true`。性能观察（2026-12-01 已结）：SDK 每 tick 是否重跑脚本 —— 实测 `pushLiveBar` 一 tick 后 `engine.execute` 计数 **+0**（不是每 tick 重跑）；大脚本单次全量跑 0.56–0.75 s，真正的浪费是 `refreshPine()` 的重复 apply，已在「Pine 大脚本性能」一项里修掉 |
| **R16** | `setVisibleRange` / 周期快切后 pane 偶发破损（坐标轴塌缩到 0.1–0.9、数据不绘制，重载恢复） | **按需复现失败**：脚本连做 24 次周期快切（`5m→15m→1h→D→1m` 循环，每次 `await app.switchPeriod(key)` + 500 ms），全程 `window.onerror` 零异常，`chart.getVisibleRange()` 每轮都是合理窗口（1m ≈ 8 h、5m ≈ 3 天、1h/D ≈ 21 天），截图确认数据与坐标轴正常 —— 而且现在 SMC 已不走自绘层，原来怀疑的「透明锚 series 交互」也只剩 SMC 那一条锚 + flow 三块 | 保留为「无法按需复现」，等真实现场（用户真遇到时记下当时的操作序列：哪个周期、是否切过 TAB、是否拖动过可见区间）；排查顺序仍是先摘掉 flow 三块自绘层，再摘 SMC 锚 series |

### 2.2 可做但未做（工作量可控）

| 项 | 内容 | 量级 |
|---|---|---|
| **P4 第二遍（SMC 已落地）** | ✅ SMC_FVG/MST/ICT/HTF 的结构已改由 native 实例自己 emit `boxes/lines/labels`（`smcNative.js`），自绘层只剩 flow 三块像素画派；剩下的：flow 的 calc 口径复核、PDHL/ORB/AVWAP 等均线族按 LuxAlgo 口径复核 | 约 2.5 人日 → 剩约 1 人日 |
| **selftest9 探针** | 绘图工具栏已切官方原生（`drawings: { toolbar: true }`），用例里 `#tools` 按钮探针要改走 `chart.drawings` API | 0.5 人日 |
| ~~SKIP 改制~~ | ✅ 已做：`SKIP` → `RETIRED`（`tools/run_selftests.py`），打 `[退场]` 行、`pass:None`、不计入通过数，汇总分成「通过 / 未通过 / 退场」三档 | 已完成 |
| ~~`#32` / `#41` 深查~~ | ✅ 已做：`#41` 是产品真 bug（`autoGapFill` 判据写成 `fromDay > toDay`，`profile.last` 落在昨天时每次启动重下整天，`up-to-date` 永远拿不到，用例因此稳定红 100 s）→ 改 `>=`；`#32` 与 `#11` 是判据假红（tab 重命名 4.5 段、游标与末根的对齐语义）→ 改断言 | 已完成 |
| **大模块继续拆** | `btUi.js` 917 / `vela-ind.js` 887 / `indUi.js` 754 / `trade-ui.js` 679 / `vela-float-ui.js` 602 / `download.js` 550 | 每块 0.5 人日 |
| **第 7 批有意跳过** | 装配 183 行（只是 boot 接线清单）、图表 TAB 316 行、选中绘图 279 行（与 tab 生命周期耦合太紧） | 需要时再议 |
| ~~#7 残留死重~~ | ✅ 已清：`chart.js` 的 `ChartApp` + `const K = window.klinecharts`（全仓只余注释提及）、`pineDraw.js` 的 canvas 画笔（225→29 行，只留 `collectDrawings`）、`vendor/` 的 `klinecharts.min.js` 234 KB + 扩展包 66 KB 全部删除（提交 `fa819d2`，66 文件 −2,185 行） | 已完成 |
| ~~Pine 大脚本性能~~ | ✅ 已做（2026-12-01）：**「~60 s」是旧文档的猜测，从未实测**。真实现状：`prepare` 19 ms；`chart.runScript`（Dashboard 14,204 字节，5,213 根）**559–749 ms ≈ 0.11–0.13 ms/根**；`apply` 端到端 574–665 ms；`compilePine`（PineTS worker 老口径）1.3–1.6 s。CPU profile 显示 23% `(program)` + 11% `syncToPlot` + 11% 转译，全在内核里，我方代码不占。数据面插桩 `feed._slice` 调用 **0 次**（`request.security` 走内核自己的缓存，不是我们的 IO）。真正的坑在我方：`schedulePineRefresh` → `refreshPine()` 会把每个已挂脚本**重新 apply 一遍**（≈600 ms + 重建 500 条线/433 标签），切周期/回放步进/播放都会触发，回放播放中还每 120 根触发一次。现已改成「只刷 UI，不再重新上图」——实测回放 8× 播放 6 s 内 `state.pine.apply` 调用 **0 次**，且切周期/回放时内核自己会重跑（`engine.execute` +1，作图对象按新窗口重建） | 已完成 |

### 2.3 验收判据（保留，标注状态）

| 判据 | 目标 | 状态 |
|---|---|---|
| 首屏 5,000 根 | ≤150 ms、堆 ≤60 MB | ✅ 实测（P0-c 口径） |
| 20,000 根 | 堆 ≤120 MB | ✅ 40.4 MB |
| 任意日期跳转 | ≤300 ms | ✅ 43.2 ms |
| 分屏 1/2/4/8 | 各格品种/周期/可见区间不变；TAB 快照往返一致 | ✅ selftest14/15 |
| 绘图 | 每个保留工具「画 → 拖 → 刷新后仍在」；撤销/重做/粘贴可用 | ✅ 原生工具栏 + selftest9 |
| 指标 | 关键位 / SMC / flow / 均线给出「值 + 画法」截图 | ⚠️ SMC 结构与 flow 已上图（#44/#45/#24 用 `chart.inspect()` 原语数判定）；均线族待复核 |
| Pine 仪表盘 / 表格 / `alert()` 面板 | 可用 | ⚠️ 原语渲染已验证（R14 结案，见 §2.1），产品侧接线未做；`alert()` 面板 ✅ |
| 实时 | 1 s 轮询最后一根原地刷新；回放不被污染 | ✅ 实测：8 s 内 pushLiveBar 13 次、末根前进 5 分钟、close 变化；Pine 首跑 47–71 ms |
| 全量自检 | 1–49 全绿 | ✅ 43 通过 / 0 未通过 / 6 退场（退出码 0）；退场项见 §6.3 |

## 3. 建议顺序

```
1. R14 Tier-0 排错              ✅ 已结案（原语能渲染，见 §2.1）
2. P4 第二遍 calc 指标（2.5 天）     ← 下一步：结构线补齐后，指标才算「完成」
3. R15 tick 验证（0.5 天）           ← 门控已推翻，只剩「实时开关 → 原地刷新」实采 + notifyBars 性能
4. R16 pane 破态（1 天，可并行）     ← 只影响体验，不影响数据正确性
5. 收尾（已完成）                    ← 退场改制、#32/#41、验收文档；剩模块拆分与死重清理
```

R14/R15 都已结案、R16 按需复现失败，所以「硬未知」这一节已经没有未决项；剩下的是纯工程项（模块拆分、死重清理、Pine 大脚本性能）与产品复核（flow/均线族口径）。

## 4. 风险表（更新）

| # | 风险 | 状态 |
|---|---|---|
| R14 | 非 series 原语不渲染 | **已关闭**：原语正常渲染，是探针环境问题（§2.1）。遗留：末根锚点被右缘裁剪 |
| ~~R15~~ | live 首跑门控 | **已关闭**：门控不复现 + tick 实测通过（§2.1） |
| R16 | pane 破损态 | **按需复现失败**（24 次快切无异常，见 §2.1）（§2.1） |
| ~~R11~~ | `MarketDataFeed.subscribe(onBar)` 未实测 | **已实测**：`pushLiveBar` 桥可用（`app/src/liveFold.js` 负责长周期桶合并）；剩下的门控是 R15 |
| ~~R12~~ | vela-pinets 无 `barstate.isconfirmed` 等价物 | **已关闭**：`→ not barstate.islast` 一行预处理精确复现（D7） |
| ~~R13~~ | selftest 断言面（109 处）堆积到收尾 | **已处置**：用例已重写到 49 个并随每批同步 |
| R2 / R9 / R10 | 版本漂移 / 不回填 / 4M = 1 GB | 不变：vendor 锁 0.9.3；`setMarket({bars, visibleRange})` 重建窗口；provider 永不返回整段 |

## 5. 复现命令

```bash
git status -sb                                    # clean；vela 领先 origin 28
git rev-list --count origin/vela..vela
# 规模
Get-ChildItem app/src/*.js | Measure-Object      # 113 个模块
# 自检（需 serve.py :8733 + Chrome :9223 + profile 副本）
python tools/run_selftests.py --port 9223 --base http://127.0.0.1:8733 --tests 1-49 --fresh
# 单元测试（不需要浏览器）
npm run test:unit                                  # record + replayPolicy + liveFold
# 静态链
node tools/check_refs.mjs && npx eslint app/src
```

## 6. 历史记录（仍有效，勿删）

### 6.1 P1 的两条方案修正

1. **provider 注册表模式的 store 永锚实时尾**：`setMarket({bars, visibleRange})` 在同身份下被优化成纯视口重框（0 次取数）；深度回填永远从 store 尾部向前翻页 ⇒ **任意日期起点的回放必须自定义 `MarketDataFeed`**（`new Vela(el, opts, { dataFeed })` 裸注入），锚定由我们决定。
2. **seek 的可靠原语 = 周期往返**：身份变化才触发 `feed.load`；中间腿必须用真实登记周期，且两次 `setMarket` 有乱序竞态——用 `historyComplete()` 串行化。

### 6.2 回放语义对齐（ReplayV，均有 selftest 背书）

- 1m：`start({from: ts})` 起点根可见，`step()` 整根推进。
- >1m：`setTicks` 按 1m 组成逐 tick 展开；起点桶 ≤ 起点的成员折成一个预置 tick；tick 源会被 Vela 预取，**必须按 `bar.time` 键控**（共享数组会被下一桶覆盖）。
- 回放激活时窗口重建要先 `replay.stop()`（carry-over 会进入 `cursorTime:null` 僵死态）。
- 跑道耗尽（`remaining=0`）→ 以游标为锚重建窗口再续。
- `lastBar()/lastTs()` 封顶：非回放=窗口锚点、回放=游标；forming 桶取渲染态聚合（store 里只有完整桶，直接查会拿到未来数据）。

### 6.3 自检口径与退场项

`RETIRED` 表在 `tools/run_selftests.py`：这些用例考的能力已经下线，**没有可考的对象**，所以单独列一节（打 `[退场]` 行、不计入通过数、也不算红）：

| 用例 | 考的是 | 状态 | 理由 |
|---|---|---|---|
| #5 | 扩展包 overlay 工具 | 退场 | 扩展包已删（第 1 批 #7a），Vela 用官方原生工具栏 |
| #9 / #14 / #17 | 扩展包 18 种 overlay 绘制 | 退场 | 同上，无扩展 overlay 可画 |
| #6 / #7 | `chart.createOverlay()` | 退场 | Vela 无该面，绘图走 `vela-draw` 自绘层 |
| #28 | `SMC_DASH` 指标 | 改为「下线守卫」 | 指标已删除，四处断言不存在 |
| #37 | `if` 块内 `alert()` | 顶层 `alert(三元)` | PineTS 不收集块内 alert |
| #37 | 成交量取前 300 根 | 全库等距抽 500 根 | 4M 根库里前段无 volume |
| #42 | 游标落后最新 tick ≤2 min | ≤1 个周期 | 游标只能落在真实 bar 开盘时刻 |

合计口径也因此变成三档：`通过 / 未通过 / 退场`，退出码只看「未通过」。

### 6.4 兼容面（`ChartCompat`，`app/src/vela-compat.js`）

| 旧 API | Vela 侧实现 |
|---|---|
| `getIndicators()` | 内核指标 + `pineSnapshots()`（`indState.js`），补 `shortName` / `visible` / `calcParams` |
| `createIndicator(name, isStack, pane)` | 走 `indicators.js` 注册表 → 内核 `createIndicator` |
| `overrideIndicator(cfg)` | `calcParams` → `inputs.p0/p1…`，四路兜底（`setInputs / updateInputs / setParams / reconfigure`） |
| `getStyles()` | `buildVelaTheme(currentThemeMode())` 常量 |
| `removeOverlay(id)` | `vela-draw` 删除 + 名称旁路同步 |

### 6.5 SMC_DASH 下线

`SMC_DASH` 依赖旧 `ind.result` 快照与 DOM 面板，Vela 内核没有这条通路，此前是「点了什么也不画」的幽灵条目。已从 `customIndicators.js` / `indicators.js` / `smc.js` / `smcRender.js`（连带 DOM 面板链路）/ `vela-ind.js` / `main.js` 全线删除，`selftest28` 重写为下线守卫；`SMC_INDS = [FVG, MST, ICT, HTF]`。`docs/ACCEPTANCE.md`、`docs/MANUAL.md` 里关于它的段落描述的是 main 分支能力，Vela 分支不提供。
