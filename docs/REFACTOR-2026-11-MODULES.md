# 2026-11 结构重构小结：main.js 拆模块 / 真相源收口

这次改动不做功能新增，只做「同一件事只有一个地方写、一个地方读」。范围是 2026-11-25 的一次架构扫描点出的 12 个候选，分批实施。分支 `vela`，基线 `2c2fa78`。

## 1. 起点

扫描结论（完整报告见 `%TEMP%/architecture-review-20261125-1411.html`，未入库）里最要紧的四条：

- `app/src/main.js` 5,293 行、206 个顶层函数、255 个 DOM id、724 处 `state.`，14 个面板挤在一个文件里。
- 「内核身份」有四个真相源：`window.klinecharts` 兼容代理、`state.app`、`window.VelaSDK`、各 tab 的 `workspace`。
- 指标身份散在 9 张 `window.__TT_*` 表里，自绘层载荷又另有一套 `window.__LAYER_*`。
- 同一件事有多份实现：导入事务 4 份、补数据 5 条路径、活动格子状态 2 份、实时尾巴 2 份存储。

## 2. 做完的七批

| 批次 | 候选 | 提交 | 关键变化 |
|---|---|---|---|
| 1 | #2 #7a | `5c4680b` | 删掉 `window.klinecharts` 代理与 1,700 行死重量（扩展包、PineManager、6 个废弃 overlay 模块） |
| 2 | #10 #8 | `116a77b` `9071995` | 导入走 `withChunkWrite` / `replaceProfileChunks` 单一事务入口；28 字节记录格式收进 `record.js` |
| 3 | #5 #6 | `fdfa84b` `bff299b` | 活动格子单写者 `bindActiveCell`；`state.app/draw/pine/replay` 改成 workspace 的只读 getter；追赶策略外提 `replayPolicy.js` |
| 4 | #11 #9 | `99f8f8a` | 实时摘要一个事务落库（`putLiveMeta`）；`/api/job*` 收进 `dlJob.js` |
| 5 | #12 #3 | `2caae5a` `a519464` | 指标身份 9 张 window 表 → `indState.js`；自绘层载荷 → `layerBus.js` |
| 6 | #4 | `2c5465f` | Pine「检查」与「上图」走同一个引擎（`chart.runScript` + 立即 remove），`compilePine` 只留给回测 |
| 7 | #1 | `3f4ebb1` … `7f2c5e1`（13 个） | 13 个面板从 main.js 搬成独立模块，main.js 5,293 → 1,996 行 |

第 7 批的模块与提交：

| 提交 | 面板 | 新模块 | 行数 |
|---|---|---|---|
| `3f4ebb1` | Esc 收起栈 | `escStack.js` | 45 |
| `4599f71` | 图例 / 指标库 / 参数设置 | `indUi.js` | 754 |
| `123280a` | Pine 编辑器 | `pineUi.js` | 237 |
| `b5b6102` | 策略回测（区间/进度/存档） | `btUi.js` | 917 |
| `d909ab5` | 实时采集 | `liveUi.js` | 340 |
| `9ba96a1` | 复盘档案 | `archiveUi.js` | 257 |
| `31743cf` | 场次 | `sessionUi.js` | 209 |
| `b7330f4` | 交易 | `tradePanel.js` | 243 |
| `24f3fcc` | 数据管理 + ZIP/CSV 导入 | `dataUi.js` | 228 |
| `cc2537d` | 配置存档 + 主题 + 主题下拉 | `prefsUi.js` | 211 |
| `09170c8` | 绘图样式 | `drawStyleUi.js` | 141 |
| `7ea6cef` | 换机迁移 | `transferUi.js` | 88 |
| `7f2c5e1` | 图表右键菜单 | `ctxMenu.js` | 70 |

## 3. 搬移的约定（下次照做）

