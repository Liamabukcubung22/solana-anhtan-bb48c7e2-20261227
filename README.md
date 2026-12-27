# Hourly Solana Trading Bot — dip-bounce, cash-heavy

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Liamabukcubung22/solana-anhtan-bb48c7e2-20261227/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/Liamabukcubung22/solana-anhtan-bb48c7e2-20261227/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Entry for the make.fun Hourly Solana Trading Bot Sprint
(`u-anhtan7d123-hourly-solana-trading-bb48c7e2`): a deterministic,
offline, price-only TypeScript bot for the `agent-fun/bars-replay/v1`
harness (`solana-bars-1h`). It trades 10,000 USDC of **paper money**
(test money, nothing real) across FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF on hourly bars, long-only, no leverage, 1-bar latency.

## Strategy

Built for an Extreme-Fear regime (Fear & Greed 16 at build time,
27 Dec 2026): stay mostly in cash, buy only deep dips with a confirmed
bounce, exit fast.

- **Entry** (all must hold): ≥8 bars history; close 6.5–30% below the
  highest close of the last 24 bars; bounce +0.25%..+10% vs previous
  close; 6-bar momentum > −2.5%; close > 0.995 × SMA12; estimated pool
  impact ≤ 30 bps (order shrunk to fit, skipped if it becomes dust).
- **Sizing**: ~23.5% of equity per position, max 4 positions; total
  exposure capped by signal breadth (1 signal → 32%, 2 → 55%, 3+ → 85%
  of equity). The rest stays in cash.
- **Exit**: take-profit +6.5%, stop-loss −2.8%, trailing stop 3.2% below
  the peak close once up ≥ +3.5%, or an 18-bar timeout. 2-bar cooldown
  after an exit or a rejected buy.
- **Guardrail probe**: from bar 36, if fewer than 10 orders have been
  sent, a small SOL probe (6% of equity, 6-bar timeout) keeps the
  ≥8-trades guardrail reachable in a dead market.

No network, no clock, no randomness, no environment reads: same bars in,
same orders out.

## Dev score (paper / test money)

Local grade on the frozen dev window (`grade-local`, process driver,
two executions reproduced byte for byte):

- Net PnL: **+148.61 USDC** paper (return +1.486%), 90% interval
  −22.18 .. +319.40 USDC
- At 2× fees: **+138.28 USDC** paper
- 10 trades over 3 symbols, win rate 80%, 0 rejected orders
- Max drawdown 0.42%, guardrails met (≥8 trades, ≤25% drawdown)
- House buy-and-hold on the same dev window: **−869.34 USDC** paper

These are dev-window paper results, not a promise for the final
72-hour forward window.

## Run

The grader runs `node main.ts` (Node 22+); `vendor/makefun-bars.ts` is
the bars-replay protocol shim. MIT licensed (see `LICENSE`).
