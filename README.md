[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/sbx20100804/btc-race-bot-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/sbx20100804/btc-race-bot-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# btc-race-bot-20261201

A disciplined 1-minute-bar scalper for cbBTC/USDC, built for make.fun's
[BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000)
($100 prize pool). It trades replayed 1-minute bars with $1,000 of paper
money: a slow, confirmed trend core (60-bar momentum + EMA(8)/EMA(32),
$700 built in $100 slices, 1.5% trailing stop) plus a two-slice swing
sleeve on 15-bar returns. No real money, no exchange, no network, no
clock, no randomness — every decision is a pure function of the bars seen
so far, so two runs on the same bars produce the same orders.

Local grade on the published dev window (kit's own grader, process
driver): net PnL **+$9.83 USDC**, **208 trades**, max drawdown 1.8%,
guardrails met. For comparison on the same window: buy-and-hold +$25.32
(1 trade, guardrails not met), momentum +$19.38 (1 trade, not met),
ema-cross −$74.32, adx-momentum −$53.91, rsi-bollinger −$13.57,
hold-cash $0.00.

## Run it

Requires Node 22+ (the grader runs `node /bot/main.ts`).

```sh
# Grade locally against the dev window with the kit's CLI:
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The entrypoint is `main.ts` (TypeScript, erasable syntax only, standard
library only); `vendor/makefun-bars.ts` is a byte-identical copy of the
kit's bars-replay/v1 SDK shim.
