# Breadth Momentum 12H — Solana 1H paper-trading bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![make.fun rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/anjayammar74-ship-it/makefun-solana-1h-191/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![make.fun reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/anjayammar74-ship-it/makefun-solana-1h-191/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL, must beat the buy-and-hold baseline).
It opens a small equal-weight probe (5% of equity per symbol), then rebalances
every 12 hourly bars into symbols whose blended 6/12/24h momentum clears
+0.8%, sized by momentum per unit of realised volatility. Gross exposure
scales with market breadth (30–95%), so broad uptrends are held near fully
invested while falling markets sit mostly in cash. Hourly −4% hard stop and
−5% trailing stop cut losers between rebalances, with a 12h cooldown before
a stopped symbol can be re-bought. No clock, randomness, network, or
environment reads: two runs produce byte-identical action logs.

Run locally (Node 22.18+; speaks the bars-replay/v1 line protocol on
stdin/stdout):

```sh
node main.ts
```

Grade on the kit's dev window with the make.fun CLI:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

Bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333
