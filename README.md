# TraderTrain · Vela

在本地用历史 K 线做手动回测、模拟期货交易和 PF 考试。交易台使用 Vela 图表，支持分屏、原生绘图和 Pine 指标。账户、绘图、成交和考试成绩保存在本机浏览器的 IndexedDB 中。

## 快速开始

Windows 下使用 Python 3 和 Chrome 或 Edge。用下面的命令启动应用。

```powershell
git clone --branch vela https://github.com/sgzlin5/TraderTrain.git
cd TraderTrain
.\start.bat
```

启动脚本在 `127.0.0.1:8733` 运行本地服务，用独立的 `.chrome-profile` 打开控制台。从控制台新建回测或继续已有会话即可进入图表。图表左上角的**返回首页**会回到控制台。[打开控制台](http://127.0.0.1:8733/)

在控制台打开**数据**，导入本地 CSV、ZIP，或按 `data/manifest.json` 的清单导入已放到 `data/bin` 的年分片。仓库随附行情清单和预构建的 Vela bundle，历史行情文件需自行准备。日常使用走本地行情导入，在线下载和实时采集已停用。

只启动服务时，在仓库根目录运行 `python tools/serve.py --port 8733 --root .`。恢复原有数据时，请使用同一个浏览器配置、地址和端口。用普通浏览器窗口打开同一网址时，读取的是该窗口所属配置里的数据。

## 新建回测

1. 在控制台点击**新建回测**，选择已导入的行情，填写回测名称和可选的策略标签。
2. 选择**连续回放**、**固定时段**或**随机交易日**。连续回放从手动选择的分钟 K 线开始。固定时段和随机交易日都从本地行情抽取一个交易日，前者使用自定时段，后者使用纽约时间（ET）09:30–16:00。
3. 设置初始资金。ES、NQ、GC 和作为 GC 价格代理的 XAUUSD 可选择标准或 Micro 合约，并按手设置单边手续费。合约规格在会话创建时确定。
4. 点击**创建并开始**进入交易台。单日回放会在图表顶部显示进度和距收盘时间，到点自动结算，也可以点击**收工结算**提前结束。回测会话有自己的账户和绘图，未结束的会话可恢复保存的回放游标。通过 **02 复盘**查看成交、权益曲线和报告。

## PF 考试

从控制台的 **PF 考试**或交易台的 **PF** 按钮进入。可从随机交易日、指定区间或当前回放位置开始练习。当前支持 ES、NQ、GC 的标准与 Micro 规格。

考试以 50,000 美元模拟账户起步，按本地规则核算盈利目标、一致性、追踪回撤和合约手数上限。离开考试页面后可从已保存的进度继续，也可查看已完成的成绩。使用 XAUUSD 时，K 线仍是黄金现货价格，成交损益按 GC 或 MGC 的规格折算。

## 交易台与复盘

| 功能 | 当前用法 |
| --- | --- |
| 回放 | 逐根前进或回退，支持 0.25×–16×。使用 `Space` 播放或暂停，`←` / `→` 单步，`R` 回起点。 |
| 图表与绘图 | 标签页支持 1–4 格布局。各格可查看不同周期，侧图可选不同品种。Vela 原生绘图工具栏支持趋势线等绘图，`Esc` 可取消当前绘制或关闭面板。 |
| 指标 | 在指标库添加均线、振荡指标、订单流或 LuxAlgo SMC，也可以从 Pine 编辑器添加自编指标。组合模板可保存本地 Pine 脚本和参数。 |
| 模拟交易 | 支持市价单、限价单、止损单、止损限价单和括号单。所有开仓单均须填写有效的止损价，可在图上确认下单时补填。 |
| 报告 | 复盘报告展示成交明细、盈亏与权益曲线，并使用 Journal Core 做成交损益对账。可通过浏览器打印对话框另存 PDF。 |
| 迁移 | 在 **04 数据**导出配置 JSON 和行情 `.ttdata`。配置包含场次和截图索引，截图原图需要单独保留。 |

Pine 编辑器还有独立的**策略回测**入口，可以按历史区间运行 `strategy()` 并保存比较结果。Vela 的图上 Pine 指标和 PineTS Worker 的策略回测是两条执行路径，脚本兼容范围与执行口径各自独立。

原生图表预览提供本地行情、图表与基础回放。下单、PF 考试和场次管理使用交易台。 [打开原生图表预览](http://127.0.0.1:8733/app/native-workspace.html)

## 当前限制

- 随机起点落在休市后的首根 K 线时，普通跳转偶尔只显示一根 K 线。
- Pine 策略回测的周期和期货合约信息仍待校准。依赖 `timeframe.period` 或 `syminfo.pointvalue` 的策略需要核对结果。
- 行情覆盖范围取决于实际导入的文件。XAUUSD 档案如果没有成交量，依赖成交量的指标只能使用可用的替代数据，或留空。

## 开发与自检

从源码启动可直接使用仓库里的 bundle。修改依赖或重建 bundle 时安装 Node.js 依赖。下面的命令覆盖基础逻辑、引用检查、期货计算和 Journal 对账。

```powershell
npm ci
npm run test:unit
node tools/check_refs.mjs
node --test tools/test_futures_backtest.mjs tools/test_report_journal.mjs tools/test_prop_firm_controller.mjs
python -m unittest tools/test_serve_download_phase.py
```

浏览器流程自检需要 Chrome 和 Python 的 `websockets` 包。

```powershell
python tools/test_prop_firm_store_browser.py --app
python tools/test_prop_firm_store_browser.py --audit-period
python tools/test_native_workspace_browser.py --ui
```

图表、UI、独立预览和 Journal bundle 的构建入口见 [package.json](package.json)。Windows 打包环境和脚本见 [packaging/build.sh](packaging/build.sh) 与 [安装包发布记录](docs/RELEASES.md)。

## 文档与许可

- 操作步骤、数据格式和迁移说明见 [使用手册](docs/MANUAL.md)。部分旧版界面截图与运行时说明作为历史资料保留。
- Vela 与 Pine 迁移期间的兼容性记录见 [Vela 迁移记录](docs/VELA-REMAINING.md) 和 [Pine 移植记录](docs/PINE-LUXALGO-PORT.md)。
- 项目代码采用 Apache 2.0 许可。第三方组件和示例脚本附带各自的许可与署名。 [LICENSE](LICENSE) · [NOTICE](NOTICE.md) · [Vela NOTICE](Vela-NOTICE.txt)
