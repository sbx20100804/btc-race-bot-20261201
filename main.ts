// btc-race-bot-20261201: a disciplined 1-minute-bar scalper for cbBTC/USDC.
//
// Strategy (long only, paper money, replayed bars — no real money, no exchange,
// no network, no clock, no randomness; every decision is a pure function of the
// bars seen so far, so two runs on the same bars produce the same orders):
//
//   - Core trend position: a slow, confirmed regime. Bullish only when the
//     60-bar return tops +0.8% AND EMA(8) sits above EMA(32); bearish when the
//     60-bar return is under -0.8% AND EMA(8) sits below EMA(32); otherwise the
//     regime is sticky — it only changes on a confirmed move, so chop does not
//     whipsaw it. The core (700 USDC) is built and exited in 100-USDC slices,
//     one per bar: slicing keeps each fill's price impact tiny (a 100-USDC fill
//     moves its own price ~1-2 bps against this pool, vs ~14 bps at full size)
//     and each slice counts as its own trade toward the 20-trade guardrail.
//     A 1.5% trailing stop from the peak since entry exits the core.
//   - Sleeve: up to two 100-USDC swing slices, traded on 15-bar returns in
//     either regime while flat or invested — buy a dip (15-bar return under
//     -0.25%) or buy strength (over +0.25%), sell on a 15-bar reversal under
//     -0.3%, at +0.8% take-profit, or at -0.5% stop-loss. Small slices keep
//     the round-trip cost near 15 bps, so the sleeve only needs a modest
//     wiggle to pay for itself, and it keeps the bot active (and above the
//     20-trade bar) in flat windows where the core sits out.
//   - Risk: at most one order per bar; buys never exceed the cash on hand;
//     sells are at least 100 USDC unless they empty the position; every order
//     caps slippage at 1% past the close it was decided on.
//
// Costs, for reference: a full-size round trip pays ~26-40 bps in fees (4 bps
// per fill), modelled slippage (2 bps) and pool impact, so a trade has to
// catch a move larger than that — which is why the core only moves on
// confirmed multi-hour trends and the sleeve only on 15-bar swings.

import { runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** 100 USDC in quote units (USDC has 6 decimals). */
const SLICE_QUOTE_UNITS = 100_000_000n;
/** Core target: 500 USDC of exposure. */
const CORE_TARGET_UNITS = 700_000_000n;
/** 1% past the close the order was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Regime: 60-bar return beyond +/-0.8% with EMA(8)/EMA(32) agreeing. */
const MOM_BARS = 60;
const MOM_THR = 0.008;
const FAST_SPAN = 8;
const SLOW_SPAN = 32;
/** Trailing stop: 1.5% under the peak close since the regime turned. */
const TRAIL = 0.015;
/** Sleeve: 15-bar swings, at most 2 slices open. */
const SWING_BARS = 15;
const SWING_MAX = 2;
const SWING_BUY_DIP = -0.003;
const SWING_BUY_STRENGTH = 0.003;
const SWING_SELL_REVERSAL = -0.003;
const SWING_TP = 0.008;
const SWING_SL = -0.005;

type Phase = 'FLAT' | 'BUILDING' | 'INVESTED' | 'EXITING';

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

const closes: number[] = [];
const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };

let regime = 0; // -1 bearish, 0 none, 1 bullish
let phase: Phase = 'FLAT';
let peak = 0; // peak close since the regime turned / the core was built
let orderNo = 0;
/** Bookkeeping split of the single position, reconciled from fills. */
let coreQty = 0n;
let sleeveQty = 0n;
/** Executed prices of the open sleeve slices, oldest first. */
const sleeveEntries: number[] = [];

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Quantity of the symbol worth `valueUnits` quote units at `price` (raw units). */
function qtyForValue(valueUnits: bigint, price: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale),
  // with quote_scale 6, qty_scale 8, price_scale 5:
  // qty = value * 10^13 / (price * 10^6) = value * 10^7 / price.
  return (valueUnits * 10_000_000n) / price;
}

function buySlice(): BuyInput {
  orderNo += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${orderNo}` };
}

function buySleeve(): BuyInput {
  orderNo += 1;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sw-${orderNo}` };
}

