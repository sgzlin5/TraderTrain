# Two Candle CRT：两根 K 线完成扫流动性并扩张

> 对应原教程：[Two Candle CRT – How the Aggressive Candle Range Theory Model Works](https://innercircletrader.net/tutorials/two-candle-crt/)（Inner Circle Trader）

## 核心概念

Candle Range Theory（CRT）是一个围绕“区间—流动性—交付”展开的价格行为框架：市场先形成一个区间，与区间周围的流动性互动，然后把价格交付到某个明确的目标。

**Two Candle CRT** 是 CRT 中更激进的版本。经典 CRT 通常需要三根 K 线完成整个过程，而 Two Candle CRT 只用两根 K 线就完成区间操纵与扩张：

- **第一根 K 线**：建立区间。
- **第二根 K 线**：先从区间一侧取走流动性，然后向对手方的流动性吸引点（Draw on Liquidity）激进扩张。

![Two Candle CRT 封面](courses/ict/market-structure-crt/assets/02-two-candle-crt.jpg)

## 什么是 Two Candle CRT

Two Candle CRT 是 Candle Range Theory 的一种变体，完整的价格交付过程只跨越两根 K 线：

1. 第一根 K 线建立区间。
2. 第二根 K 线从第一根 K 线区间的一侧取走流动性。
3. 随后反转或改变方向。
4. 朝 Draw on Liquidity 激进扩张。
5. 有可能在同一根第二 K 线内就到达目标。

在 Two Candle CRT 中，第二根 K 线同时承担了“清洗（Purge）”和“扩张（Expansion）”两个任务。这使模型更快、更激进，也更难交易。

![Two Candle CRT 结构示意](courses/ict/market-structure-crt/assets/02-two-candle-crt-overview.jpg)

## 与经典 CRT 的区别

Two Candle CRT 讲的是同一个故事，只是节奏更快：

- **经典 CRT**：第 1 根 K 线建立区间，第 2 根 K 线清洗流动性，第 3 根 K 线向真实方向扩张。
- **Two Candle CRT**：第 1 根 K 线仍然建立区间，但第 2 根 K 线同时完成清洗和扩张。

差别看似很小，却改变了交易方式：

- 经典 CRT 通常有更多时间观察形态如何发展。
- Two Candle CRT 的行情可能在极短时间内完成，第二根 K 线可能在收盘前就扫掉区间一侧并直接走向对手方流动性。
- 模型更激进，对时机和执行的要求更高。

![经典 CRT 与 Two Candle CRT 对比](courses/ict/market-structure-crt/assets/02-classic-vs-two-candle.jpg)

## 模型的两根 K 线

### 第一根：区间 K 线（Range Candle）

第一根 K 线与经典 CRT 中的角色相同：建立区间边界。需要标记：

- 第一根 K 线的**高点**
- 第一根 K 线的**低点**

这两个位置就是两条重要的流动性边界：高点上方可能存在买方流动性，低点下方可能存在卖方流动性。此时你还不知道价格会先取哪一侧。

第一根 K 线只是创造流动性事件发生的环境。不要脱离位置、流动性、市场结构和时间随意挑 K 线，否则会找到无数看似成立、实际没有价值的 CRT 形态。更应该先问：**为什么这一根 K 线重要？**

### 第二根：扫荡与扩张 K 线（Sweep and Expansion Candle）

第二根 K 线是 Two Candle CRT 的独特之处：

- 价格先突破第一根 K 线的一侧。
- 看涨结构通常取第一根 K 线的**低点**。
- 看跌结构通常取第一根 K 线的**高点**。
- 但价格不会停在那里等待下一根 K 线，而是直接向对手方的 Draw on Liquidity 激进扩张。

所以第二根 K 线包含两个阶段：**操纵（Manipulation）**和**派发（Distribution）**。前半段取走流动性，后半段把价格送往目标。形态上可能表现为一根带有明显单侧影线、实体朝相反方向运行的大 K 线。

![扫荡与扩张](courses/ict/market-structure-crt/assets/02-sweep-expansion.jpg)

## 看涨 Two Candle CRT

看涨 Two Candle CRT 的发展过程是：第二根 K 线先取走第一根 K 线低点下方的卖方流动性，然后向上激进扩张，走向 Draw on Liquidity。

### 第 1 步：识别区间

从第一根 K 线开始，标记它的高点和低点。低点是可能被目标化的卖方流动性，高点是潜在的对手方流动性目标。

### 第 2 步：等待卖方流动性扫荡

第二根 K 线跌破第一根 K 线的低点，取走卖方流动性。此时结构开始具备看涨潜力，但只有扫荡还不够，还要观察价格是否真正拒绝低价并开始向上交付。

### 第 3 步：寻找激进扩张

取走低点之后，观察是否出现快速上涨，并造成向上的市场结构转变（MSS）或交割状态改变（CISD）。第二根 K 线本身就会向区间另一侧扩张，而不是等待第三根 K 线。

### 第 4 步：识别 Draw on Liquidity

第一根 K 线区间的对手方一侧是重要目标：如果第二根 K 线扫掉了低点，第一根 K 线高点可以成为直接目标。但真正的 Draw on Liquidity 不一定是第一根 K 线高点，也可能是：

- 前一日高点（PDH）
- 前一个交易时段高点
- 相对等高点（Equal Highs）
- 主要摆动高点
- 更高周期流动性
- 外部区间流动性（External Range Liquidity）

![看涨 Two Candle CRT](courses/ict/market-structure-crt/assets/02-bullish-two-candle.jpg)

## 看跌 Two Candle CRT

看跌模型完全相反：第二根 K 线先取走第一根 K 线高点上方买方流动性，然后向下激进扩张。

### 第 1 步：识别区间

标记第一根 K 线的高点和低点。高点成为潜在的买方流动性池，低点成为对手方目标。

### 第 2 步：等待买方流动性扫荡

第二根 K 线突破第一根 K 线高点，取走买方流动性。此时市场已经完成模型的操纵阶段。

### 第 3 步：寻找激进看跌扩张

取走高点之后，价格迅速反转下跌。第二根 K 线本身就开始向对手方流动性交付，而不是等待下一根 K 线。

### 第 4 步：识别 Draw on Liquidity

第一根 K 线的低点可以作为直接目标，但同样要观察更大的市场背景：真正的目标可能是区间下方更大的外部流动性池。

![看跌 Two Candle CRT](courses/ict/market-structure-crt/assets/02-bearish-two-candle.jpg)

## 止损放置

止损应该基于“CRT 逻辑在哪里失效”，而不是为了凑一个好看的盈亏比：

- **看涨 Two Candle CRT**：扫荡低点是重要参考。如果价格扫低后激进上涨，之后又跌回相关低点，可能说明看涨反转逻辑已经失败。
- **看跌 Two Candle CRT**：扫荡高点是对应的参考位。
- 具体止损还要结合执行周期和结构。
- 不要为了追求某个风险回报比，把止损硬塞在几个点之外。先确定失效位，再根据止损计算仓位。

## 常见问题

- **Two Candle CRT 和经典 CRT 最大的区别是什么？** 经典 CRT 由第三根 K 线完成扩张；Two Candle CRT 由第二根 K 线同时完成清洗和扩张。
- **第二根 K 线一定要收在区间内吗？** 模型的看涨逻辑要求先扫低点，再出现拒绝与向上扩张；实际交易中要结合收盘位置、MSS / CISD 和 Draw on Liquidity 综合判断。
- **目标只能是第一根 K 线的高点或低点吗？** 不是。第一根 K 线的对手方是直接目标，真正的 Draw on Liquidity 可能来自前日高低点、时段高低点、等高点、主要摆动点或更高周期流动性。
- **为什么说它更危险？** 因为行情可能在第二根 K 线内快速完成，追价或没有计划地入场很容易被反向波动吞没。

> **检查清单**
> - [ ] 第一根 K 线的区间高点和低点是否清晰标记？
> - [ ] 这个区间是否位于有意义的位置，而不是随机 K 线？
> - [ ] 第二根 K 线是否先扫掉了区间一侧的流动性？
> - [ ] 扫荡后是否出现真正的拒绝和激进扩张？
> - [ ] 是否出现 MSS 或 CISD 确认？
> - [ ] 真正的 Draw on Liquidity 在哪里？
> - [ ] 止损是否放在逻辑失效位，而不是为了凑盈亏比？

## 最终思考

Two Candle CRT 是经典 CRT 的激进版本，结构很简单：

- 第一根 K 线建立区间。
- 第二根 K 线取走流动性，并把价格交付向 Draw on Liquidity。
- 最关键的特征是：扩张不会等待第三根 K 线。

在波动放大、主要市场开盘或重大催化事件期间，Two Candle CRT 可能特别有效；但同样的速度也让它对追价和没有计划的交易者非常危险。不要死记两根 K 线的形状，而要理解背后的故事：

- 区间在哪里形成？
- 哪一侧流动性被设计出来？
- 哪一侧被扫掉？
- 价格正在被吸引向哪里？
- 扫荡是否带来了真正的拒绝和扩张？

能回答这些问题，Two Candle CRT 就不再只是 K 线形态，而是一个理解价格如何在流动性池之间快速移动的框架。

## 课程来源

本课根据 Inner Circle Trader 网站的 [Two Candle CRT – How the Aggressive Candle Range Theory Model Works](https://innercircletrader.net/tutorials/two-candle-crt/) 重新整理为中文，配图来自原教程页面。内容仅用于交易教育与本地回测练习，不构成投资建议。
