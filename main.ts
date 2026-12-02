// Scale Rider — a cbBTC/USDC swing bot for the make.fun BTC race (bars-replay/v1).
//
// Original strategy, designed from this edition's frozen dev window (1,440
// one-minute bars, 2026-12-01 18:00Z → 2026-12-02 18:00Z) and from the lessons
// of our two earlier BTC races (post-mortem #15 in lessons.md):
//
//   * The dev window drifts +2.87% (buy-and-hold nets +$25.28), but the 4h race
//     taught us a drifting window can flip: our Drift Rider's full-size
//     buy-and-hold core lost -$14.80 when the live window fell ~1.5%. So this
//     bot NEVER buys-and-holds. It only buys dips, and only while the longer
//     trend is not down.
//   * CORE (scale-in): while the 60-minute return is -50 bps or worse AND the
//     240-minute return is >= 0 (the 4-hour trend is flat or up — the FLAT
//     mode), buy 35% of equity per bar, cash permitting. The scale-in buys
//     cheaper as a dip deepens, and the trend filter keeps the bot flat through
//     real downtrends (on the dev window played backwards it trades only 8
//     times and still nets +$3.81).
//   * CORE EXIT: sell everything when the gain from the volume-weighted
//     average entry reaches +200 bps, or the loss reaches -100 bps (a hard
//     stop — no position is allowed to ride a reversal), or the position has
//     been held 360 bars. The hold clock restarts on every scale-in buy, so a
//     position that keeps being added to is not force-sold mid-dip.
//   * SLICES: to reach the 20-trade bar, trade $120 slices (above the $100
//     minimum notional) around the core, at most 12 round trips. A slice is
//     sold after a sharp 15-minute rise (>= 70 bps) or when the trade pace
//     falls behind the schedule needed for 20 trades and the 15-minute return
//     is not negative, and bought back after a >= 30 bps pullback from its
//     sell price or after 6 bars.
//
// Verified with the kit's own grade-local on the frozen dev window (the
// server's harness and fill model: 4 bps fee, 2 bps slippage, constant-product
// impact against each bar's open depth). Stress tests (same simulator, kit
// fill model): dev window reversed, dev window detrended to ~0 drift, the
// previous 24h dev window, and the 4h dev window — all positive. See the
// notes file beside this repo for every number.
//
// Determinism: all decisions use integer (bigint) arithmetic on the bars the
// harness sends — no floats, no wall clock, no environment, no randomness.
// Two runs on the same data produce the same orders. The bot reads one batch
// (one bar) per reply and answers with at most one order; every order caps
// slippage at 100 bps from the latest close it was decided on.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** One slice: $120, above the $100 minimum notional with margin for a 1-minute move. */
const SLICE_QUOTE = 120_000_000n;
/** At most this many slice round trips: core buys + 12 x 2 slice trades reach 20+. */
const MAX_ROUND_TRIPS = 12;
/** Bars of history the dip trigger looks back over. */
const DIP_LOOKBACK = 60;
/** The core scales in while the close falls this many bps over the lookback. */
const DIP_BPS = 50;
/** Bars of history the trend filter looks back over (the FLAT-mode gate). */
const TREND_LOOKBACK = 240;
/** Core buys only while the close over the trend lookback is at least this many bps. */
const TREND_MIN_BPS = 0;
/** Share of equity bought per bar while the dip persists (35%). */
const SCALE_IN_BPS = 3500;
/** The core sells in full when the gain from the average entry reaches this many bps. */
const CORE_SELL_GAIN_BPS = 200;
/** ... or when the loss from the average entry reaches this many bps (hard stop). */
const CORE_SELL_LOSS_BPS = 100;
/** ... or when the position has been held this many bars since the latest scale-in buy. */
const CORE_MAX_HOLD_BARS = 360;
/** Bars of history a slice sell looks back over for its rise trigger. */
const SELL_LOOKBACK = 15;
/** A slice sells after the close rises this many bps over the lookback. */
const SELL_RISE_BPS = 70;
/** A slice is bought back after the close falls this many bps under its sell price. */
const BUYBACK_DROP_BPS = 30;
/** Or after this many bars, whichever comes first. */
const BUYBACK_MAX_BARS = 6;
/** The trade pace aims for this many trades by this tradable bar. */
const PACE_BARS = 1440;
const TARGET_TRADES = 20;
/** Max slippage vs the latest close, in bps (the EMA baseline uses the same cap). */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

