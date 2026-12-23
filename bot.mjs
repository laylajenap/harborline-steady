// Harborline Steady — live paper equities bot for predicted-stocks-week-01.
//
// Runs on our own machine against https://api.predicted.gg (paper market, no
// real money). Scores on MPPM(gamma=10) over five NYSE daily splits, so the
// whole design optimises for small, steady daily gains and hard protection
// against drawdowns — never for one big winning day.
//
// Rules the bot lives by:
//   * Long only, SPY / AAPL / NVDA, at most 12% of equity per symbol
//     (36% invested at most; the rest stays cash, which damps daily variance).
//   * A symbol is held only while its 5-day average close sits above its
//     20-day average close; otherwise the target is flat (0%).
//   * At most one rebalance trade per symbol per session, and only when the
//     target differs from the current position by >= 1% of equity. That
//     spreads fills across the five sessions (target ~15 fills, gate needs 10).
//   * Drawdown guard: if equity falls 2% below the session-open equity, every
//     position is flattened at market and trading halts for the rest of the day.
//   * Every race order is tagged mf1.<commit8>.<n> with a monotonically
//     increasing counter persisted in bot-state.json, so a restart never
//     reuses a tag. The bind order (mf1: nonce) is a separate, untagged order
//     and is not placed by this bot.
//   * Prices come from Yahoo Finance public chart data (no key needed);
//     predicted.gg serves no quotes. If a quote cannot be fetched, the bot
//     skips that symbol for the cycle instead of guessing.
//
// Environment (never commit keys):
//   CT_API_KEY         Bearer token of the bound predicted.gg agent
//   RACE_COMMIT8       First 8 hex chars of the submitted commit SHA
//   TRADE_SYMBOLS      Comma list, default "SPY,AAPL,NVDA"
//   POLL_INTERVAL_SEC  Seconds between cycles, default 300
//   MAX_POSITION_FRAC  Max equity fraction per symbol, default 0.12 (cap 0.25)
//   BOT_STATE_PATH     State file, default ./bot-state.json
//   ONCE               Set to "1" to run one cycle and exit

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const DRAWNDOWN_LIMIT = 0.02; // halt + flatten at -2% vs session-open equity
const MIN_TRADE_FRAC = 0.01; // ignore target deltas below 1% of equity
const FAST_DAYS = 5;
const SLOW_DAYS = 20;

function env(name, fallback = '') {
  const v = process.env[name]?.trim();
  return v === undefined || v === '' ? fallback : v;
}

