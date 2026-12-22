TraderTrain — third-party notices
=================================

仓库根目录的 Apache License 2.0 适用于本项目自行编写的代码；以下第三方
组件与 Pine 脚本保留各自的许可，不因位于本仓库而改用 Apache-2.0。

1. LuxAlgo Vela 核心（app/vendor/vela/vela.bundle.js 中的图表核心）
   Apache License 2.0 — https://github.com/LuxAlgo/Vela/blob/main/LICENSE
   Vela-NOTICE.txt 是上游 NOTICE 的原样副本；图表页面须保留 Vela 可见署名。
   exe 启动后许可证资料可在用户数据目录的 licenses/ 下查阅。

2. Vela-PineTS 与 PineTS（上述 bundle 的 Pine 引擎及 app/vendor/pinets.min.browser.es.js、app/vendor/pinets.backtest.bundle.js）
   GNU AGPL-3.0-only — https://github.com/LuxAlgo/Vela-pinets/blob/main/LICENSE
   PineTS 源码及许可：https://github.com/LuxAlgo/PineTS
   本仓库分发浏览器端运行时；再分发或网络提供服务时，应核对并履行 AGPL 对应义务。
   app/vendor/pinets.LICENSE 保留了 PineTS 的许可文本。
   策略回测 bundle 由 tools/build_pinets_backtest.mjs 从 PineTS 0.13.1 源码映射重建，撮合扩展源码位于该构建脚本和 app/src/pineBacktestBroker.js。

3. LuxAlgo 公开 Pine 指标源码（与本项目自有代码分开授权）
   CC BY-NC-SA 4.0 — https://creativecommons.org/licenses/by-nc-sa/4.0/
   作者：LuxAlgo。保留脚本原始文件头与署名；除下文标明的兼容性适配外，本项目未修改下列源码。
   - app/fixtures/luxalgo-smart-money-concepts.pine（Smart Money Concepts 原版）
     来源：https://www.luxalgo.com/library/indicator/smart-money-concepts-smc/
   - app/fixtures/luxalgo-structure-trend-dashboard.pine（Structure & Trend Dashboard）
     来源：https://www.luxalgo.com/library/indicator/structure-trend-dashboard/
   - app/fixtures/luxalgo-ict-concepts.pine（ICT Concepts 原版）
     来源：https://www.luxalgo.com/library/indicator/ict-concepts/
   - app/fixtures/luxalgo-ict-unicorn-model.pine（ICT Unicorn Model 原版）
     来源：https://www.luxalgo.com/library/indicator/ict-unicorn-model/
     改动：仅将 UDT 字段历史引用（firstBl.active[1] / TsL[1] 等）改为上一根快照变量，以兼容 Vela/PineTS 运行时；其余逻辑保持原样。
   LuxAlgo 的代码许可说明：https://www.luxalgo.com/library/license/
   非商业自用与商业/付费产品嵌入并非同一授权；商用前需另行取得许可。
   修改脚本时应按原许可标注改动，并遵守相同方式共享条款。

4. 设计参考资料（docs/design/financial-ui-suite/）
   MIT — https://github.com/rgourley/financial-ui-suite
   仅作为设计文档与 CSS 变量取值参考，未参与构建。

5. 行情数据
   仓库不含行情数据（data/bin/ 已在 .gitignore 中排除）。使用者的数据来源与授权自负责。
