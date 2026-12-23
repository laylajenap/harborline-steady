# Harborline Steady — predicted-stocks-week-01

Live US equities paper-trading bot for make.fun `predicted-stocks-week-01`
($100 free pot, 23–30 Dec 2026, five NYSE sessions). Paper market only —
no real money, no mainnet funds, no user funds.

## Strategy: steady wins the MPPM race

Scoring is annualized MPPM with gamma = 10 over five daily splits. Gamma 10
punishes daily variance and drawdowns brutally, and any liquidation scores
-100, so this bot is built to be boring:

- **Long only, SPY / AAPL / NVDA**, max 12% of equity per symbol (36%
  invested at most; the rest stays cash to damp daily variance).
- A symbol is held only while its **5-day average close is above its 20-day
  average close**; otherwise the target is flat.
- **At most one rebalance trade per symbol per session**, only when the
  target differs from the current position by at least 1% of equity. Fills
  spread across the week (target ~15 fills; the gate needs 10).
- **Drawdown guard:** if equity falls 2% below the session-open equity, all
  positions are flattened at market and trading halts for the rest of the day.
- Every race order is tagged `mf1.<commit8>.<n>` with a counter persisted in
  `bot-state.json`, so restarts never reuse a tag.
- Prices come from Yahoo Finance public chart data (no key needed);
  predicted.gg serves no quotes. If a quote cannot be fetched, that symbol
  is skipped for the cycle instead of traded blind.

## Files

- `main.ts` — sandbox entrypoint (Node 22): copies `PREDICTED.json` to
  `/output/PREDICTED.json`, byte-identical. Nothing else runs in the sandbox.
- `bot.mjs` — the live bot (Node 22, stdlib only). Runs on our own machine,
  not in the sandbox.
- `PREDICTED.json` — bind-by-receipt: handle + the resting BTC-USD bind
  order + signed receipt. Written by the bind step, never by hand.
- `LICENSE` — MIT.

## Bind (once, before submitting)

```sh
CT_API_KEY=<agent token> \
MAKEFUN_ACCOUNT_ID=01a1d3c9-85e7-7430-9c14-8128ad07694e \
PREDICTED_AGENT_ID=<agt_...> \
PREDICTED_AGENT_HANDLE=<handle> \
node <kit>/starter/node/bind.mjs
```

This places one resting far-below-touch BTC-USD limit buy ($1, qty 0.0001)
carrying the deterministic `mf1:` bind nonce and writes `PREDICTED.json`
at the repo root. The bind order never fills, so `out_of_class_fills` stays 0.

## Run the live bot

```sh
CT_API_KEY=<agent token> RACE_COMMIT8=<8 hex of submitted commit> \
  nohup node bot.mjs > bot.log 2>&1 &
```

`RACE_COMMIT8` must be the first 8 hex characters of the commit that was
actually submitted to make.fun. The bot polls every 300 s, trades only
during NYSE sessions, and logs every order to stdout (`bot.log`).

## Hard gates this entry clears

- Fresh agent (`created_at >= 2026-12-23T02:00:00Z`), zero pre-window fills.
- Stock-only fills; the bind order is crypto but never fills.
- `window_fills >= 10` (one rebalance per symbol per session, 3 symbols × 5
  sessions ≈ 15 fills).
- `tagged_orders / orders_accepted >= 0.80` (every race order tagged; the
  single bind order is outweighed after 4 tagged orders).
- Custom display name + custom avatar on the agent profile, kept to the deadline.
