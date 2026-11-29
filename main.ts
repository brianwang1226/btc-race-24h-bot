// BTC trading bot (agent-fun/bars-replay/v1) — btc-race-24h-20261130-0200.
// Race a BTC trading bot live for 24 hours.
//
// Two legs, one position, all in CBBTC/USDC with $1,000 of paper money:
//
//  - CORE (two-tranche momentum): the dev window is mostly noise with one
//    big rally, so the core only buys on strong 45-minute momentum —
//    tranche 1 (half the free cash) when the 45-bar return tops +0.4%,
//    tranche 2 (the rest) when it tops +0.7% — and exits the whole core
//    when the 45-bar return falls under -0.8%. It stays flat through
//    chop and only rides real moves. (Standalone core: +$14.51 on dev.)
//  - OVERLAY (paced $100 scalp): the race needs trades, so a $100 scalp
//    cycles on 1-minute returns — buy a minute down 7 bps or more, sell
//    on a minute up 14 bps or more, or after 30 bars held. A pace keeper
//    counts filled trades against a target of 6 per 240 bars: behind pace
//    it buys on a 2 bp dip and sells after 6 bars, ahead of pace it waits
//    for a 5 bp dip. Each round trip costs about 15 bps at $100 size, so
//    the scalp is kept at the $100 minimum and the core keeps a $100 cash
//    reserve. The scalp is deliberately slow on this window: at the 4h
//    race's pace (26 per 240 bars) it bled ~$12 of fees into chop, while
//    the slower pace keeps 78 trades — well over the 20-trade bar —
//    for about $4.8 of fees.
//
// Everything is deterministic: closes only, no clock, no randomness, no
// network, no files. Sells are sized by notional (units worth $101 at the
// latest close) so a dip never pushes a partial sell under the $100
// minimum-notional floor, and no state changes until a fill is reported.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const RESERVE_QUOTE = 100_000_000n; // $100 kept in cash for the scalp leg
const SCALP_NOTIONAL = 100_000_000n; // $100 per scalp buy
const SCALP_SELL_NOTIONAL = 101_000_000n; // sell units worth $101 at the close
const MIN_NOTIONAL = 100_000_000n; // $100, the harness floor
const MAX_SLIPPAGE_BPS = 150; // 1.5%: widest 1-minute move on dev is ~1.03%

// Core: 45-bar return thresholds, as fractions.
const CORE_WINDOW = 45;
const CORE_ENTER_1 = 0.004;
const CORE_ENTER_2 = 0.007;
const CORE_EXIT = -0.008;

// Overlay: 1-minute return thresholds, in basis points.
const TARGET_TRADES_PER_240 = 6;
const OV_BUY_ON = 7;
const OV_BUY_BEHIND = 2;
const OV_BUY_AHEAD = 5;
const OV_SELL_BPS = 14;
const OV_HOLD_ON = 30;
const OV_HOLD_BEHIND = 6;
const OV_HOLD_AHEAD = 30;

type ScalpState = 'none' | 'buying' | 'held' | 'selling';

const closes: number[] = []; // raw close units; scale cancels in returns
let trades = 0; // filled orders, counted from the batches' fills
let orderNo = 1;

let coreQty = 0n; // filled core quantity
let coreTranche2 = false; // tranche 2 already bought
let corePending = false; // a core order is out, fill not yet seen
let scalp: ScalpState = 'none';
let scalpSince = -1_000_000; // seq the scalp buy filled on

function nextId(prefix: string): string {
  return `${prefix}-${orderNo++}`;
}

/** Smallest qty whose value at `close` (raw price units) is >= `notional`. */
function qtyForNotional(close: bigint, notional: bigint): bigint {
  // value(q, p) = q * p / 10^7, so q >= notional * 10^7 / p.
  return (notional * 10_000_000n + close - 1n) / close;
}