1. **正文零改动**。新模块顶部用模块级 `let` 预声明宿主名（`state` / `$` / `updateStatus` / `logErr` / `confirmDialog` …），配一个 `init<X>Ui(deps)` 注入；能从 `import` 拿到的一律 import。这样搬过去的几百行不用改任何标识符，diff 里只有位移。
2. **薄壳统一 `(...a) => mod.fn(...a)`**。手写参数列表会把第三参之后悄悄截掉（`runPineBacktest(src, name, opts)`、`btRenameRunInline(id, name)`、`btDeleteRun(id, {force})` 都踩过），而 eslint 看不出来。
3. **`init` 全部放在 `boot()` 最前面**，顺序 `prefsUi → pineUi → btUi → ctxMenu → liveUi → tradePanel → archiveUi → sessionUi → indUi`。原因：`boot()` 里 `loadProfile()` 很早就会回调 `updateIndBadge` / `renderPineApplied` / `updateThemeButton`，注入晚一步就是 `Cannot read properties of null`。
4. **薄壳不要写成 `const`**，除非它位于 `boot()` 调用点之前。`wireTransfer` 写成 `const` 就撞 TDZ（`Cannot access 'wireTransfer' before initialization`），且在函数体里声明还能「碰巧」跑起来，最容易蒙混过关。
5. **判断死代码用行号扫**：薄壳块之后是否还有人引用同名符号，没人就删壳 + 删 import。每批都能删掉十几个。
6. **动中文源码别用 PowerShell 的 `.Replace()`**。一次 `$t.Replace($pair[0], $pair[1])` 把 hashtable 里嵌套数组展平成字符，写出了「i→m」的全文件替换（`wmndow`、`drawmng:created`），最后靠 `git checkout -- app/src` 退回重做。安全手法：`[IO.File]::ReadAllLines($p, [Text.Encoding]::UTF8)` 按行区间切片，`[IO.File]::WriteAllText($p, $s, (New-Object Text.UTF8Encoding($false)))` 写回，不碰字符串。
7. **每批的验证链**：`node --check`（全量 `app/src/*.js`）→ `npx eslint app/src`（基线 0 error / 39~47 warning）→ `node tools/check_refs.mjs` → `npm run test:unit` → 浏览器 `?selftest=N`（相关用例）→ 全量 `tools/run_selftests.py --tests 1-49 --fresh`。

## 4. 现在的结果

- `app/src/main.js`：5,293 → 1,996 行（−62%），剩下的是 boot/装配、图表 TAB、绘图与回放这几块与 workspace 生命周期强耦合的部分。
- `app/src/*.js` 模块数：100 → 110；`window.__*` 全局名：56 → 33，指标身份与自绘层载荷两族已清零。
- 导入/补数据/实时摘要各只剩一个写入口；`record.js` 是 28 字节格式的唯一 owner。
- 自检全量 **46/49**（`--fresh`，同一 profile 副本）。稳定红两个半：
  - `#1`（已修，见下节）：原来失败是**真 bug** —— 实时推送把原始 1m 根塞进当前周期序列，5m 图的尾巴上出现 M1 开盘时间。现在 `app/src/liveFold.js` 是实时根落镜像的唯一入口，切周期后按桶对齐/合并。
  - `#11` 档案漂移：`randomStart` 四次抽到同一天；干净副本下能过。
  - `#41` 在基线 `2c2fa78` 的 worktree 上同样红（100 s 量级的长尾用例），`#30` / `#32` 亦然。
  - `#2` / `#3` 偶尔红是活动档案被前面的用例切到 `C1DEMO-1m`，复位 `ui:profile` 后单跑即过。

## 5. 有意没做的

- **装配（183 行）**：本质是 boot 的接线清单，搬出去要再传十几个依赖，收益接近零。
- **图表 TAB（316 行）**、**选中绘图浮动条（279 行）**：与 workspace / tab 生命周期缠在一起，拆开等于重写状态机，风险远大于收益；要拆应该配合「tab 生命周期」单独一轮设计。

## 6. 补记：实时根落镜像（`#1` 那条真 bug）

