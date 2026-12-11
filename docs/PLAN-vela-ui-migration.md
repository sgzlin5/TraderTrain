# UI 迁移为 @luxalgo/vela-ui —— 计划

> 2026-12-12 起草。目标：把交易台与控制台的**外壳 UI**（按钮、标签页、抽屉、菜单、表单、提示）换成 Vela 官方组件库，
> 图表内核与 Vela 原生工具栏（`.vela-dtb`）保持不动。
> 依据：`vela.dev/docs/vela/ui`（kit 说明）、`ui/theming`（createTheme）、`@luxalgo/vela-ui@0.4.7` 的 `manifest.json`（54 个组件）。

## 0. 现状盘点（实测）

| 面 | 文件 / 规模 | 说明 |
|---|---|---|
| 控制台（新默认首页） | `app/dashboard.html` 74 行 + `dashboard.css` 75 行 + `src/dashboard.js` 57 行 | 自建，纯 CSS 卡片 |
| 交易台外壳 | `app/index.html` 858 行（137 个 `<button>`、12 个 `.panel.drawer`） | 自建 |
| 样式 | `app/styles.css` 1494 行 | 自建设计 token（近黑深蓝 + 青冰强调） |
| 面板模块 | `src/*Ui.js` + `trade-ui.js`(734) + `tradePanel.js`(301) + `indUi.js`(799) 等，合计 ≈ 4.8k 行 | 直接操作 DOM |
| 右键菜单 / ESC 栈 | `src/ctxMenu.js` 70 行、`src/escStack.js` 45 行 | 自建 |
| 图表工具栏 | Vela 原生 `.vela-dtb` | **不动**（只做 CSS 隔离，已做） |
| vela-ui | 未安装（`package.json` 只有 vela / vela-pinets / journal-core） | 本计划要引入 |

## 1. 目标组件映射

| 现在我们自建的东西 | 换成 vela-ui | 备注 |
|---|---|---|
| 顶栏按钮 / 统计 / 挑战 / 跳转 / 下单面板入口 | `button`（variant/size） | 137 个 `<button>` 里约 90 个属这类 |
| 周期 1m/5m/…、绘图样式切换 | `toggle-group`、`tabs` | 周期当前是按钮组，改 `toggle-group` 更贴语义 |
| 12 个 `.panel.drawer`（统计、挑战、数据、指标、偏好、Pine、会话、迁移…） | `drawer` + `tabs` + `field`/`input`/`number-input`/`select`/`switch`/`checkbox`/`slider` | 一次一个面板，逐面板替换 |
| 品种菜单、周期下拉、指标下拉 | `dropdown-menu`、`select`、`hover-card` | |
| 图表右键菜单 | `context-menu` | 与 `ctxMenu.js` 替换，保留现有 action 契约 |
| `confirm()/alert()` 确认 | `dialog` | `main.js` 2 处、`pineCore.js` 1 处、`selftest37.js` 2 处 |
| 状态提示 `updateStatus` | `toast` + 顶栏 `badge` | |
| 快捷键提示 | `kbd` | 已有 Alt+T/H/V 等 |
| 指标列表、逐笔、会话表 | `data-table`、`sort-button`、`empty` | 大表替换收益最高的是分页/排序 |
| 空态文案 | `empty` | |
| 控制台卡片 | `card`、`badge`、`button` | 新页，低风险试点 |

## 2. 工程接入（阶段 0）

1. `npm i -E @luxalgo/vela-ui@0.4.7`（暂不 `add --source`，先整包用）。
2. **必须预打包**：页面里不能出现裸包名（已踩过 `@luxalgo/journal-core` 带垮整页 boot 的坑）。
   - `npm run build:ui` → esbuild `tools/vela-ui-entry.mjs` → `app/vendor/vela-ui/vela-ui.bundle.js`（ESM，按需 import 的组件才会进包）。
   - 预估 +90–150 KB（gzip 后 +30–50 KB）。
3. 主题：`ensureUIHost(document.body, createTheme({ base:'dark', accent:'#b6efff', radius:'md', font:…, tokens:{…} }))`；
   把我们现有 `--bg/--panel/--line/--text/--muted/--cyan/--up/--down/--warn` 映射到 kit token（写一张对照表，放 `docs/vela-ui-theme-map.md`）。
