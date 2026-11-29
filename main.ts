// BTC Race Bot — 24h edition.
//
// Long-only bot for the cbBTC/USDC one-minute replay. It runs two legs
// against a single position and never touches anything else:
//
//   * a slow leg that rides 45-minute momentum in two tranches, and
//   * a fast leg that scalps $100 dips and flips them on small bounces.
//
// Everything is decided from the closes the harness has already sent; no
// clock, no randomness, no network, no files. The same bars always give
// the same replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const TICKER = 'CBBTC';

// Quote units are micro-USDC, so $1 is 1_000_000n.
const ONE_DOLLAR = 1_000_000n;
const SCALP_TICKET = 100n * ONE_DOLLAR; // what one scalp buy spends
const SCALP_SELL_WORTH = 101n * ONE_DOLLAR; // cap on a scalp sell, by value

// Slow leg, in basis points of the 45-bar return.
const MOMENTUM_SPAN = 45; // bars back for the momentum read
const FIRST_TRANCHE_BP = 40; // +0.4%: buy with half the free cash
const SECOND_TRANCHE_BP = 70; // +0.7%: buy with the rest of the cash
const MOMENTUM_EXIT_BP = -80; // below -0.8%: dump the whole slow leg

// Fast leg, in basis points of the one-bar return.
const SCALP_DIP_BP = 7; // a normal minute down 7bp or more: buy
const SCALP_RISE_BP = 14; // a minute up 14bp or more: sell
const SCALP_MAX_HOLD = 30; // or sell once held this many bars
const RELAXED_DIP_BP = 2; // behind pace: buy on a 2bp dip
const RELAXED_HOLD = 6; // behind pace: sell after 6 bars held
const PATIENT_DIP_BP = 5; // ahead of pace: wait for a 5bp dip

// Pace keeper: aim for this many scalp buys per rolling window.
const PACE_TARGET = 6;
const PACE_WINDOW = 240; // bars

const SLIPPAGE_CAP_BP = 100; // max slippage allowed on any order

// How many quote units of the asset $101 buys at `price`, i.e. the
// quantity a scalp sell asks for (never more than the leg actually holds).
function qtyForWorth(state: BarsState, price: bigint, worth: bigint): bigint {
  const meta = state.symbols.get(TICKER);
  if (meta === undefined) return 0n;
  const numerator = worth * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const denominator = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return numerator / denominator;
}

class RaceBot {
  // Every close seen so far, oldest first, including warm-up bars.
  private closes: bigint[] = [];
  // Quantities currently held by each leg (fills only — nothing is
  // booked until the harness reports the fill).
  private slowQty = 0n;
  private fastQty = 0n;
  // 0 = slow leg empty, 1 = first tranche in, 2 = fully in.
  private slowStage = 0;
  // Seq of the batch that reported the live scalp buy's fill, -1 if none.
  private fastBoughtAt = -1;
  // Seqs of scalp buys that filled, for the pace keeper.
  private fastBuySeqs: number[] = [];