function ret45(): number {
  const n = closes.length;
  if (n <= CORE_WINDOW) return 0;
  return closes[n - 1] / closes[n - 1 - CORE_WINDOW] - 1;
}

function ret1(): number {
  const n = closes.length;
  if (n < 2) return 0;
  return closes[n - 1] / closes[n - 2] - 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold this batch's fills in first: state only changes on a fill.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      const id = fill.client_id;
      if (fill.status === 'filled') {
        trades++;
        const qty = BigInt(fill.qty);
        if (id.startsWith('t1-')) {
          coreQty += qty;
          corePending = false;
        } else if (id.startsWith('t2-')) {
          coreQty += qty;
          coreTranche2 = true;
          corePending = false;
        } else if (id.startsWith('cx-')) {
          coreQty -= qty;
          if (coreQty < 0n) coreQty = 0n;
          coreTranche2 = false;
          corePending = false;
        } else if (id.startsWith('s-')) {
          scalp = 'held';
        } else if (id.startsWith('sx-')) {
          scalp = 'none';
        }
      } else if (fill.status === 'rejected') {
        // The order never landed: free its leg to try again next bar.
        if (id.startsWith('t1-') || id.startsWith('t2-') || id.startsWith('cx-')) corePending = false;
        else if (id.startsWith('s-')) scalp = 'none';
        else if (id.startsWith('sx-')) scalp = 'held';
      }
    }

    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // a gap minute: decide nothing
    closes.push(Number(bar.c));

    const orders: (BuyInput | SellInput)[] = [];
    let spent = 0n; // buys decided in this reply, against the cash on hand
    const totalQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (coreQty > totalQty) coreQty = totalQty;

    // ---- core: two-tranche 45-bar momentum ----
    const r45 = ret45();
    if (coreQty > 0n && !corePending) {
      if (r45 < CORE_EXIT) {
        // Exit the core only; a held scalp rides on.
        let q = coreQty;
        if (state.value(SYMBOL, q) < MIN_NOTIONAL) q = totalQty;
        if (q > 0n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('cx') });
          corePending = true;
        }
      } else if (!coreTranche2 && r45 > CORE_ENTER_2) {
        const amt = state.cash - spent - RESERVE_QUOTE;
        if (amt >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('t2') });
          spent += amt;
          corePending = true;
        }
      }
    } else if (coreQty === 0n && !corePending && r45 > CORE_ENTER_1) {
      const amt = (state.cash - spent - RESERVE_QUOTE) / 2n;
      if (amt >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('t1') });
        spent += amt;
        corePending = true;
      }
    }

    // ---- overlay: paced $100 scalp on 1-minute returns ----
    const paceTarget = ((state.seq + 1) * TARGET_TRADES_PER_240) / 240;
    const behind = trades < paceTarget - 1;
    const ahead = trades > paceTarget + 2;
    const buyBps = behind ? OV_BUY_BEHIND : ahead ? OV_BUY_AHEAD : OV_BUY_ON;
    const holdBars = behind ? OV_HOLD_BEHIND : ahead ? OV_HOLD_AHEAD : OV_HOLD_ON;
    const r1bps = ret1() * 10_000;
    if (scalp === 'none') {
      const cashLeft = state.cash - spent;
      if (r1bps <= -buyBps && cashLeft >= SCALP_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SCALP_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('s') });
        scalp = 'buying';
        scalpSince = state.seq; // hold time counts from the buy decision, like the backtest
      }
    } else if (scalp === 'held') {
      if (r1bps >= OV_SELL_BPS || state.seq - scalpSince >= holdBars) {
        const close = state.close(SYMBOL);
        if (close !== null && totalQty > 0n) {
          let q = qtyForNotional(close, SCALP_SELL_NOTIONAL);
          if (q > totalQty) q = totalQty;
          if (q > 0n) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('sx') });
            scalp = 'selling';
          }
        }
      }
    }
    return orders;
  },
});
