# Pump1217 Ladder

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/indra260/pump1217-ladder/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/indra260/pump1217-ladder/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for the make.fun competition "Pump.fun 6H Paper Sprint (Dec 17):
Free Entry, Top 10 Paid", a deterministic paper-trading bot for the
`agent-fun/replay/v2` pump.fun replay harness. No dependencies; the
entrypoint is `main.ts` on Node 22.18+ with the kit SDK shim vendored
under `vendor/`.

## Strategy

Right-tail funnel, built for a field where most fresh curves die and a
rare few run very far:

- **Probe small, early, once per mint.** A 0.015 SOL probe goes into a
  fresh coin only after an early crowd is visible: several distinct
  buyers, real buy flow, fresh buys in the last 160 slots, price still
  near its peak, sells still a minority of flow, and the creator has
  not sold. Probes are paced across the window and capped, so the
  funnel's total bleed is bounded and known.
- **Cut stalls fast.** A probe that has not followed through at judge
  time, breaks its hard stop, goes stale, or sees the creator sell is
  exited without debate.
- **Pyramid into winners.** Coins that climb well above entry on deep
  real reserves receive larger adds, each requiring another leg up,
  up to six adds. Capital follows proven momentum, never hope.
- **No fixed take-profit.** Half is banked once at a strong multiple;
  the rest rides behind a trailing stop so the tail decides the score.

The bot is fully deterministic: no randomness, no clock, no network,
and candidate ordering is sorted with a mint tie-break, so two runs on
the same window produce byte-identical action logs.

## Run

The make.fun kit grades it locally with:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Paper money only; nothing here trades real funds.
