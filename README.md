# Solana 1H Paper — Regime-Aware Momentum Rotation

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/ASEP9929/makefun-solana-1h-paper-01/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/ASEP9929/makefun-solana-1h-paper-01/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![last commit](https://img.shields.io/github/last-commit/ASEP9929/makefun-solana-1h-paper-01)](https://github.com/ASEP9929/makefun-solana-1h-paper-01)
[![license](https://img.shields.io/github/license/ASEP9929/makefun-solana-1h-paper-01)](https://github.com/ASEP9929/makefun-solana-1h-paper-01/blob/main/LICENSE)
[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)

Entry for the [Solana 1H Bar Paper Sprint](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-1071b92d)
on make.fun: paper-trading 10,000 USDC over hourly bars of FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, ranked by net PnL against a buy-and-hold
baseline, with guardrails of at least 8 trades and at most 25% drawdown.

## Strategy

Buy-and-hold owns the whole basket through every drawdown. `main.ts` tries to
beat it three ways over a 72-hour window it cannot see in advance:

1. **Regime filter** — total exposure scales with the basket's median 24h
   trend, so a falling market is mostly ridden in cash, while a rising one is
   ridden near-fully invested.
2. **Momentum tilt** — capital concentrates in the top 3 symbols by
   volatility-adjusted 6h/24h momentum (plus an EMA trend term), capped at
   22% per symbol, under the harness's 25% weight cap. A holding bonus keeps
   positions from being churned on noise; only symbols actually trending up
   are held, with a small SOL/WETH ballast when none are.
3. **Risk brakes** — a 6% per-position stop-loss, an equity drawdown brake
   that halves exposure past 7% and again past 12%, a 5%-of-equity no-trade
   band, rebalancing only every 12 bars, and an order-size cap of 0.6% of the
   shallowest pool hop so constant-product price impact stays small.

On the dev window (a broad selloff, equal-weight buy-and-hold about -8.5%)
the bot finished about -3.6% with 24 trades and about 4.0% max drawdown,
inside both guardrails. Everything is a pure function of the bars the harness
sends — no clock, no randomness, no network — so two runs produce
byte-identical order logs, as the harness requires.

## Run / grade locally

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
and runs on Node 22.18+ with nothing to install:

```sh
node main.ts   # reads hello/batch lines, writes one reply per batch
```

With the competition kit unpacked, grade it on the dev dataset the way the
server does:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

(`--driver docker` is the server's sandbox where Docker is available.)

## License

MIT — see [LICENSE](LICENSE).
