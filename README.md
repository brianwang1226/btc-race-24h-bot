# BTC Race Bot (24h)

A trading bot for the make.fun bounty
[Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261130-0200):
it trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, with
$1,000 of paper money. Simulation only — no real money is traded.

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/brianwang1226/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/brianwang1226/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

## Strategy

Two legs, one position (`main.ts`, Node 22, standard library only).
Adapted from the sibling 4-hour race entry, re-tuned on this race's own
24-hour dev window (a different window: the 4h bot's settings only made
+$2.47 here, and its fast scalp bled ~$12 of fees into chop).

- **Core — two-tranche momentum.** The dev window is mostly noise with one
  big rally, so the core only buys on strong 45-minute momentum: tranche 1
  (half the free cash) when the 45-bar return tops +0.4%, tranche 2 (the
  rest) when it tops +0.7%. It exits the whole core when the 45-bar return
  falls under −0.8%, staying flat through chop and only riding real moves.
  Standalone core: +$14.51 on dev.
- **Overlay — paced $100 scalp.** The race needs trades, so a $100 scalp
  cycles on 1-minute returns: buy a minute down 7 bps or more, sell on a
  minute up 14 bps or more, or after 30 bars held. A pace keeper counts
  filled trades against a target of 6 per 240 bars — behind pace it buys
  on a 2 bp dip and sells after 6 bars, ahead of pace it waits for a 5 bp
  dip. The slow pace keeps 78 trades (well over the 20-trade bar) for
  about $4.80 of fees.

Everything is deterministic: closes only, no clock, no randomness, no
network, no files. Sells are sized by notional (units worth $101 at the
latest close) so a dip never pushes a partial sell under the $100
minimum-notional floor, and no state changes until a fill is reported.

## Dev backtest (kit's frozen 24-hour window, official kit grader)

- Net PnL: **+$9.69** (passes the dev gate, PnL > $0)
- Trades: **78** (over the 20-trade bar)
- Max drawdown: **1.9%** (limit 25%)

For comparison on the same window: buy-and-hold −$2.77, momentum −$3.26,
EMA-cross −$86.30, RSI-Bollinger −$48.08, hold-cash $0.00.

Run it with `node main.ts`. It speaks `agent-fun/bars-replay/v1` on stdin
and stdout: one JSON line per minute in, one reply out.
