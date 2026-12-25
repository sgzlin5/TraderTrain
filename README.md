# TraderTrain · Vela

**简体中文** | [English](README.en.md)

在本地用历史 K 线做手动回测、模拟期货交易和 PF 考试。交易台使用 Vela 图表，支持分屏、原生绘图和 Pine 指标；指标库内置 107 个 Vela 原生指标，并接入 LuxAlgo SMC / ICT Concepts / ICT Unicorn Model。界面支持**简体中文 / English**，可在页面右上角的语言下拉框切换；Vela 图表语言同步切换，语言偏好保存在本机并随换机配置迁移。账户、绘图、成交和考试成绩保存在本机浏览器的 IndexedDB 中。

![控制台首页](docs/screenshots/dashboard.jpg)

![交易台](docs/screenshots/workspace.jpg)

| 指标库 | 会话报告 |
| --- | --- |
| ![指标库](docs/screenshots/indicator-library.jpg) | ![会话报告](docs/screenshots/review-report.jpg) |

> 截图使用示例数据。

| 策略回测：Supertrend + RSI | 策略回测：DMI Winner |
| --- | --- |
| ![策略回测 Supertrend + RSI](docs/screenshots/strategy-backtest.jpg) | ![策略回测 DMI Winner](docs/screenshots/strategy-backtest-dmi.jpg) |

![策略对比](docs/screenshots/strategy-compare.jpg)

![策略源码编辑器](docs/screenshots/strategy-editor.jpg)

![课程 / 知识库](docs/screenshots/course.jpg)

![因子实验室](docs/screenshots/factor-lab.jpg)

> 策略回测截图使用本地 ES 1m 行情聚合 1h（2020–2024）及 GitHub 开源策略示例（Supertrend + RSI、DMI Winner），仓位参数按 1 手 / 10 万本金调整。

## 快速开始

Windows 下使用 Python 3 和 Chrome 或 Edge。用下面的命令启动应用。

```powershell
git clone --branch vela https://github.com/sgzlin5/TraderTrain.git
cd TraderTrain
.\start.bat
```