let symbol = 'CBBTC';
let qtyScale = 8;
let priceScale = 5;
let quoteScale = 6;
let minNotional = 100_000_000n;

/** Closes seen so far, oldest first, as raw price units (price_scale). */
const closes: bigint[] = [];
/** Filled orders counted so far (the final flatten does not count). */
let trades = 0;
/** Volume-weighted average entry price of the core position (raw price units). */
let entryPrice = 0n;
/** Sum of (fill price x fill qty) and of fill qty, for the average entry price. */
let entryPriceQty = 0n;
let entryQty = 0n;
/** Seq of the batch the latest scale-in buy was decided on (the hold clock). */
let entrySeq = 0;
/** Slice state: a slice is out between its sell fill and its buyback fill. */
let sliceOut = false;
let sliceRefClose = 0n;
let sliceSellSeq = 0;
let roundTrips = 0;
/** Monotonic counters so every client_id is unique even across rejected retries. */
let coreAttempts = 0;
let coreSellAttempts = 0;
let sellAttempts = 0;
let buyAttempts = 0;

/** The quantity of the symbol that $SLICE_QUOTE buys at `close` (truncated). */
function sliceQty(close: bigint): bigint {
  return (SLICE_QUOTE * 10n ** BigInt(qtyScale + priceScale)) / (close * 10n ** BigInt(quoteScale));
}

/** The latest close seen, or null when no bar has arrived yet. */
function latestClose(): bigint | null {
  return closes.length === 0 ? null : closes[closes.length - 1]!;
}

/** The close `lookback` bars ago, or null when not enough history exists. */
function closeAt(lookback: number): bigint | null {
  return closes.length <= lookback ? null : closes[closes.length - 1 - lookback]!;
}

/** Whether the close moved at least `bps` over the last `lookback` bars (bps may be negative). */
function movedAtLeast(lookback: number, bps: number): boolean {
  const then = closeAt(lookback);
  const now = latestClose();
  if (then === null || now === null) return false;
  return now * BPS >= then * (BPS + BigInt(bps));
}

/** Whether the close fell at least `bps` over the last `lookback` bars. */
function fellOver(lookback: number, bps: number): boolean {
  const then = closeAt(lookback);
  const now = latestClose();
  if (then === null || now === null) return false;
  return (then - now) * BPS >= then * BigInt(bps);
}

/** Whether the close fell at least `bps` under `ref` (both raw price units). */
function fellAtLeast(ref: bigint, bps: number): boolean {
  const now = latestClose();
  if (ref === 0n || now === null) return false;
  return (ref - now) * BPS >= ref * BigInt(bps);
}

