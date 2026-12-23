# 入场类型：Flip、CHoCH、单 K 线缓解与 Ping Pong

> 对应原手册：p27–p34

## 总原则

原手册强调：无论使用哪种入场模块，**都必须先有 Inducement（IDM）或流动性扫荡**。即使使用 Flip 或 CHoCH，也不能跳过流动性确认。

## CHoCH 入场

### CHoCH with IDM

- HTF 触及 POI 后，切换到 LTF。
- 等待 CHoCH 后，市场再取走 IDM，然后回到 POI / 订单块入场。
- 没有 IDM 和流动性扫荡时，不要直接卖出/买入。

### CHoCH without IDM

- 价格直接突破前低/前高形成 CHoCH。
- 在 LTF 入场阶段，影线也可以视为有效 CHoCH。
- 但仍需要结合 POI 和流动性背景，不是所有直接突破都值得交易。

## Flip Entry

Flip 指需求/供应角色发生转换：

- **D2S（Demand to Supply）**：需求区被跌破后，原来的需求区变成供应区。
- **S2D（Supply to Demand）**：供应区被突破后，原来的供应区变成需求区。

流程：

1. HTF 触及 POI，切换到 LTF。
2. 价格没有直接突破，而是在 OB 上给出反应。
3. 如果反应失败，形成新的供应/需求区（Flip）。
4. 等待 IDM / 流动性扫荡后，再按 LTF 确认入场。

![Flip Entry 示例](courses/smc/trading-hub-3/assets/09-flip-entry.jpg)

## 单 K 线缓解（Single Candle Mitigation）

- 价格取走前一根 K 线的高点或低点。
- 当前 K 线收盘方向明确，并且位于 POI 附近。
- 下一根 K 线开盘时入场，作为单 K 线订单块。
- 如果主要结构已经突破，原来的缓解点可能失效，需要等待新结构。

![单 K 线缓解示例](courses/smc/trading-hub-3/assets/09-single-candle.jpg)

## Ping Pong Entries

Ping Pong 指同时交易主要和次要两个方向。

- 先识别结构和 POI。
- 结构看跌时：
  - 在需求区或前低扫荡后做短期买入
  - 在供应区或 Session 高点扫荡后，等待 LTF 确认做空
- 结构看涨时反向处理。
- 如果不擅长双向交易，不要强迫自己使用 Ping Pong；原手册也建议专注自己更有优势的一侧。

## 常见误区

- 没有 IDM / 流动性扫荡就入场。
- 在主要结构已经突破后，还继续使用旧 POI。
- 把 Ping Pong 当成高频双向交易。
- 单 K 线缓解不结合 POI 和结构使用。

> **检查清单**
> - [ ] 是否有 IDM 或流动性扫荡？
> - [ ] 使用的是 CHoCH、Flip、单 K 线缓解还是 Ping Pong？
> - [ ] LTF 是否给出确认？
> - [ ] 主要结构是否已经改变？
