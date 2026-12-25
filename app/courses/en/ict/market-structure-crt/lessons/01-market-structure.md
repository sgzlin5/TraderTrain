# Market Structure Overview: Trend, Swing Points and Structure

> Original tutorial: [Market Structure Playlist](https://innercircletrader.net/market-structure/) (Inner Circle Trader)

## Introduction

Market structure is the backbone of the ICT approach. It is built from **swing highs**, **swing lows**, **breaks of structure (BOS / CHoCH)** and **inducement**, describing whether the market is trending or ranging and, if trending, in which direction.

Once you can read market structure cleanly, concepts such as BOS, CHoCH, MSS, OTE and order blocks have a reliable reference frame. This lesson follows the original site's Market Structure playlist in learning order.

## What Is Market Structure?

Market structure is what price actually does: the relationship between swing highs, swing lows, breaks and inducement. It answers two questions:

- Is the market currently **trending** or **ranging**?
- If it is trending, is it **bullish** or **bearish**?

Structure helps both with trend continuation and with spotting potential reversals. It does not guarantee direction by itself, but it tells you whether conditions are suitable for trading and which side to prefer.

## Three Types of Market Structure

### 1. Bullish Structure

Price makes **higher highs (HH)** and **higher lows (HL)**. When price breaks above the previous swing high, a bullish **BOS (Break of Structure)** forms.

As long as the previous higher low holds, the bullish trend is assumed to continue and may break the prior high again. In practice, look for buys, especially after a BOS when price pulls back, takes inducement and gives confirmation.

![Bullish market structure](courses/ict/market-structure-crt/assets/01-bullish-market-structure.jpg)

### 2. Bearish Structure

Price makes **lower highs (LH)** and **lower lows (LL)**. When price breaks below the previous swing low, a bearish BOS forms.

As long as the previous lower high holds, the bearish trend is assumed to continue and may break the prior low again. In practice, look for sells, especially after a BOS when price retraces, takes inducement and gives confirmation.

![Bearish market structure](courses/ict/market-structure-crt/assets/01-bearish-market-structure.jpg)

### 3. Sideways Structure

Price moves horizontally inside a relatively narrow range between a swing high and swing low, with no clear direction.

Sideways markets suit range trading on lower timeframes, or waiting for a BOS before trading directionally. Do not apply trend-continuation BOS logic inside a tight range; false breakouts can repeatedly stop you out.

![Sideways market structure](courses/ict/market-structure-crt/assets/01-sideways-market-structure.jpg)

## Structural Hierarchy: STH / ITH / LTH

ICT reads multiple levels of market structure at once:

| Abbreviation | Meaning | Description |
| --- | --- | --- |
| STH | Short Term High | A short-term high with a lower high on each side |
| ITH | Intermediate Term High | An intermediate high between two short-term highs |
| LTH | Long Term High | A long-term high with lower intermediate highs on both sides |
| STL | Short Term Low | A short-term low |
| ITL | Intermediate Term Low | An intermediate-term low |
| LTL | Long Term Low | A long-term low |

Lows use the same logic. Reading STH / ITH / LTH together separates real structural changes from noise in small wicks. High-probability breaks usually come from ITH / ITL levels rather than every short-term high or low.

## Multi-Timeframe and Top-Down Analysis

Market structure exists on every timeframe, but timeframes can disagree: while the higher timeframe is bullish, a lower timeframe may be in a bearish pullback waiting for buyers to return.

- **Higher timeframe** (daily, 4-hour): more volume and participants, more reliable structure; use it to set direction and key levels.
- **Middle timeframe** (1-hour): observe structure evolution and major BOS / CHoCH events.
- **Lower timeframe** (15-minute, 5-minute): wait for entry triggers and confirmation.

Start with the higher-timeframe context, then align downward step by step instead of watching only one timeframe.

## Core Structural Events

### BOS: Break of Structure

BOS signals trend continuation: after **taking inducement**, price closes beyond the previous swing high (bullish) or swing low (bearish).

- Wait for a candle **close** beyond the prior high or low.
- A wick-only sweep without a close is usually a liquidity sweep / stop hunt, not a valid BOS.
- After BOS, mark the **inducement** inside the leg, wait for price to pull back and take it, then look for MSS or order-block confirmation on a lower timeframe.
- Place the stop beyond the swept inducement extreme with a small buffer; target the next draw on liquidity.

### CHoCH: Change of Character

CHoCH is the first sign of a possible reversal:

- In a bullish trend, price breaks below the most recent **higher low (HL)**, creating a bearish CHoCH.
- In a bearish trend, price breaks above the most recent **lower high (LH)**, creating a bullish CHoCH.
- Like BOS, CHoCH needs a candle close; a wick-only break is not enough.

### MSS: Market Structure Shift

MSS is an earlier reversal signal in ICT: after a liquidity sweep, price breaks a swing high or low with **displacement**. It is usually faster than CHoCH and often comes with imbalance / FVG.

- **BOS**: trend continuation.
- **CHoCH**: first sign of a trend reversal.
- **MSS**: early reversal confirmation with displacement, often used as a lower-timeframe entry trigger.

## Valid HH / HL and LH / LL Conditions

Not every apparent high or low is a structural point:

- **Higher high (HH)**: take inducement first, then confirm with a break above the prior high.
- **Higher low (HL)**: take inducement first, then break above the prior high to confirm structure.
- **Lower low (LL)**: take inducement first, then confirm with a break below the prior low.
- **Lower high (LH)**: take inducement first, then break below the prior low to confirm structure.

A break without an inducement sweep is only a minor structural change (Minor BOS); re-mark inducement and keep the original structure in mind.

## Valid Pullback and Inducement After BOS

After BOS, price usually retraces. The first valid pullback within that leg is the inducement (IDM):

1. Mark the main swing high and swing low.
2. Wait for BOS to confirm continuation.
3. Mark the first pullback extreme inside the BOS leg as inducement.
4. Wait for price to retrace and take the inducement.
5. Drop to a lower timeframe and wait for MSS or order-block confirmation before entering.
6. Put the stop beyond the inducement extreme and target the next liquidity pool.

## Market Structure Trading Process

1. **Set higher-timeframe context**: bullish, bearish or ranging on daily and 4-hour charts.
2. **Mark structural extremes**: identify the latest HTF ITH / ITL.
3. **Wait for BOS**: bulls wait for a close above the prior high; bears wait for a close below the prior low.
4. **Mark inducement inside the BOS leg**: find the first valid pullback.
5. **Wait for price to take inducement**: bulls wait for a break below the inducement low; bears wait for a break above the inducement high.
6. **Drop to a lower timeframe**: use 5-minute or 15-minute charts to look for an entry trigger.
7. **Wait for LTF MSS**: a clean shift in the main trend direction at the swept inducement.
8. **Enter on the MSS retest**: retracement into the post-sweep PD Array.
9. **Set the stop**: beyond the swept inducement extreme with a small buffer.
10. **Set the target**: the next draw on liquidity, such as prior high/low, equal highs or a higher-timeframe FVG.

## Common Mistakes

- **Watching only one timeframe**: a 15-minute structure can easily mislead when it conflicts with the daily.
- **Treating every wick as a break**: both BOS and CHoCH require a close.
- **Confusing BOS with CHoCH**: BOS continues a trend; CHoCH signals reversal.
- **Trading every higher high or lower low**: filter with STH / ITH / LTH and focus on key levels.
- **Using trend logic in a range**: ranges need range tactics, not BOS continuation.
- **Skipping inducement**: chasing the BOS without waiting for inducement to be swept often leads to repeated stop-outs.

> **Checklist**
> - [ ] Is the higher-timeframe direction clear?
> - [ ] Is the market trending or ranging?
> - [ ] Do BOS / CHoCH have candle-close confirmation?
> - [ ] Is the inducement inside the BOS leg marked?
> - [ ] Has price already taken the inducement?
> - [ ] Is there LTF MSS or order-block confirmation?
> - [ ] Is the stop beyond invalidation and the target at the next liquidity?

## Course Source

This English edition is reorganized from Inner Circle Trader's [Market Structure Playlist](https://innercircletrader.net/market-structure/) and related articles; images are from the original tutorial pages. Content is for trading education and local backtesting practice only and is not investment advice.
