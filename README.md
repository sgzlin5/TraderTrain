# TraderTrain

本地运行的 **K 线回放 / 模拟交易 / 复盘** 工具。当前 `vela` 分支使用 Vela 图表内核和 Vela Pine 运行时；前端是原生 ESM，随仓库提供预构建的 Vela bundle。行情可通过页面联网下载，也可导入本地 CSV/ZIP；用户数据保存在本机。

![主界面](docs/ui-main.jpg)

## 快速开始

前提：Windows + Chrome + Python 3（`tools/serve.py` 只用标准库）。源码启动不需要重新构建 bundle；若需重建 Vela bundle 或跑引用扫描，先 `npm ci`。

```bash
git clone -b vela git@github.com:sgzlin5/TraderTrain.git
cd TraderTrain
start.bat            # 起服务（固定端口 8733）+ 用独立 profile 打开 Chrome --app 窗口
```

首次进来是空的：把 `data/bin` 放到程序旁边（启动自动扫描），或在 `04 数据` → 「导入」（CSV / ZIP）自行拉一份。行情数据不入库。

原生图表预览：启动应用并导入行情后，可在同一服务地址打开 `app/native-workspace.html`。该独立预览仅支持图表和基础回放；下单、PF 考试和现有场次仍在原交易台使用。预览不修改既有账户或工作区设置。

> 2026-12：**在线实时采集与在线下载都已停用**（没有能长期稳定用的数据源）。现在只读本地 `data/bin` 与本地导入。

改过代码看不到效果？跑 `restart.bat`（只杀本 app 的 Chrome、清 4 个缓存目录，**不动 IndexedDB 行情**）。窗口本身也有版本看门狗，会提示「发现新版本」。

## 功能

| 模块 | 已实现 |
|---|---|
| 行情 | 本地 `data/bin` 扫描 + CSV / ZIP 导入（含 ZIP64）、二进制存储 28 B/根、增量追加不覆盖 |
| 回放 | 逐根前进/回退、0.25×–16×、随机起点、多图分屏、每格独立品种与周期、十字光标跨图同步 |
| 绘图 | Vela 原生工具栏与绘图持久化；部分旧 klinecharts 扩展绘图工具已退场（见 `docs/VELA-REMAINING.md`） |
| 指标 | Vela native 指标、SMC/订单流与 Vela Pine 运行时；支持指标配置、提醒和策略回测，具体兼容范围以实测为准 |
| 交易 | 模拟下单（市价/限价）、止损止盈、持仓与成交、按盎司计 PnL |
| PF 考试 | 本地 ES／NQ／GC 回放模拟期货考核（XAUUSD 现货可作 GC 代理）；随机／区间模式、考核规则、断点恢复和本地成绩，详见手册 |
| ~~实时~~ | 已停用（原 biquote 1 分钟线采集；模块保留，入口已下线） |
| 迁移 | 换机迁移：配置（json）与行情（`.ttdata`）导出/导入，4M 根 107 MB 往返 <1 s |
| 复盘 | 场次统计、复盘档案、报告打印（另存 PDF）、备注 |
| 界面 | 多主题、顶栏两行、Vela 原生绘图工具栏、迷你布局示意图、TAB 多工作区、截屏到剪贴板 |

## 交互速查

- **顶栏两行**：第一行品种/周期/`01 场次`–`04 数据`；第二行「图表操作」= 保存 · 布局 · 指标库 · 主题。
- **TAB**：`＋` 新建；改名四个入口——双击名字 / 点已激活 TAB 的名字 / 右键菜单 / `F2`；右键还有「关闭这个图表」「新建图表」。
- **右键图表**：二级菜单（布局、复制绘制、重置视图、复制图片…）；`Esc` 逐层关面板。
- **布局**：下拉里是迷你示意图（分屏 1–4 格 + 副图数量），不是文字。
- **快捷键**：`空格` 播放/暂停、`→/←` 单根、`R` 回起点、`Esc` 取消绘制。