4. 级联层：页面自己的样式必须先进自己的 `@layer`（或至少不再用裸选择器打 kit 部件），否则出现“谁后加载谁赢”。
5. 灰度开关：`?ui=legacy` 强制旧界面、`?ui=vela` 强制新界面，默认按阶段推进；每个阶段都能一键回退。

## 3. 分阶段（每阶段独立可交付、可回退）

| 阶段 | 范围 | 产出 | 验收 |
|---|---|---|---|
| **S0 接入** | 装包、预打包、`ensureUIHost`、主题映射、灰度开关 | 页面里出现一个用 kit 渲染的试点按钮组 | `check_js`/`check_refs` 绿；`node --test` 205 全过；打包体积 +≤200 KB；真机截图对比 |
| **S1 控制台** | `dashboard.html` 全量换成 `card/badge/button/empty/kbd` | 新控制台由 kit 渲染 | 空档案/有档案/有今日成绩 三种状态截图；与参考图逐项对齐 |
| **S2 顶栏与工具栏** | 顶栏、周期组、回放入口、下单面板入口 | `button`/`toggle-group`/`tabs`/`dropdown-menu`/`kbd`/`toast` | 自检 1–49 全绿（重点 34/37 面板类）；Esc 栈与拖拽回归 |
| **S3 抽屉与表单** | 12 个 drawer 逐面板换：统计 → 挑战 → 下单 → 数据 → 指标 → 偏好 → Pine → 会话 → 迁移 | `drawer`+`field`+`input`+`number-input`+`select`+`switch`+`data-table` | 每面板一条浏览器用例（开/填/提交/关闭），`test_prop_firm_app_browser` 等 8 个浏览器测试保持绿 |
| **S4 菜单与确认** | 右键菜单、下拉、确认框、提示 | `context-menu`/`popover`/`hover-card`/`dialog`/`tooltip` | 右键菜单全部动作逐条点一遍；挑战/考试的确认流程不回归 |
| **S5 收尾** | 删被替换的 CSS（styles.css 预计减 500–700 行）、统一 `empty`/`toast`、主题亮色试运行 | 清理后的样式表 + 亮色主题 | 全量回归 205 + 自检 49 + 打包冒烟；包体回归到 ±5% |

预估：S0 0.5 天，S1 0.5 天，S2 1 天，S3 2–3 天，S4 0.5–1 天，S5 0.5 天。

## 4. 主要风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| Zag 状态机与现有 `escStack`/拖拽/焦点逻辑打架 | Esc 关错面板、抽屉叠加 | S2 起把 `escStack` 改为 kit 关闭回调的单一入口，先写测试再改 |
| 级联层顺序 | kit 样式盖住图表周边关键样式 | 页面样式统一进 `@layer app`，kit 在 `vela.ui`；用 `data-slot` 精准覆盖 |
| 裸包名 | 整页 boot 失败（已踩过） | 只允许从 `app/vendor/vela-ui/vela-ui.bundle.js` 引入；`check_refs` 加一条断言 |
| 包体与首屏 | exe 启动变慢 | 组件按需 import；bundle 拆两个 chunk（基础 chrome / 表格类） |
| 面板替换引入行为回归 | 交易/考试流程受影响 | 每面板一条浏览器用例做门禁；`?ui=legacy` 随时回退 |
| 控制台与交易台样式双份 | 维护成本 | S5 把 token 抽成 `app/tokens.css`，两页共用 |

## 5. 不做的事

- 不碰 Vela 图表内核、`.vela-dtb` 原生工具栏、`@luxalgo/vela-ui` 之外的图表壳。
- 不引入 kit 的图表类组件（`line-chart`/`bar-chart`/`sparkline`）——我们有自己的 canvas 报告曲线。
- 不在 S1–S4 期间改业务逻辑；只换渲染层。

## 6. 完成判据

1. `package.json` 有 `@luxalgo/vela-ui` 且 `npm run build:ui` 可复现；
2. 页面里没有任何裸包名 import（`check_refs` 断言）；
3. 控制台与交易台外壳全部由 kit 组件渲染，`styles.css` 至少减 500 行；
4. 205 个 node 用例 + 49 项自检 + 8 个浏览器测试全绿；
5. exe 冒烟通过，包体增幅 ≤5%，`docs/RELEASES.md` 留一行。

## 7. 进度（2026-12-12）