await runBars({
  onHello(state) {
    const s = state.hello.symbols[0];
    if (s !== undefined) {
      symbol = s.symbol;
      qtyScale = s.qty_scale;
      priceScale = s.price_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First, fold in this batch's fills: only a fill proves an order landed.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      trades += 1;
      if (fill.side === 'buy' && fill.client_id.startsWith('core')) {
        // Scale-in buy: fold the fill into the volume-weighted average entry.
        const qty = BigInt(fill.qty);
        entryPriceQty += BigInt(fill.price) * qty;
        entryQty += qty;
        entryPrice = entryQty > 0n ? entryPriceQty / entryQty : 0n;
      }
      if (fill.side === 'sell' && fill.client_id.startsWith('coresell')) {
        entryPrice = 0n;
        entryPriceQty = 0n;
        entryQty = 0n;
        sliceOut = false;
      }
      if (fill.side === 'sell' && fill.client_id.startsWith('sell')) {
        sliceOut = true;
        sliceRefClose = latestClose() ?? 0n;
        sliceSellSeq = batch.seq;
      }
      if (fill.side === 'buy' && fill.client_id.startsWith('buy')) {
        sliceOut = false;
        roundTrips += 1;
      }
    }

    // Record this bar's close for the dip / trend / rise triggers (warm-up bars count).
    const close = state.close(symbol);
    if (close !== null) closes.push(close);

    // Warm-up batches carry history only: any order decided on one is rejected.
    if (state.warmingUp || close === null) return [];

    const held = state.positions.get(symbol);
    const heldQty = held === undefined ? 0n : held.qty;
    // Bar index inside the scored window (0-based), the pace schedule's clock.
    const barIndex = batch.seq - state.warmupBars;

    // 1. SLICE BUYBACK: the slice is out; buy it back on a pullback or on timeout.
    if (sliceOut) {
      const timedOut = batch.seq - sliceSellSeq >= BUYBACK_MAX_BARS;
      if (fellAtLeast(sliceRefClose, BUYBACK_DROP_BPS) || timedOut) {
        const notional = state.cash < SLICE_QUOTE ? state.cash : SLICE_QUOTE;
        if (notional >= minNotional) {
          buyAttempts += 1;
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `buy${buyAttempts}` }];
        }
      }
      return [];
    }

    // 2. CORE SELL: in full, on a +200 bps gain from the average entry, a -100 bps
    //    loss from it (hard stop), or after 360 bars since the latest scale-in buy.
    if (entryQty > 0n && heldQty > 0n) {
      const gainOk = close * BPS >= entryPrice * (BPS + BigInt(CORE_SELL_GAIN_BPS));
      const lossHit = close * BPS <= entryPrice * (BPS - BigInt(CORE_SELL_LOSS_BPS));
      const heldTooLong = batch.seq - entrySeq >= CORE_MAX_HOLD_BARS;
      if (gainOk || lossHit || heldTooLong) {
        coreSellAttempts += 1;
        return [{ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `coresell${coreSellAttempts}` }];
      }
    }

    // 3. SLICE SELL: after a sharp 15-minute rise, or when the trade pace falls
    //    behind the schedule for 20 trades and the 15-minute return is not negative.
    if (entryQty > 0n && roundTrips < MAX_ROUND_TRIPS && heldQty > 0n) {
      const need = Math.floor((TARGET_TRADES * barIndex) / PACE_BARS);
      const behindPace = trades < need;
      const rise = movedAtLeast(SELL_LOOKBACK, SELL_RISE_BPS);
      // Flat-or-up over the same lookback: a 0 bps move, via the shared helper.
      const flatOrUp = movedAtLeast(SELL_LOOKBACK, 0);
      if (rise || (behindPace && flatOrUp)) {
        const qty = sliceQty(close);
        if (qty > 0n && qty < heldQty && state.value(symbol, qty) >= minNotional) {
          sellAttempts += 1;
          return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sell${sellAttempts}` }];
        }
      }
    }

    // 4. CORE SCALE-IN: while the 60-minute return is -50 bps or worse AND the
    //    240-minute return is >= 0 (FLAT mode: never buy into a downtrend), buy
    //    35% of equity per bar. With too little history the trend filter passes.
    const trendOk = closes.length <= TREND_LOOKBACK || movedAtLeast(TREND_LOOKBACK, TREND_MIN_BPS);
    if (trendOk && fellOver(DIP_LOOKBACK, DIP_BPS)) {
      const amount = (state.equity * BigInt(SCALE_IN_BPS)) / BPS;
      const notional = amount < state.cash ? amount : state.cash;
      if (notional >= minNotional) {
        coreAttempts += 1;
        entrySeq = batch.seq;
        return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${coreAttempts}` }];
      }
    }

    return [];
  },
});
