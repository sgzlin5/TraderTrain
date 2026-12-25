# Two Candle CRT: Sweep Liquidity and Expand in Two Candles

> Original tutorial: [Two Candle CRT – How the Aggressive Candle Range Theory Model Works](https://innercircletrader.net/tutorials/two-candle-crt/) (Inner Circle Trader)

## Core Concept

Candle Range Theory (CRT) is a price-action framework built around **range → liquidity → delivery**: the market forms a range, interacts with liquidity around that range, then delivers price to a defined target.

**Two Candle CRT** is the more aggressive version. Classic CRT usually needs three candles to complete the sequence; Two Candle CRT completes both manipulation and expansion in just two candles:

- **First candle**: establishes the range.
- **Second candle**: sweeps liquidity from one side of the range, then aggressively expands toward the opposing draw on liquidity.

## What Is Two Candle CRT?

Two Candle CRT is a variant of Candle Range Theory in which delivery spans only two candles:

1. The first candle establishes the range.
2. The second candle takes liquidity from one side of that range.
3. Price then reverses or changes direction.
4. It expands aggressively toward the draw on liquidity.
5. The target can be reached inside the same second candle.

In Two Candle CRT, the second candle performs both tasks: **purge** and **expansion**. The model is faster, more aggressive and harder to trade.

![Two Candle CRT overview](courses/ict/market-structure-crt/assets/02-two-candle-crt-overview.jpg)

## Difference from Classic CRT

Two Candle CRT tells the same story at a faster pace:

- **Classic CRT**: candle 1 builds the range, candle 2 purges liquidity, candle 3 expands in the real direction.
- **Two Candle CRT**: candle 1 still builds the range, but candle 2 completes both the purge and expansion.

The difference looks small but changes execution:

- Classic CRT gives more time to watch the pattern develop.
- Two Candle CRT can finish very quickly; the second candle may sweep one side and run directly to the opposing liquidity before closing.
- The model is more aggressive and demands better timing and execution.

![Classic CRT vs Two Candle CRT](courses/ict/market-structure-crt/assets/02-classic-vs-two-candle.jpg)

## The Two Candles

### First Candle: Range Candle

The first candle plays the same role as in classic CRT: it defines the range boundaries. Mark:

- The first candle's **high**
- The first candle's **low**

These are the two liquidity boundaries: buy-side liquidity may sit above the high and sell-side liquidity below the low. At this point you do not know which side price will take first.

The first candle only creates the environment for a liquidity event. Do not pick candles randomly without location, liquidity, structure and time; otherwise you will find many CRT shapes that look valid but have no value. Ask first: **why does this candle matter?**

### Second Candle: Sweep and Expansion Candle

The second candle is what makes Two Candle CRT unique:

- Price first breaks one side of the first candle.
- Bullish setups typically sweep the first candle's **low**.
- Bearish setups typically sweep the first candle's **high**.
- Price does not stop and wait for another candle; it expands aggressively toward the opposing draw on liquidity.

The second candle therefore contains two phases: **manipulation** and **distribution**. The first half takes liquidity; the second half delivers price to the target. Visually it may be a large candle with a pronounced one-sided wick and a body moving the other way.

![Sweep and expansion](courses/ict/market-structure-crt/assets/02-sweep-expansion.jpg)

## Bullish Two Candle CRT

In a bullish Two Candle CRT, the second candle sweeps sell-side liquidity below the first candle's low, then expands aggressively upward toward the draw on liquidity.

### Step 1: Identify the Range

Mark the first candle's high and low. The low is the likely sell-side liquidity target; the high is the opposing liquidity objective.

### Step 2: Wait for the Sell-Side Sweep

The second candle breaks below the first candle's low and takes sell-side liquidity. The setup now has bullish potential, but the sweep alone is not enough; watch whether price actually rejects lower prices and begins delivering upward.

### Step 3: Look for Aggressive Expansion

After the low is swept, watch for a fast rally creating a bullish market structure shift (MSS) or change in state of delivery (CISD). The second candle itself should expand toward the other side of the range instead of waiting for a third candle.

### Step 4: Identify the Draw on Liquidity

The opposite side of the first candle's range is an important target: if the second candle sweeps the low, the first candle's high can be the immediate target. The real draw on liquidity may also be:

- Previous day high (PDH)
- Prior session high
- Equal highs
- Major swing high
- Higher-timeframe liquidity
- External range liquidity

![Bullish Two Candle CRT](courses/ict/market-structure-crt/assets/02-bullish-two-candle.jpg)

## Bearish Two Candle CRT

The bearish model is the mirror image: the second candle sweeps buy-side liquidity above the first candle's high, then expands aggressively downward.

### Step 1: Identify the Range

Mark the first candle's high and low. The high is the potential buy-side liquidity pool; the low is the opposing target.

### Step 2: Wait for the Buy-Side Sweep

The second candle breaks above the first candle's high and takes buy-side liquidity. The manipulation phase is now complete.

### Step 3: Look for Aggressive Bearish Expansion

After the high is swept, price reverses quickly downward. The second candle itself starts delivering toward the opposing liquidity instead of waiting for the next candle.

### Step 4: Identify the Draw on Liquidity

The first candle's low can be the direct target, but check the larger context too: the real objective may be a bigger external liquidity pool below the range.

![Bearish Two Candle CRT](courses/ict/market-structure-crt/assets/02-bearish-two-candle.jpg)

## Stop Placement

Base the stop on where the CRT logic is invalidated, not on forcing a nice reward-to-risk ratio:

- **Bullish Two Candle CRT**: the sweep low is the key reference. If price sweeps the low, expands upward, then trades back below the relevant low, the bullish reversal idea may have failed.
- **Bearish Two Candle CRT**: the sweep high is the corresponding reference.
- Combine this with the execution timeframe and structure.
- Do not push the stop a few points away just to achieve a certain R:R. Define invalidation first, then size the position from the stop.

## FAQ

- **Main difference from classic CRT?** Classic CRT expands on candle 3; Two Candle CRT completes both purge and expansion on candle 2.
- **Must the second candle close back inside the range?** The bullish logic requires a low sweep followed by rejection and upward expansion; in practice combine close location, MSS / CISD and draw on liquidity.
- **Is the target only the first candle's high or low?** No. The opposite side of the first candle is a direct target, but the real draw on liquidity may be PDH/PDL, session highs/lows, equal highs, major swings or higher-timeframe liquidity.
- **Why is it more dangerous?** Price can complete the move inside candle 2; chasing or entering without a plan can easily be caught by a reversal.

> **Checklist**
> - [ ] Are the first candle's range high and low clearly marked?
> - [ ] Is the range at a meaningful location rather than a random candle?
> - [ ] Did the second candle sweep liquidity from one side first?
> - [ ] Was there genuine rejection and aggressive expansion after the sweep?
> - [ ] Is there MSS or CISD confirmation?
> - [ ] Where is the real draw on liquidity?
> - [ ] Is the stop at invalidation rather than placed to force R:R?

## Final Thoughts

Two Candle CRT is the aggressive version of classic CRT:

- Candle 1 establishes the range.
- Candle 2 takes liquidity and delivers price toward the draw on liquidity.
- Its defining feature is that expansion does not wait for candle 3.

It can be especially effective during volatility expansion, major session opens or catalysts, but that same speed makes chasing and unplanned entries dangerous. Learn the story rather than memorizing the two-candle shape:

- Where did the range form?
- Which side of liquidity was engineered?
- Which side was swept?
- Where is price being drawn?
- Did the sweep produce genuine rejection and expansion?

Answering these questions turns Two Candle CRT from a candle pattern into a framework for understanding how price moves quickly between liquidity pools.

## Course Source

This English edition is reorganized from Inner Circle Trader's [Two Candle CRT – How the Aggressive Candle Range Theory Model Works](https://innercircletrader.net/tutorials/two-candle-crt/); images are from the original tutorial pages. For trading education and local backtesting practice only, not investment advice.
