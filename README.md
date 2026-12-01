# btcrace4h2 — BTC scalp race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/jisoocr7/btcrace4h2-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/jisoocr7/btcrace4h2-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000)
(`btc-race-4h-20261201-1000`, $100 pool, top 50 paid, entries close
2026-12-02T10:00:00Z). The bot trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute bars, starting from $1,000 of paper money,
long only, one bar of fill latency.

## Strategy

1-minute moves are ~7 bps of noise against a ~26 bps round-trip
cost, so flipping every bar loses. This bot does three things:

- **Slow-trend core.** EMAs of 20 / 60 / 180 closes. Target weight
  is 100% when the fast EMA is more than 30 bps above the slow EMA,
  0% when more than 30 bps below, 25% in between. The dead band
  stops it flipping on noise; it only rides a real multi-hour drift.
- **Swing sleeve.** A 60-bar return of ±60 bps flips a ±12.5%
  sleeve, clipping the swings inside the drift the core rides.
- **$125 ladder.** The target is rounded to $125 steps and the bot
  moves one step per bar toward it, so every order is above the
  $100 minimum notional and each target change becomes several
  small trades instead of one big flip.
- **Activity floor.** The race needs ≥20 trades in 240 bars. The bot
  counts its filled trades and, if it falls behind a pace of 22 per
  240 bars, alternates a $100 buy and a $100 sell (at most one per
  10 bars). A $100 round trip costs ~15 bps, so the floor is cheap
  insurance against a quiet trending window where the core would
  otherwise buy once and hold.

The first 60 bars only feed the EMAs (the race window has no
warm-up bars, so the bot builds its own history). Everything is a
pure function of the bars sent: no wall clock, no environment, no
randomness — two runs reply identically.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, speaks
  `agent-fun/bars-replay/v1` via the kit SDK shim).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte.

## Local grade (dev window)

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window (24 h, 1,440 bars), harness grade
(`grade-local --driver process`): net PnL **+$9.33**, 73 trades,
0 rejected, max drawdown 0.77%, guardrails met, two executions
reproduced byte for byte. Even at 2x fees the dev PnL stays
positive (+$5.36). Cold-start 4-hour blocks of the same window
average about −$1.70 with ≥21 trades and ≤0.6% drawdown each — the
race window is a fresh 4 hours, so the bot is built to survive chop
and still clear the 20-trade bar rather than to chase the dev
window's own uptrend.