数据格式、面板行为等细节见 **[docs/MANUAL.md](docs/MANUAL.md)**；手册部分绘图/指标段落仍是旧内核口径，Vela 迁移现状以 **[docs/VELA-REMAINING.md](docs/VELA-REMAINING.md)** 为准。

## 自检

```
app/index.html?selftest=1 … 49      # 浏览器自检；部分旧内核用例已退场
bash tools/check_js.sh              # app/src 模块语法检查
node tools/check_refs.mjs           # 全 app/src/*.js 的未定义引用扫描（需 npm ci）
node --test tools/test_ui_security_engineering.mjs # UI/打包/扫描器回归（需 npm ci）
node --test tools/test_prop_firm*.mjs # PF 规则、品种合约、持久化控制、筛选等 Node 测试
python tools/atas_csv2bin.py <atas.csv> --symbol ES --out data/bin # ATAS 美东时间 CSV → UTC 分年 bin
python tools/test_prop_firm_store_browser.py --app # 隔离 Chrome 考试流程（需 Python websockets）
python tools/test_prop_firm_store_browser.py --passing # 三个交易日达标并存档
python tools/test_native_workspace_browser.py --ui # 原生图表预览与本地数据（需 Python websockets）
```

Windows 单文件 exe 构建用 `bash packaging/build.sh`；安装包脚本在 `packaging/inno/TraderTrain.iss`。当前两者均指向 `packaging/trader_train.py` 的 `0.2.0-beta`，脚本会在 `VER` 与入口版本不一致时拒绝打包；正式构建需 Windows Python 3.12 与 PyInstaller，不能仅靠上述 Node 自检代替实际打包和安装验收。

## 目录

```
app/          index.html · styles.css · src/*.js（原生 ESM）· vendor/vela（预构建 Vela bundle）
tools/        serve.py（静态服务 + 下载/导入 API）· csv2bin.py · make_manifest.py · 体检脚本
docs/         MANUAL.md（手册）· ACCEPTANCE.md（验收）· BACKLOG.md（计划）· 截图
data/         manifest.json（行情清单一览；bin/ 不入库）
```

## 文档

| 文件 | 内容 |
|---|---|
| [docs/MANUAL.md](docs/MANUAL.md) | 使用手册（全部细节） |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | 验收记录与判据 |
| [docs/BACKLOG.md](docs/BACKLOG.md) | 待办与已砍项 |
| [docs/PINE-SUPPORT.md](docs/PINE-SUPPORT.md) | Pine 支持范围 |
| [docs/VELA-FEASIBILITY.md](docs/VELA-FEASIBILITY.md) | 换 Vela 图表的可行性评估（实测包体/耗时） |
| [docs/VELA-MIGRATION.md](docs/VELA-MIGRATION.md) | klinecharts → Vela 迁移方案（分支 `vela`） |
| [docs/VELA-REMAINING.md](docs/VELA-REMAINING.md) | Vela 分支进度快照与未完成项（历史实测日期见文档） |
| [docs/UI-AUDIT-2026-11-03.md](docs/UI-AUDIT-2026-11-03.md) | 界面审计项 |

## 已知限制（摘要）

- Vela Pine 与旧 PineTS 兼容面不同；具体边界和历史测试记录见 `docs/VELA-REMAINING.md`，不要沿用旧内核的 `request.security` 等限制。
- XAUUSD 源数据 `volume` 全 0，成交量面板无数值（顶栏挂「无成交量」标注）。
- 单次导入上限 1 GB；总量受浏览器配额限制（本机实测 10,309 MB）。
- 2023 年数据偏薄（308,752 根 vs 常规 353k），该区间不宜做精确统计。

完整清单见 [docs/MANUAL.md](docs/MANUAL.md) 第 23 节。

## 许可

本项目代码 Apache-2.0（见 `LICENSE`）。第三方许可和分发约束以 `NOTICE.md` 与依赖自身许可为准；仓库不含行情数据。
