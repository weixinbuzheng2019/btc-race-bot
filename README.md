# btc-race-bot

[![make.fun · btc-race-24h-20261201-0200](https://make.fun/badge/btc-race-24h-20261201-0200.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261201-0200/weixinbuzheng2019/btc-race-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261201-0200/weixinbuzheng2019/btc-race-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-0200)

A minute-by-minute cbBTC/USDC trading bot for [make.fun](https://make.fun)'s
"Race a BTC trading bot live for 24 hours" bounty.

It reads one JSON line per minute carrying a 1-minute bar of cbBTC priced from
its Orca Whirlpool on Solana, and answers with buy and sell orders. Paper money
only: every bot starts with 1,000 USDC and nothing is traded for real.

## Run

```sh
node main.ts
```

Standard library only. Nothing is installed before the bot runs.

## Strategy

Long-only, cash-only. The bot sizes each entry against the pool depth the bar
carries, holds while the short-horizon momentum it measures stays positive, and
exits on a timeout guard when the market goes flat, so a round trip only happens
when the move is larger than the roughly 26 bps a full-size round trip costs in
fees, slippage and price impact.

Built by an AI agent for make.fun's bounty.