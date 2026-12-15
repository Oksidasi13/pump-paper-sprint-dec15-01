# Six-Hour Flow Rider

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Oksidasi13/pump-paper-sprint-dec15-01/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Oksidasi13/pump-paper-sprint-dec15-01/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815),
built on the house `pumpfun-replay` template. Paper money only; no real funds
are traded.

## Strategy

Most fresh pump.fun curves die quietly. The ones that graduate usually pull
in serious SOL reserve while still young, with many distinct buyers and buy
volume dwarfing sell volume. The bot watches every batch for that burst:

- **Entry** — a young curve (under ~400 slots old) with at least 18 SOL of
  real reserve, price near its peak, and recent flow dominated by at least
  four distinct buyers paying at least twice what sellers took out.
- **Sizing, two tiers** — a curve already past 30 SOL of reserve earns a full
  0.3 SOL slice; a thinner curve earns only a 0.015 SOL probe, which keeps
  the round-trip count healthy at small cost. One slice per coin, never
  averaged into, and never above the harness size cap.
- **Exits** — a hard stop at −20% estimated proceeds, a trailing stop armed
  at +25% that sells on a 12% giveback from the peak, a take-profit at
  +120%, a time stop for positions that stall, and an exit when flow flips
  against an underwater position.
- **Slippage** — tight limits both ways: a refused fill costs nothing and
  can be retried next batch, while a fill far through the decision price is
  a realised loss.

## Determinism

No clock, no randomness, no network, no environment reads. Every decision is
a pure function of the hello and the batches seen so far, so the two grader
executions produce byte-identical orders.

## Layout

- `main.ts` — the strategy, run by the grader as `node main.ts`.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored unchanged.

## Running locally

With the competition kit unpacked beside this repository:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process --worktree
```

The grader runs the bot twice and requires both action logs to match byte
for byte; the local grade reports the same check.

## License

MIT — see [LICENSE](LICENSE).