  // Dip trigger and hold cap for the fast leg, picked from where the
  // scalp count sits against its target over the trailing window:
  // behind pace it chases dips and flips fast, ahead of pace it waits
  // for a deeper dip, on pace it runs the standard settings.
  private paceSettings(seq: number): { dipTrigger: number; holdLimit: number } {
    const recentBuys = this.fastBuySeqs.filter((s) => seq - s < PACE_WINDOW).length;
    if (recentBuys < PACE_TARGET) return { dipTrigger: RELAXED_DIP_BP, holdLimit: RELAXED_HOLD };
    if (recentBuys > PACE_TARGET) return { dipTrigger: PATIENT_DIP_BP, holdLimit: SCALP_MAX_HOLD };
    return { dipTrigger: SCALP_DIP_BP, holdLimit: SCALP_MAX_HOLD };
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const close = state.close(TICKER);
    if (close === null) return [];
    this.closes.push(close);

    // Book the fills the harness reports on this batch before deciding
    // anything: a leg only exists once its buy actually filled.
    for (const fill of batch.fills) {
      if (fill.symbol !== TICKER || fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('slow-')) {
        if (fill.side === 'buy') {
          this.slowQty += BigInt(fill.qty);
          this.slowStage = fill.client_id.startsWith('slow-1-') ? 1 : 2;
        } else {
          this.slowQty -= BigInt(fill.qty);
          if (this.slowQty <= 0n) {
            this.slowQty = 0n;
            this.slowStage = 0;
          }
        }
      } else if (fill.client_id.startsWith('fast-')) {
        if (fill.side === 'buy') {
          this.fastQty += BigInt(fill.qty);
          this.fastBoughtAt = state.seq;
          this.fastBuySeqs.push(state.seq);
        } else {
          this.fastQty -= BigInt(fill.qty);
          if (this.fastQty <= 0n) {
            this.fastQty = 0n;
            this.fastBoughtAt = -1;
          }
        }
      }
    }
    // A slow-leg sell empties the leg; the fill above already took the
    // quantity out, so reset the stage here.
    if (this.slowQty === 0n) this.slowStage = 0;

    // Warm-up bars build history only; nothing trades on them.
    if (state.warmingUp) return [];
    if (this.closes.length <= MOMENTUM_SPAN) return [];

    const now = this.closes[this.closes.length - 1]!;
    const prev = this.closes[this.closes.length - 2]!;
    const monthAgo = this.closes[this.closes.length - 1 - MOMENTUM_SPAN]!;
    // Returns in basis points, integer math throughout.
    const oneBarBp = ((now - prev) * 10_000n) / prev;
    const slowBp = ((now - monthAgo) * 10_000n) / monthAgo;

    const orders: OrderInput[] = [];
    let spendable = state.cash; // cash left after the buys in this reply

    // ---- slow leg: exit first, then entries -------------------------
    if (this.slowQty > 0n && slowBp < BigInt(MOMENTUM_EXIT_BP)) {
      orders.push({
        side: 'sell',
        symbol: TICKER,
        qty: this.slowQty,
        max_slippage_bps: SLIPPAGE_CAP_BP,
        client_id: `slow-x-${state.seq}`,
      });
      // Quantity leaves the leg when the harness reports the fill, not
      // here — a rejected sell must leave the leg untouched.
    } else {
      if (this.slowStage === 0 && slowBp >= BigInt(FIRST_TRANCHE_BP)) {
        const first = spendable / 2n;
        if (first >= ONE_DOLLAR) {
          orders.push({
            side: 'buy',
            symbol: TICKER,
            notional_quote_units: first,
            max_slippage_bps: SLIPPAGE_CAP_BP,
            client_id: `slow-1-${state.seq}`,
          });
          spendable -= first;
        }
      }
      if (this.slowStage <= 1 && slowBp >= BigInt(SECOND_TRANCHE_BP)) {
        // Either the second tranche on its own, or both tranches at
        // once when momentum is already past the second trigger.
        const second = spendable;
        if (second >= ONE_DOLLAR) {
          orders.push({
            side: 'buy',
            symbol: TICKER,
            notional_quote_units: second,
            max_slippage_bps: SLIPPAGE_CAP_BP,
            client_id: `slow-2-${state.seq}`,
          });
          spendable -= second;
        }
      }
    }

    // ---- fast leg: paced dip-buying ----------------------------------
    const { dipTrigger, holdLimit } = this.paceSettings(state.seq);

    if (this.fastQty === 0n) {
      if (oneBarBp <= BigInt(-dipTrigger) && spendable >= SCALP_TICKET) {
        orders.push({
          side: 'buy',
          symbol: TICKER,
          notional_quote_units: SCALP_TICKET,
          max_slippage_bps: SLIPPAGE_CAP_BP,
          client_id: `fast-${state.seq}`,
        });
        spendable -= SCALP_TICKET;
      }
    } else {
      const heldFor = this.fastBoughtAt < 0 ? 0 : state.seq - this.fastBoughtAt;
      const ripe = oneBarBp >= BigInt(SCALP_RISE_BP) || heldFor >= holdLimit;
      if (ripe) {
        const ask = qtyForWorth(state, now, SCALP_SELL_WORTH);
        const qty = ask < this.fastQty ? ask : this.fastQty;
        if (qty > 0n) {
          orders.push({
            side: 'sell',
            symbol: TICKER,
            qty,
            max_slippage_bps: SLIPPAGE_CAP_BP,
            client_id: `fast-x-${state.seq}`,
          });
        }
      }
    }

    return orders;
  }
}

const bot = new RaceBot();
await runBars({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
