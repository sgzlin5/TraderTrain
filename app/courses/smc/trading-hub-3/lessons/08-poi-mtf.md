# POI 识别与多周期分析

> 对应原手册：p23–p26

## 什么是 POI

**POI（Price of Interest / Point of Interest）** 是你可以承担风险、寻找买入或卖出机会的特定价格区域。

原手册中常见的 POI 包括：

- Session High / Low（作为流动性）
- Order Block
- Inducement / 流动性扫荡后的位置
- 单 K 线订单块（Single Candle Order Block）
- 主要 CHoCH 附近的位置

![POI 识别示例](courses/smc/trading-hub-3/assets/08-poi.jpg)

## 高概率 POI

原手册反复强调，高概率 POI 通常具备：

- 已经取走 IDM / 流动性
- 价格回到 Extreme Order Block 或重要 POI
- 有 LTF 确认（如 CHoCH、单 K 线缓解）
- 如果上方/下方还有未缓解的 OB/POI，不能直接把当前位置当成高概率 POI

例如：主要 CHoCH 已经确认后，不要随便把普通回调标成 POI，而要等待 IDM 被取走后再找机会。

## 多周期分析

原手册建议日内交易者使用 **两个时间周期**：

- **HTF**：识别结构、趋势、主要 POI
- **LTF**：等待入场确认

示例：

- 外汇：HTF 用 M15，LTF 用 M1
- 加密货币：HTF 用 H1，LTF 用 M5
- 股票/指数：可以结合 PDH / PDL 或 M5 / M1

![多周期分析示例](courses/smc/trading-hub-3/assets/08-mtf.jpg)

## 常见误区

- 在 HTF POI 上直接进场，不等 LTF 确认。
- 把每个回调都当成 POI。
- 忽略 POI 上方/下方是否还有未缓解订单块。
- 止损放在主要低点/高点以内，容易被扫掉。

> **检查清单**
> - [ ] 这是 HTF 上真正有效的 POI 吗？
> - [ ] IDM / 流动性是否已经被取走？
> - [ ] LTF 是否给出确认？
> - [ ] 止损是否放在主要结构之外？
