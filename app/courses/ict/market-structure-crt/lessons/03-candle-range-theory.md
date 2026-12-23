# Candle Range Theory（CRT）：区间、扫荡与交付

> 对应原教程：[Candle Range Theory Explained — CRT Trading Strategy](https://innercircletrader.net/tutorials/candle-range-theory-crt/)（Inner Circle Trader）

## 核心概念

Candle Range Theory（CRT）把高周期的**一根 K 线**映射成低周期上的一个区间，并利用价格对这个区间的流动性扫荡作为交易触发。

需要先说明：CRT 并不是 ICT 原创的概念，而是从 ICT 的**流动性扫荡（Liquidity Sweep）**、**Power of 3**以及**交易时段高低点流动性**等概念中衍生出来的模型。

![Candle Range Theory 封面](courses/ict/market-structure-crt/assets/03-crt-cover.jpg)

## 什么是 Candle Range

在理解 Candle Range Theory 之前，先要理解 K 线：

- 高周期上的每一根 K 线，在低周期上都对应着一段价格区间。
- 这根 K 线的**高点**就是低周期区间的最高点，称为 **CRT-High**。
- 这根 K 线的**低点**就是低周期区间的最低点，称为 **CRT-Low**。

ICT 本人在早期教学中就讲过这个原则：高周期的一根 K 线，在低周期上是一整段价格行为。

![H4 K 线定义的 CRT 区间](courses/ict/market-structure-crt/assets/03-crt-h4.jpg)

![同一根 H4 K 线在 15 分钟图上的内部走势](courses/ict/market-structure-crt/assets/03-crt-15m.jpg)

## 什么是 Candle Range Theory

CRT 的核心逻辑是：**先扫荡前一根 K 线区间的流动性，再向下一处流动性运行。**

- 如果价格取走了前一根 K 线低点的流动性，就可以预期价格向该 K 线区间的高点运行。
- 如果价格取走了前一根 K 线高点的流动性，就可以预期价格向该 K 线区间的低点运行。

这一个简单机制——**扫掉区间一侧，然后交付到另一侧**——就是整个 CRT 模型。

## 看涨 CRT 模型

当价格在高周期上到达一个关键支撑位时，可以寻找看涨 CRT：

1. 标记在支撑位收盘的那根 K 线的高点和低点。
2. 等待下一根 K 线向下取走前一根 K 线的低点，并且收盘回到该低点上方。
3. 再等待一根 K 线收盘突破“取走低点的那根 K 线”的高点；或者在低周期等待 ICT 的**市场结构转变（MSS）**，然后在回测时买入。

整个过程可能只用三根 K 线完成，但价格在扫低之后也可能先盘整，所以形态有时会超过三根 K 线。

![看涨 CRT 模型：2 小时图](courses/ict/market-structure-crt/assets/03-crt-bullish-2h.jpg)

![看涨 CRT 入场：5 分钟图上的 MSS 确认与回测](courses/ict/market-structure-crt/assets/03-crt-bullish-5m.jpg)

**止损与目标：**

- 止损放在取走流动性的那根 K 线低点下方，或 MSS 低点下方。
- 止盈目标看向 CRT-High，或上方下一处流动性。

## 看跌 CRT 模型

当价格在高周期上到达一个关键阻力位时，可以寻找看跌 CRT：

1. 标记在阻力位收盘的那根 K 线的高点和低点。
2. 等待下一根 K 线向上取走前一根 K 线的高点，并且收盘回到该高点下方。
3. 再等待下一根 K 线收盘跌破“取走高点的 K 线”的低点；或者在低周期等待 MSS，然后在回测时做空。

整个过程同样可能在三根 K 线内完成，但价格在扫高之后也可能先盘整，所以形态可能超过三根 K 线。

![看跌 CRT 模型：4 小时图](courses/ict/market-structure-crt/assets/03-crt-bearish-4h.jpg)

![看跌 CRT 入场：5 分钟图上的 MSS 确认与回测](courses/ict/market-structure-crt/assets/03-crt-bearish-5m.jpg)

**止损与目标：**

- 止损放在取走流动性的那根 K 线高点上方，或 MSS 高点上方。
- 止盈目标看向 CRT-Low，或下方下一处流动性。

## CRT 交易流程

1. **锚定高周期**：找到刚在关键支撑或阻力位收盘的 H4、H1 或日线 K 线。
2. **标记 CRT-High 与 CRT-Low**：这根锚定 K 线的高点和低点定义了整个区间。
3. **等待扫荡**：下一根 K 线必须取走 CRT-High（看跌）或 CRT-Low（看涨）。
4. **确认收盘**：执行扫荡的 K 线必须收盘回到区间内——看涨收在 CRT-Low 上方，看跌收在 CRT-High 下方。
5. **切到低周期**：转到 15 分钟或 5 分钟图寻找入场触发。
6. **等待 MSS**：低周期的市场结构转变确认交付方向发生改变。
7. **回测入场**：在 MSS 回测时入场，通常回测到位移留下的 FVG 或订单块。
8. **设置止损**：看涨放在扫流动性 K 线低点下方，看跌放在其高点上方，或者放在 MSS 摆动点之外。
9. **止盈**：目标看向区间对手方——看涨看 CRT-High，看跌看 CRT-Low；强趋势中可延伸到下一个外部流动性池。

## 高胜率 CRT 环境

高概率的 CRT 形态通常出现在 ICT Kill Zone 或交易时段扫荡期间：

- 锚定区间的高周期 K 线如果在**伦敦**或**纽约早盘（NY-AM）Kill Zone**内收盘，扫荡后往往有更强的位移。
- CRT-High / CRT-Low 如果同时与前一时段高低点、前一日高低点重合，就多了一层 confluence。

## 适合的品种与周期

CRT 适用于所有使用 ICT 方法的市场：主要外汇对、指数和贵金属。

- 常见交易品种：GBP/USD、EUR/USD、NQ（纳斯达克期货）、ES（标普 500 期货）、XAU/USD。
- 模型不依赖单一周期，但在日线、H4、H1 上形成的 CRT 区间通常最干净。
- 5 分钟和 15 分钟主要用于入场触发与 MSS 确认。
- 在美国期货市场，NQ 和 ES 没有做空限制，适合按 FIFO / 无对冲规则交易；不少交易者会用日线做波段 CRT，或在纽约早盘宏观窗口用 H1 CRT。

## ICT Power of 3 与 CRT

Candle Range Theory 本质上就是 ICT **Power of 3（PO3）**的应用：

- **积累（Accumulate）**：价格在区间内积累。
- **操纵（Manipulate）**：价格向一个方向移动，取走短期流动性（扫 CRT-High 或 CRT-Low）。
- **派发（Distribute）**：价格向相反方向移动，交付到区间另一侧。

CRT-High / CRT-Low 经常与 ICT 的前一日高低点（PDH / PDL）或前一时段高低点重合，这也是为什么 CRT 形态常常被高周期 PD Array 提前给出线索。

## 常见错误

- **在区间中间交易 CRT**：模型只在锚定 K 线收盘于有意义的支撑或阻力时有效，不是在任何位置都成立。
- **跳过收盘确认**：扫荡 K 线必须收盘回到区间内；只刺穿水平位却没有收回，通常只是延续，不是 CRT。
- **没有 MSS 就入场**：低周期 MSS 是触发条件；只凭扫荡就进场属于抢跑。
- **止损太紧**：止损刚好放在 MSS 摆动点上，很容易被影线扫掉；需要留一点缓冲。
- **只盯 CRT-High / CRT-Low**：区间对手方只是第一目标，强趋势中下一个外部流动性池往往质量更高。
- **忽略 Kill Zone**：伦敦、纽约早盘或亚洲区间扫荡窗口之外的 CRT，交付可靠性通常较低。

## 常见问题

| 问题 | 简要回答 |
| --- | --- |
| 什么是 Candle Range Theory？ | 用高周期 K 线的高低点定义低周期区间，扫荡区间一侧后向另一侧交付。 |
| CRT 是 ICT 原创概念吗？ | 不是，它衍生自流动性扫荡、Power of 3 和时段高低点流动性。 |
| CRT-High 和 CRT-Low 是什么？ | 锚定高周期 K 线的高点与低点，是低周期区间的两个边界。 |
| 一次 CRT 需要几根 K 线？ | 经典 CRT 可能三根完成，但扫荡后可能盘整，因此也可能超过三根。 |
| 止损放在哪里？ | 看涨放在扫流动性 K 线低点或 MSS 低点下方；看跌放在其高点或 MSS 高点上方。 |
| 止盈放在哪里？ | 第一目标是对手方 CRT-High / CRT-Low，第二目标是下一个外部流动性池。 |
| 哪个周期最好？ | 日线、H4、H1 产生最干净的区间；5 分钟和 15 分钟用于 MSS 与入场。 |
| 新手可以交易 CRT 吗？ | 可以，但必须同时满足三个条件：高周期关键位收盘、区间一侧被扫、低周期 MSS 确认。 |

> **检查清单**
> - [ ] 锚定 K 线是否收盘在关键支撑或阻力？
> - [ ] CRT-High / CRT-Low 是否清晰标记？
> - [ ] 是否有一侧流动性被扫荡，并且收盘回到区间内？
> - [ ] 是否出现低周期 MSS 或回测到 FVG / 订单块？
> - [ ] 止损是否放在扫流动性 K 线或 MSS 摆动点之外？
> - [ ] 第一目标是否指向区间对手方，第二目标是否指向外部流动性？
> - [ ] 是否处于合适的 Kill Zone 或交易时段？

## 课程来源

本课根据 Inner Circle Trader 网站的 [Candle Range Theory Explained — CRT Trading Strategy](https://innercircletrader.net/tutorials/candle-range-theory-crt/) 重新整理为中文，配图来自原教程页面。内容仅用于交易教育与本地回测练习，不构成投资建议。