/** One 100-USDC slice of the position, or the whole position when smaller. */
function sellSlice(state: BarsState): SellInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  let qty = qtyForValue(SLICE_QUOTE_UNITS, close);
  if (qty > held.qty) qty = held.qty;
  if (qty === 0n) return null;
  // Below the minimum notional only when emptying the position: the
  // integer division above truncates, so a slice computed at exactly 100
  // USDC can value a hair under it — bump it up until it clears the bar.
  while (qty < held.qty && state.value(SYMBOL, qty) < SLICE_QUOTE_UNITS) qty += 1n;
  orderNo += 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${orderNo}` };
}

/** Sell one sleeve slice (100 USDC worth, or the whole sleeve when smaller). */
function sellSleeve(state: BarsState): SellInput | null {
  const close = state.close(SYMBOL);
  if (close === null || sleeveQty === 0n) return null;
  let qty = qtyForValue(SLICE_QUOTE_UNITS, close);
  if (qty > sleeveQty) qty = sleeveQty;
  if (qty === 0n) return null;
  // Same truncation guard as sellSlice: bump to clear the 100-USDC bar.
  while (qty < sleeveQty && state.value(SYMBOL, qty) < SLICE_QUOTE_UNITS) qty += 1n;
  orderNo += 1;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sw-${orderNo}` };
}

function reconcile(fills: Fill[]): void {
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    const q = BigInt(f.qty);
    if (f.client_id.startsWith('core-')) {
      if (f.side === 'buy') {
        coreQty += q;
      } else {
        const take = q < coreQty ? q : coreQty;
        coreQty -= take;
        sleeveQty -= q - take;
      }
    } else if (f.client_id.startsWith('sw-')) {
      if (f.side === 'buy') {
        sleeveQty += q;
        sleeveEntries.push(Number(f.price));
      } else {
        const take = q < sleeveQty ? q : sleeveQty;
        sleeveQty -= take;
        coreQty -= q - take;
        sleeveEntries.pop();
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    reconcile(batch.fills);
    const bar = batch.bars.find((b: Bar) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    stepEma(fast, close);
    stepEma(slow, close);
    if (state.warmingUp) return [];
    if (closes.length < Math.max(MOM_BARS, SLOW_SPAN)) return [];

    // --- regime: 60-bar momentum confirmed by the EMA alignment (sticky) ---
    const mom = (close - closes[closes.length - 1 - MOM_BARS]!) / closes[closes.length - 1 - MOM_BARS]!;
    let next = regime;
    if (fast.value !== null && slow.value !== null) {
      if (mom > MOM_THR && fast.value > slow.value) next = 1;
      else if (mom < -MOM_THR && fast.value < slow.value) next = -1;
    }
    if (next !== regime) {
      regime = next;
      peak = close;
      if (regime === 1 && phase === 'FLAT') phase = 'BUILDING';
      else if (regime === -1 && (phase === 'BUILDING' || phase === 'INVESTED')) phase = 'EXITING';
    }
    if (phase === 'FLAT' && regime === 1) phase = 'BUILDING';

    const equity = state.equity;
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const positionValue = state.value(SYMBOL, heldQty);
    const coreValue = state.value(SYMBOL, coreQty);

    // --- sleeve: 15-bar swing slices, while flat or invested ---
    if (phase === 'FLAT' || phase === 'INVESTED') {
      const r15 = closes.length > SWING_BARS
        ? (close - closes[closes.length - 1 - SWING_BARS]!) / closes[closes.length - 1 - SWING_BARS]!
        : 0;
      if (sleeveQty > 0n && sleeveEntries.length > 0) {
        const entry = sleeveEntries[sleeveEntries.length - 1]!;
        if (r15 < SWING_SELL_REVERSAL || close >= entry * (1 + SWING_TP) || close <= entry * (1 + SWING_SL)) {
          const sell = sellSleeve(state);
          if (sell !== null) return [sell];
        }
      }
      if (sleeveEntries.length < SWING_MAX && state.cash >= SLICE_QUOTE_UNITS && positionValue < (equity * 98n) / 100n) {
        if (r15 < SWING_BUY_DIP || r15 > SWING_BUY_STRENGTH) return [buySleeve()];
      }
    }

    // --- core: build / hold / exit in 100-USDC slices ---
    if (phase === 'BUILDING') {
      if (heldQty > 0n && close > peak) peak = close;
      if (coreValue >= (CORE_TARGET_UNITS * 99n) / 100n || (state.cash < SLICE_QUOTE_UNITS && coreQty > 0n)) {
        phase = 'INVESTED';
        return [];
      }
      if (state.cash >= SLICE_QUOTE_UNITS) return [buySlice()];
      return [];
    }
    if (phase === 'INVESTED') {
      if (close > peak) peak = close;
      if (close < peak * (1 - TRAIL)) {
        phase = 'EXITING';
        const sell = sellSlice(state);
        return sell === null ? [] : [sell];
      }
      return [];
    }
    if (phase === 'EXITING') {
      if (heldQty > 0n) {
        const sell = sellSlice(state);
        return sell === null ? [] : [sell];
      }
      phase = 'FLAT';
      return [];
    }
    return [];
  },
});
