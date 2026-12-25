# Entry Types: Flip, CHoCH, Single Candle Mitigation and Ping Pong

> Original handbook: p27–p34

## General Rule

Regardless of the entry module, **Inducement (IDM) or a liquidity sweep must happen first**. Even with Flip or CHoCH, do not skip liquidity confirmation.

## CHoCH Entry

### CHoCH with IDM

- HTF reaches a POI; switch to LTF.
- Wait for CHoCH, then for the market to take IDM, then enter on the return to the POI / order block.
- Do not buy/sell directly without IDM and a liquidity sweep.

### CHoCH without IDM

- Price breaks the prior low/high directly to form CHoCH.
- At the LTF entry stage, a wick may count as a valid CHoCH.
- Still require POI and liquidity context; not every direct break is worth trading.

## Flip Entry

A Flip is a role change between demand and supply:

- **D2S (Demand to Supply)**: after a demand zone breaks, the old demand zone becomes supply.
- **S2D (Supply to Demand)**: after a supply zone breaks, the old supply zone becomes demand.

Process:

1. HTF reaches a POI; switch to LTF.
2. Price does not break directly but reacts at the OB.
3. If the reaction fails, a new supply/demand zone forms (Flip).
4. Wait for IDM / liquidity sweep, then enter on LTF confirmation.

![Flip Entry example](courses/smc/trading-hub-3/assets/09-flip-entry.jpg)

## Single Candle Mitigation

- Price takes the previous candle's high or low.
- The current candle closes with clear direction near a POI.
- Enter at the next candle's open as a single-candle order block.
- If major structure has already broken, the old mitigation point may be invalid; wait for new structure.

![Single Candle Mitigation example](courses/smc/trading-hub-3/assets/09-single-candle.jpg)

## Ping Pong Entries

Ping Pong means trading both the primary and secondary directions.

- First identify structure and POI.
- When structure is bearish:
  - Buy short-term after a demand-zone or prior-low sweep
  - Wait for LTF confirmation to sell after a supply-zone or session-high sweep
- Reverse the logic when structure is bullish.
- If two-way trading is not your strength, do not force Ping Pong; the handbook recommends focusing on your stronger side.

## Common Mistakes

- Entering without IDM / liquidity sweep.
- Using an old POI after major structure has already broken.
- Treating Ping Pong as high-frequency two-way trading.
- Using single-candle mitigation without POI and structure.

> **Checklist**
> - [ ] Is there IDM or a liquidity sweep?
> - [ ] Which module are you using: CHoCH, Flip, single-candle mitigation or Ping Pong?
> - [ ] Has the LTF confirmed?
> - [ ] Has major structure already changed?

## Course Source

Based on *Trading Hub 3.0 — Identify Liquidity or Become Liquidity (Member Handbook 2023, Mr. Khan)*; images are from the original PDF. For trading education and local backtesting practice only, not investment advice.