启动脚本在 `127.0.0.1:8733` 运行本地服务，用独立的 `.chrome-profile` 打开控制台。从控制台新建回测或继续已有会话即可进入图表。图表左上角的**返回首页**会回到控制台。[打开控制台](http://127.0.0.1:8733/)

使用在线账号登录或注册时，请先在登录页的**认证服务器**中填写管理员提供的服务器地址（域名或 IP）与端口；配置只保存在本机，之后可在登录页或个人信息页修改。

也可以直接使用打包版：便携版 `packaging/dist/TraderTrain-<版本>.exe` 或 Windows x64 安装版 `packaging/dist/TraderTrain-<版本>-x64-setup.exe`（由 `packaging/build.sh` / `packaging/build_setup.sh` 同一次生成，当前版本 `0.3.21`）。安装版默认安装到 `%LOCALAPPDATA%\Programs\TraderTrain`，入口固定 `TraderTrain.exe`，与便携版共用 `%LOCALAPPDATA%\TraderTrain` 数据目录；原便携版同目录的 `data` 路径可在**数据 → 数据目录**中保存保留（也支持 `TT_DATA` / `--data-dir`）。首次启动若提示尚无行情，可在控制台打开**数据**导入。

在控制台打开**数据**，导入本地 CSV、ZIP，或按 `data/manifest.json` 的清单导入已放到 `data/bin` 的年分片。仓库随附行情清单和预构建的 Vela bundle，历史行情文件需自行准备。日常使用走本地行情导入，在线下载和实时采集已停用。

只启动服务时，在仓库根目录运行 `python tools/serve.py --port 8733 --root .`。恢复原有数据时，请使用同一个浏览器配置、地址和端口。用普通浏览器窗口打开同一网址时，读取的是该窗口所属配置里的数据。

## 新建回测

1. 在控制台点击**新建回测**，选择已导入的行情，填写回测名称和可选的策略标签。
2. 选择**连续回放**、**固定时段**或**随机交易日**。连续回放从手动选择的分钟 K 线开始。固定时段和随机交易日都从本地行情抽取一个交易日，前者使用自定时段，后者使用纽约时间（ET）09:30–16:00。
3. 选择 ES、NQ 或 GC 的标准或 Micro 合约，并按手设置单边手续费。合约规格在会话创建时确定。
4. 点击**创建并开始**进入交易台。连续回放可在图表顶部点击**结束场次**归档。单日回放到点自动结算，也可点击**收工结算**提前结束。回测会话有自己的账户和绘图，未结束的会话可恢复保存的回放游标。控制台的**回测会话**可查看指定会话，右上角**复盘**会打开最近复盘的会话报告。

## 每日挑战与排行榜

控制台首页的**每日一题**卡片可进入每日挑战。每日北京时间 00:00 换题，所有用户使用同一历史交易日、纽约时间 09:30–16:00 的历史行情。提交成绩时客户端会上报 `attemptId` 与成交流水，服务端按标准 1 分钟行情复核后计入 R 排行榜（日榜、周榜、总榜）。日榜及周榜统一以北京时间划分日期。

- 每日挑战每日只有一次开场机会，同日重复提交按首次有效成绩处理。
- 账号登录、每日题面与排行榜依赖在线认证服务；纯离线本地模式下这两个功能不可用，其他回放、模拟交易与 PF 考试可正常使用。

## PF 考试

从控制台的 **PF 考试**或交易台的 **PF** 按钮进入。可从随机交易日、指定区间或当前回放位置开始练习。当前支持 ES、NQ、GC 的标准与 Micro 规格。

考试以 50,000 美元模拟账户起步，按本地规则核算盈利目标、一致性、追踪回撤和合约手数上限。离开考试页面后可从已保存的进度继续，也可查看已完成的成绩。

## 交易台与复盘

| 功能 | 当前用法 |
| --- | --- |
| 回放 | 逐根前进或回退，支持 0.25×–16×。使用 `Space` 播放或暂停，`←` / `→` 单步，`R` 回起点。加载行情时显示 Vela 风格加载动画。 |
| 图表与绘图 | 标签页支持 1–4 格布局。各格可查看不同周期，侧图可选不同品种。Vela 原生绘图工具栏支持趋势线等绘图，`Esc` 可取消当前绘制或关闭面板。 |
| 指标 | 指标库按 Vela 应用风格分类：Vela 原生指标（趋势与均线、摆动震荡、波动与通道、成交量与资金流、结构与关键位）共 107 个，另有 LuxAlgo SMC / ICT Concepts / ICT Unicorn Model、本地扩展指标和 Pine 自编指标。原生指标支持参数设置、收藏与组合模板。 |
| 模拟交易 | 支持市价单、限价单、止损单、止损限价单和括号单。所有开仓单均须填写有效的止损价，可在图上确认下单时补填。 |
| 场次与统计 | 控制台首页直接汇总最近回测、累计净盈亏、权益曲线和全部回测会话；场次入口已从回放 K 线顶栏移到控制台。 |
| 复盘报告 | 查看成交明细、权益曲线、交易日历和 MAE/MFE，以及 Journal Core 成交损益对账结果。报告页可保存备注、删除单场记录、导出 JSON 或 CSV，以及打印或另存 PDF。PF 图表的**考试统计**可查看本场考试的实时报告。 |
| 迁移 | 在控制台的**数据**页导出配置 JSON 和行情 `.ttdata`。配置包含场次和截图索引，截图原图需要单独保留。 |

Pine 编辑器还有独立的**策略回测**入口，可以按历史区间运行 `strategy()` 并保存比较结果。支持 ES、NQ、GC 标准及 Micro 合约规格、跨品种及多周期（含周线、月线和嵌套请求）行情、分钟及真实 Tick 精细撮合，以及与手动考试共享规则的 PF 50K 模拟。新存档保留源码、运行配置、引擎版本、行情档案和逐笔成交。

控制台的**课程 / 知识库**页面提供本地结构化课程阅读器，支持 Markdown 课程、PDF 提取图表、搜索、学习进度、书签和相关指标。内置课程提供中英文版本，包括根据 *Trading Hub 3.0 — Identify Liquidity or Become Liquidity* 重新整理的 SMC 课程（结构、流动性、订单块、FVG、POI、多周期入场与风险管理），以及根据 Inner Circle Trader 网站教程整理的 ICT 课程（市场结构、Two Candle CRT 与 Candle Range Theory）。

**因子实验室**页面使用本地行情自动搜索因子公式：支持 12 个技术特征与 12 个 StackVM 算子、随机/遗传搜索、训练集/验证集切分、手续费与滑点、最大回撤和交易次数过滤、排行榜、权益曲线与历史实验，并可将候选公式一键转成 Pine `strategy()` 进入现有策略回测。全程本地运行，不依赖外网或 PyTorch。

原生图表预览提供本地行情、图表与基础回放。下单、PF 考试和场次管理使用交易台。 [打开原生图表预览](http://127.0.0.1:8733/app/native-workspace.html)

## 当前限制

- 随机起点落在休市后的首根 K 线时，普通跳转偶尔只显示一根 K 线。
- 1m 长区间策略回测最多 1,200 万根，以连续策略状态执行，长区间变量历史保留 65,536 根。实测 ES 2007–2026 年 6,926,401 根可完成。真实 Tick 撮合需要自行导入同源的逐笔 CSV，支持 1h 及以下周期；缺失或 OHLC 不一致时中止。显式使用 `barmerge.lookahead_on` 时需要核对是否引用未来数据。
- 行情覆盖范围和成交量指标取决于实际导入的 ES、NQ、GC 文件。

## 开发与自检

从源码启动可直接使用仓库里的 bundle。修改依赖或重建 bundle 时安装 Node.js 依赖。下面的命令覆盖基础逻辑、引用检查、期货计算和 Journal 对账。

```powershell
npm ci
npm run test:unit
node tools/check_refs.mjs
node --test tools/test_i18n.mjs tools/test_course.mjs
node --test tools/test_futures_backtest.mjs tools/test_report_journal.mjs tools/test_prop_firm_controller.mjs
python -m unittest tools/test_serve_download_phase.py
```

浏览器流程自检需要 Chrome 和 Python 的 `websockets` 包。

```powershell
python tools/test_prop_firm_store_browser.py --app
python tools/test_prop_firm_store_browser.py --dashboard
python tools/test_prop_firm_store_browser.py --audit-period
python tools/test_native_workspace_browser.py --ui
```

图表、UI、独立预览和 Journal bundle 的构建入口见 [package.json](package.json)。Windows 打包环境和脚本见 [packaging/build.sh](packaging/build.sh) 与 [安装包发布记录](docs/RELEASES.md)。

## 文档与许可

- 操作步骤、数据格式和迁移说明见 [使用手册](docs/MANUAL.md)。部分旧版界面截图与运行时说明作为历史资料保留。
- Vela 与 Pine 迁移期间的兼容性记录见 [Vela 迁移记录](docs/VELA-REMAINING.md) 和 [Pine 移植记录](docs/PINE-LUXALGO-PORT.md)。
- 项目代码采用 Apache 2.0 许可。第三方组件和示例脚本附带各自的许可与署名。 [LICENSE](LICENSE) · [NOTICE](NOTICE.md) · [Vela NOTICE](Vela-NOTICE.txt)

## 社区与贡献

- 贡献指南与开发测试说明：[CONTRIBUTING.md](CONTRIBUTING.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 安全漏洞报告流程：[SECURITY.md](SECURITY.md)
- 无障碍声明与反馈方式：[ACCESSIBILITY.md](ACCESSIBILITY.md)
- 问题反馈与功能建议：使用仓库的 GitHub Issue 模板
