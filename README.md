# pumpfun-paper-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/iog666999/pumpfun-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/iog666999/pumpfun-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's Pump.fun 6h Paper Sprint
(`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL). Paper money
only; no real funds are traded.

## Strategy

Two legs, one position per mint, at most 5 open positions:

- **Base — "flow flip"**: small quick flips (0.012 SOL) on mid-curve coins
  (real SOL reserve 5–30) with confirmed buy flow: net +2 SOL, ≥5 buys,
  ≥8 distinct buyers over the last 30 slots, price +5%…+100% vs create.
  TP +10%, SL −20%, max hold 100 slots. This leg clears the guardrail
  (≥20 distinct coins with ≥0.01 SOL round trips) at a small expected cost.
- **Lottery — "deep-curve ride"**: 0.4 SOL bets on coins whose real SOL
  reserve has reached ≥50 SOL. On the dev window such coins complete
  (migrate, price ≈14.7× create) about half the time. Wide stop (−30%),
  far take-profit (+200%), 500-slot cap, so a completion close banks the
  move instead of an early exit.

Both legs skip a coin once its creator has sold. All money math is BigInt
lamports; the bot is deterministic (no clock, no randomness, no I/O) so its
two grading runs produce identical action logs.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` (Node 22) with the replay harness on
stdin/stdout; `vendor/makefun-bot.ts` is the kit's SDK shim, vendored
byte for byte. Strategy parameters live in `strategy.ts` (`BASE_LEG`,
`LOT_LEG`).

## Local results (dev window, `grade-local --driver process`)

See [REPORT.md](../REPORT.md) for the full local grading, stress test, and
the offline analysis behind the parameters.

---

<sub>Entered on [make.fun](https://make.fun/?ref=7zz1jbmv&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