| 阶段 | 状态 | 实测证据 |
|---|---|---|
| **S0 接入** | ✅ | `@luxalgo/vela-ui@0.4.7`；`tools/vela-ui-entry.mjs` → `app/vendor/vela-ui/vela-ui.bundle.js`（223 KB minified ESM）；`app/src/uiKit.js` 提供 `createTheme`（accent `#b6efff` / radius `md` / surface token）、`ensureUIHost`、`?ui=legacy` 灰度；`tools/check_refs.mjs` 新增“禁止裸 `@luxalgo/*` import”断言（`journalAdapter.js` 作为打包源白名单），`REFS OK (136 files)` |
| **S1 控制台** | ✅ | 两张卡由 `createCard` 渲染，CTA=`createButton`、状态=`createBadge`、空态=`createEmpty`、构建戳=`createKbd`；1400×900 实测 card 678×448、左右栏 281/330 不重叠；`?ui=legacy` 回到自建卡片（2 张 `.db-card` + `.db-cta`）两态均验证 |
| **S2 顶栏** | 🟡 大部分 | 7 个入口 + **周期组**（`periodKit.js` → `toggle-group`，7 项，原按钮隐藏保留、`.active` 与选中态双向同步，实测点 5m 后 `periodKey`/`.active`/kit 选中三者一致）；回放按钮（`#btnReplay` 图标态）与下单面板 chip（`#btnTrade`）保持自建 —— kit 按钮的 icon 名与我们现有图标集不通用，硬换会丢图形 |
| **S3 抽屉与表单** | 🟡 部分 | 抽屉框架维持自建（kit 0.4.7 drawer 内容层不参与绘制）；报告侧已全 kit 化（`figure` 9 格统计 + 交易日历 `figure`、逐笔 `data-table`、空态 `empty`）；下单表单 `number-input`/`select`、面板 6 个 checkbox → `switch`，均由「原元素隐藏保留 + 双向同步」接入；子菜单待评估 |
| **S4 菜单与确认** | ✅ 视觉完成 | 二次确认换 kit `dialog`（`confirmKit.js`：Promise<boolean> 契约不变，Esc/背板/✕ 均 false，关闭 260ms 后 destroy）；右键菜单保留自建结构（kit `context-menu` 无二级子菜单能力），视觉按 kit menu 规格对齐且只在 `[data-ui-kit=on]` 生效：项 30px / padding 7px 10px / 面板 radius 8px / 分隔线 1px / hint dimmer / 禁用 opacity .4；`?ui=legacy` 实测仍是 32px / 8px 11px / 5px（隔离验证通过） |
| **S5 收尾** | 🟡 部分 | 已做：`tools/audit_css_legacy.mjs` 量化 —— 1502 行 / 838 条规则里，只服务 `?ui=legacy` 的仅 **14 条 / 18 行（1.2%）**，删了会破坏灰度且收益极小，**结论是不删**；`?theme=light` 已接通 kit 亮色基线，但应用自身色板（`--bg` 等）仍是深色，实测 `body` 仍 `rgb(3,7,13)`，出现深浅混搭 → **亮色主题需先把应用色板 token 化，另立任务，不纳入本次迁移**；bundle 364.9 KB |

**下一刀的顺序**（每步单独提交、单独回归）：S3a 报告抽屉 → S3b 挑战 → S3c 下单面板 → S3d 数据/导入 → S3e 指标与 Pine → S3f 偏好/会话/迁移 → S4 菜单与确认 → S5 清理。

### S3a 第二次尝试（同样回滚）

结构都对了——面板落位 `x=840 / 560×900`，`.rep-body{flex:1;min-height:0;overflow:auto}`，DOM 里 9 个统计格、权益 canvas 499×180、逐笔 3 行都存在且 `visibility:visible`，`elementFromPoint` 也命中 `div.cell`；**但整块内容不参与绘制**，截图只剩标题行。祖先链 `opacity / transform / visibility / clipPath` 全正常，判断是 kit 0.4.7 抽屉的进入动画层与 `vela-ui-layer` 叠加时把内容画进了不可见层。

下一步选项：① `npx @luxalgo/vela-ui add drawer --source` 拷源码进项目自改；② 等上游修；③ 抽屉继续自建，只把里面的「统计格/表格」换成 kit 的 `figure`、`data-table`（收益相同、风险更低，推荐）。
