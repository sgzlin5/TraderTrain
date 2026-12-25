# Candle Range Theory (CRT): Range, Sweep and Delivery

> Original tutorial: [Candle Range Theory Explained — CRT Trading Strategy](https://innercircletrader.net/tutorials/candle-range-theory-crt/) (Inner Circle Trader)

## Core Concept

Candle Range Theory (CRT) maps **one higher-timeframe candle** into a range on a lower timeframe and uses a liquidity sweep of that range as the trade trigger.

CRT is not an original ICT concept; it is derived from ICT ideas such as **liquidity sweeps**, **Power of 3** and **session high/low liquidity**.

## What Is a Candle Range?

Before CRT, understand the candle:

- Every higher-timeframe candle corresponds to a full price range on a lower timeframe.
- The candle's **high** is the lower-timeframe range high, called **CRT-High**.
- The candle's **low** is the lower-timeframe range low, called **CRT-Low**.

ICT taught this principle early on: one higher-timeframe candle is a whole sequence of price action on a lower timeframe.

![H4 candle defining the CRT range](courses/ict/market-structure-crt/assets/03-crt-h4.jpg)

![The same H4 candle on a 15-minute chart](courses/ict/market-structure-crt/assets/03-crt-15m.jpg)

## What Is Candle Range Theory?

The core logic is: **sweep liquidity from the previous candle's range, then run to the next liquidity.**

- If price takes the previous candle's low, expect a move toward that candle's high.
- If price takes the previous candle's high, expect a move toward that candle's low.

That simple mechanism — **sweep one side of the range, deliver to the other side** — is the entire CRT model.

## Bullish CRT Model

When price reaches a key support level on a higher timeframe, look for a bullish CRT:

1. Mark the high and low of the candle that closed at support.
2. Wait for the next candle to sweep the prior candle's low and close back above it.
3. Wait for another candle to close above the high of the sweep candle; alternatively, wait for an ICT **market structure shift (MSS)** on a lower timeframe, then buy the retest.

The process can finish in three candles, but price may consolidate after sweeping the low, so the pattern can take more than three candles.

![Bullish CRT model on H2](courses/ict/market-structure-crt/assets/03-crt-bullish-2h.jpg)

![Bullish CRT entry: MSS confirmation and retest on M5](courses/ict/market-structure-crt/assets/03-crt-bullish-5m.jpg)

**Stop and target:**

- Stop below the sweep candle low, or below the MSS low.
- Target CRT-High or the next liquidity above.

## Bearish CRT Model

When price reaches a key resistance level on a higher timeframe, look for a bearish CRT:

1. Mark the high and low of the candle that closed at resistance.
2. Wait for the next candle to sweep the prior candle's high and close back below it.
3. Wait for the next candle to close below the low of the sweep candle; alternatively, wait for an LTF MSS and short the retest.

This can also finish within three candles, but price may consolidate after sweeping the high.

![Bearish CRT model on H4](courses/ict/market-structure-crt/assets/03-crt-bearish-4h.jpg)

![Bearish CRT entry: MSS confirmation and retest on M5](courses/ict/market-structure-crt/assets/03-crt-bearish-5m.jpg)

**Stop and target:**

- Stop above the sweep candle high, or above the MSS high.
- Target CRT-Low or the next liquidity below.

## CRT Trading Process

1. **Anchor the higher timeframe**: find an H4, H1 or daily candle that just closed at key support or resistance.
2. **Mark CRT-High and CRT-Low**: the anchor candle's high and low define the range.
3. **Wait for the sweep**: the next candle must take CRT-High (bearish) or CRT-Low (bullish).
4. **Require a close back inside**: the sweep candle must close back inside the range — above CRT-Low for bullish, below CRT-High for bearish.
5. **Drop to a lower timeframe**: use M15 or M5 for an entry trigger.
6. **Wait for MSS**: a lower-timeframe market structure shift confirms the change in delivery direction.
7. **Enter on the MSS retest**: usually into the FVG or order block left by displacement.
8. **Set the stop**: below the sweep candle low / above the sweep candle high, or beyond the MSS swing.
9. **Target the opposite side**: CRT-High for bullish, CRT-Low for bearish; in strong trends target the next external liquidity pool.

## High-Probability CRT Environments

High-probability CRT patterns often form during ICT Kill Zones or session sweeps:

- If the anchor candle closes inside the **London** or **New York AM Kill Zone**, the post-sweep displacement is often stronger.
- Confluence increases when CRT-High / CRT-Low coincides with prior session or previous-day highs/lows.

## Suitable Markets and Timeframes

CRT works in markets that use ICT methods: major FX pairs, indices and metals.

- Common instruments: GBP/USD, EUR/USD, NQ (Nasdaq futures), ES (S&P 500 futures), XAU/USD.
- The model is timeframe-agnostic, but CRT ranges on daily, H4 and H1 are usually cleanest.
- M5 and M15 are mainly for entry triggers and MSS confirmation.
- In US futures, NQ and ES have no short-sale restriction and suit FIFO / no-hedging rules; many traders use daily CRT for swings or H1 CRT during the New York AM macro window.

## ICT Power of 3 and CRT

Candle Range Theory is essentially an application of ICT **Power of 3 (PO3)**:

- **Accumulate**: price builds inside a range.
- **Manipulate**: price moves to one side to take short-term liquidity (sweeping CRT-High or CRT-Low).
- **Distribute**: price moves to the opposite side, delivering to the other side of the range.

CRT-High / CRT-Low often overlap with ICT previous-day highs/lows (PDH / PDL) or prior session highs/lows, which is why higher-timeframe PD Arrays often give early clues to CRT setups.

## Common Mistakes

- **Trading CRT in the middle of a range**: the model is valid only when the anchor candle closes at meaningful support or resistance.
- **Skipping close confirmation**: the sweep candle must close back inside the range; a wick-only poke is usually continuation, not CRT.
- **Entering without MSS**: the LTF MSS is the trigger; entering on the sweep alone is front-running.
- **Stop too tight**: placing the stop exactly at the MSS swing invites wick sweeps; leave a buffer.
- **Watching only CRT-High / CRT-Low**: the opposite side is the first target; in strong trends the next external liquidity pool is often better.
- **Ignoring Kill Zones**: CRT outside London, NY AM or Asian range sweep windows tends to deliver less reliably.

## FAQ

| Question | Short Answer |
| --- | --- |
| What is Candle Range Theory? | Use a higher-timeframe candle's high/low to define a lower-timeframe range; sweep one side, then deliver to the other. |
| Is CRT an original ICT concept? | No; it is derived from liquidity sweeps, Power of 3 and session high/low liquidity. |
| What are CRT-High and CRT-Low? | The high and low of the anchor higher-timeframe candle, forming the two boundaries of the lower-timeframe range. |
| How many candles does CRT need? | Classic CRT can finish in three, but consolidation after the sweep can extend it. |
| Where is the stop? | Bullish: below the sweep candle low or MSS low. Bearish: above the sweep candle high or MSS high. |
| Where is the target? | First target is the opposite CRT-High / CRT-Low; second is the next external liquidity pool. |
| Which timeframe is best? | Daily, H4 and H1 create the cleanest ranges; M5 and M15 are used for MSS and entries. |
| Can beginners trade CRT? | Yes, but require all three: higher-timeframe key-level close, one-side sweep, and LTF MSS confirmation. |

> **Checklist**
> - [ ] Did the anchor candle close at key support or resistance?
> - [ ] Are CRT-High / CRT-Low clearly marked?
> - [ ] Was one side swept and did the candle close back inside?
> - [ ] Is there LTF MSS or a retest into FVG / order block?
> - [ ] Is the stop beyond the sweep candle or MSS swing?
> - [ ] Is the first target the opposite side and the second external liquidity?
> - [ ] Is the setup inside a suitable Kill Zone or session?

## Course Source

This English edition is reorganized from Inner Circle Trader's [Candle Range Theory Explained — CRT Trading Strategy](https://innercircletrader.net/tutorials/candle-range-theory-crt/); images are from the original tutorial pages. For trading education and local backtesting practice only, not investment advice.