自检 `#1` 的 `switch_5m` 断言原来在 `2c2fa78` 上也是红的，一度被记成「flaky」。实际上它是真 bug：

- `app/src/liveUi.js` 三个实时入口（onForming / onClosed / catchUpLive）直接把服务端推来的 **1m 根** 塞进 `TTFeed` 的镜像，而 `allBars()` 返回的就是这份镜像 —— 所以切到 5m 后，序列尾部混着 1m 开盘时间（实测 `last=1795664160000`，能被 60000 整除、不能被 300000 整除）。
- 后果不止断言难看：窗口右端落在桶中间，`lastTs()` / `followLive()` 拿到一个不存在的开盘时间，回放与绘图锚点跟着漂。
- 修法：新增纯函数模块 `app/src/liveFold.js` —— `bucketTime(ts, spanMs)` 做桶对齐、`applyLiveBar(mirror, bar, spanMs)` 就地合并（新桶 push；同桶 1m 整根覆盖；长周期 open 保留第一根、high/low 取极值、close 用最新、volume 相加；比尾根老的桶返回 `null`）。`TTFeed.pushLiveBar()` 改走它并**返回真正落下的时间戳**，`liveUi` 拿这个时间戳去 `followLive`。
- 断言也顺手收紧：`switch_5m` 除 `alignedTo5m` 外新增 `strictlyRising`（同桶被 push 两次会产生重复 timestamp，这条能抓住）。
- 验证：`tools/test_live_fold.mjs` 20 条断言（`npm run test:fold`）；浏览器 `#1` 连跑三次 PASS；全量 1-49 `--fresh` = 46/49，只剩 `#11` 漂移、`#32` `#41` 基线红。

## 8. 补记：`vela.js` 拆成三块

`vela.js` 941 → 291 行，按「同一份 `this`、不同的关注点」切开：

| 文件 | 行数 | 内容 |
|---|---|---|
| `app/src/vela.js` | 291 | `VelaChartApp` core（窗口重建 / 换周期 / 回放闸门 / 资产查询 / 主题样式）+ `installChartCompat` |
| `app/src/vela-compat.js` | 324 | `ChartCompat` 基类：12 个 klinecharts 兼容口子（indicators / createIndicator / removeIndicator / overrideIndicator / getStyles / setPaneOptions / getPaneOptions / getSize / removeOverlay / getSupportedIndicators / getSupportedOverlays） |
| `app/src/replayV.js` | 305 | `ReplayV`：游标、跑道续窗、tick 源、预烤 |

约定与坑：
- 兼容面做成**基类**而不是把方法挂 prototype：`VelaChartApp extends ChartCompat`，方法体一行没改，`this` 语义不变，`instanceof` / JSDoc 也都还成立。
- 派生类有显式 `constructor` 就必须写 `super()` —— 漏了 eslint 报的是 `no-unreachable`（指到第一个类字段），不是「必须调用 super」，别被误导。
- `velaTheme()` 与 `chart.js` 的 `currentThemeMode()` 是同一件事，已收成一个（亮暗模式只有 chart.js 一个真相源）。
- 死代码顺手删：`SPEEDS` 导出（全仓无人引用）、`DrawStub` / `PineStub`（workspace 实际用 `DrawLayerV` / `PineManagerV`，这两个占位类从未被实例化）。
- `ReplayV` 仍从 `./vela.js` re-export，所以 `workspace.js` 的导入点没动。
- 验证：`node --check` 0；eslint 0 error / 39 warning；check_refs OK；test:unit ALL OK；浏览器相关 10 条（`#2 #3 #8 #13 #25 #26 #27 #30 #32 #37`）10/10 PASS；全量 1-49 `--fresh` = **47/49**（只剩 `#32` `#41` 基线红）。

## 9. 下一步候选

- `btUi.js`（917 行）、`vela-ind.js`（887 行）、`trade-ui.js`（679 行）是当前最大的三块。
- `docs/VELA-REMAINING.md` 里的 R14 / R15 / R16 仍是迁移本身的遗留项，与本次结构重构正交。
