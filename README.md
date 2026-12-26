# Hourly Solana Trading Bot — Dec 26

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/cholick0/hourly-solana-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/cholick0/hourly-solana-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript trading bot for the make.fun hourly Solana bars
bounty (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored by Net PnL
on the 72-hour final window against the buy-and-hold baseline.

## Strategy

Long only, staged exposure for a cold start with no warm-up:

- **Staged entry** — a 20% equal-weight basket on the first tradable bar so
  an immediate rally is not missed while history builds.
- **Momentum rotation** — every 12 bars from bar 12, rank symbols by
  volatility-adjusted momentum over 12/24/48h (only horizons the available
  history supports), keep only positive scores, hold the top 3 (top 4 in a
  strongly rising regime so the 25% per-symbol cap still allows near-full
  gross exposure), sized by score.
- **Regime-scaled gross exposure** — equal-weight market 12h/24h return sets
  exposure: ~97% up, 50% flat, 20% down, 15% hard down; no positive
  momentum means all cash, which is how it beats buy-and-hold in a selloff.
- **Risk control** — every bar, exit positions 2.5% under cost or 3% under
  their peak close since entry, with a 12-bar re-entry cooldown; rebalance
  trims overweight positions and defers buys that sell proceeds must fund
  to the next bar.
- **Guardrails** — a late fallback keeps the trade count above the 8-trade
  minimum; sizing respects the weight cap and minimum notional.

No clock, environment, or randomness: two runs produce byte-identical
action logs. Runs on Node 22.18+ as `node main.ts`, speaking the
agent-fun/bars-replay/v1 protocol via the vendored `vendor/makefun-bars.ts`
shim from the competition kit.