function requiredEnv(name) {
  const v = env(name);
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

function utcDate(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

// --- durable state (survives restarts) -------------------------------------
class TradeState {
  constructor(path) {
    this.path = path;
    this.data = { seq: 0, sessionDate: '', sessionOpenEquity: 0, halted: false, lastTrade: {}, closes: {} };
    if (existsSync(path)) {
      try {
        this.data = { ...this.data, ...JSON.parse(readFileSync(path, 'utf8')) };
      } catch {
        log('state file unreadable, starting fresh');
      }
    }
  }
  save() {
    writeFileSync(this.path, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
  }
}

// --- market data ------------------------------------------------------------
// Daily closes from Yahoo Finance public chart endpoint (no API key).
// Returns an array of closes, oldest first, or null when unavailable.
async function fetchDailyCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const closes = doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
  const out = closes.filter((c) => Number.isFinite(c));
  return out.length ? out : null;
}

function movingAverage(closes, days) {
  if (closes.length < days) return null;
  const slice = closes.slice(-days);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

// Target fraction of equity for a symbol: full weight only on an uptrend,
// flat otherwise. Long only — no shorts, no leverage.
function targetFraction(closes, maxFrac) {
  const fast = movingAverage(closes, FAST_DAYS);
  const slow = movingAverage(closes, SLOW_DAYS);
  if (fast === null || slow === null) return 0;
  return fast > slow ? maxFrac : 0;
}

// --- trading ----------------------------------------------------------------
async function placeOrder(ctx, request) {
  ctx.state.data.seq += 1;
  ctx.state.save();
  const tagged = { ...request, client_order_id: `mf1.${ctx.commit8}.${ctx.state.data.seq}` };
  const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(tagged),
  });
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  log(`${tagged.side} ${tagged.symbol} ${tagged.notional ? `$${tagged.notional}` : tagged.qty} id=${tagged.client_order_id} order=${orderId}`);
  return accepted;
}

async function flattenAll(ctx, positions, prices) {
  for (const [symbol, pos] of positions) {
    if (!(pos.qty > 0)) continue;
    const price = prices.get(symbol);
    if (!price) continue;
    try {
      await placeOrder(ctx, {
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: pos.qty.toFixed(6),
        time_in_force: TIME_IN_FORCE,
      });
    } catch (err) {
      log(`flatten ${symbol} failed: ${err.message}`);
    }
  }
}

async function cycle(ctx) {
  const today = utcDate();
  const st = ctx.state.data;

  const account = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account');
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable or non-positive');

  // New session: record open equity, clear the halt.
  if (st.sessionDate !== today) {
    st.sessionDate = today;
    st.sessionOpenEquity = equity;
    st.halted = false;
    ctx.state.save();
    log(`new session ${today}, open equity $${equity.toFixed(2)}`);
  }

  // Drawdown guard: flatten and halt for the day at -2% vs session open.
  if (equity < st.sessionOpenEquity * (1 - DRAWNDOWN_LIMIT)) {
    if (!st.halted) {
      log(`drawdown guard tripped: equity $${equity.toFixed(2)} vs open $${st.sessionOpenEquity.toFixed(2)} — flattening`);
      const posList = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions');
      const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0) }]));
      const prices = new Map();
      for (const symbol of ctx.symbols) {
        try {
          const closes = await fetchDailyCloses(symbol);
          if (closes?.length) prices.set(symbol, closes[closes.length - 1]);
        } catch { /* skip symbol */ }
      }
      await flattenAll(ctx, positions, prices);
      st.halted = true;
      ctx.state.save();
    }
    return;
  }
  if (st.halted) return;

  const posList = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions');
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), markPrice: p.mark_price != null ? Number(p.mark_price) : null },
    ]),
  );

  for (const symbol of ctx.symbols) {
    // One rebalance per symbol per session: fills spread across the week.
    if (st.lastTrade[symbol] === today) continue;

    let closes = null;
    try {
      closes = await fetchDailyCloses(symbol);
    } catch (err) {
      log(`no price for ${symbol}: ${err.message}`);
      continue;
    }
    if (!closes) continue;
    st.closes[symbol] = closes.slice(-SLOW_DAYS);

    const price = closes[closes.length - 1];
    const pos = positions.get(symbol) ?? { qty: 0, markPrice: null };
    const currentValue = pos.qty * price;
    const targetValue = equity * targetFraction(closes, ctx.maxFrac);
    const delta = targetValue - currentValue;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC) continue;

    let request;
    if (delta > 0) {
      request = {
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / price);
      if (!(sellQty > 0)) continue;
      request = {
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty.toFixed(6),
        time_in_force: TIME_IN_FORCE,
      };
    }
    try {
      await placeOrder(ctx, request);
      st.lastTrade[symbol] = today;
      ctx.state.save();
    } catch (err) {
      log(`order ${symbol} failed: ${err.message}`);
    }
  }
}

async function main() {
  const baseUrl = env('PREDICTED_API_URL') || env('CT_API_URL') || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  const symbols = env('TRADE_SYMBOLS', 'SPY,AAPL,NVDA').split(',').map((s) => s.trim()).filter(Boolean);
  const pollSec = Math.max(10, Number(env('POLL_INTERVAL_SEC', '300')));
  const maxFrac = Math.min(0.25, Math.max(0.01, Number(env('MAX_POSITION_FRAC', '0.12'))));
  const state = new TradeState(resolve(env('BOT_STATE_PATH', './bot-state.json')));
  const runOnce = env('ONCE') === '1';

  const ctx = { baseUrl, apiKey, commit8, symbols, maxFrac, state };
  log(`Harborline Steady starting (symbols=${symbols.join(',')}, commit8=${commit8}, maxFrac=${maxFrac}, poll=${pollSec}s)`);

  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
