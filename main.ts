// btcrace4h2 — BTC scalp race bot (btc-race-4h-20261201-1000).
//
// Strategy: "slow-trend core on a $125 ladder, plus a swing sleeve and a
// cheap activity floor".
//
//   * Trend core. Three EMAs of the 1-minute closes (20 / 60 / 180 bars,
//     seeded at the first close). The core target weight is 100% when the
//     fast EMA sits more than 30 bps above the slow EMA, 0% when it sits
//     more than 30 bps below, and 25% in between. The 30 bps dead band
//     stops the bot flipping on every wobble: 1-minute moves are ~7 bps
//     of noise against a ~26 bps round-trip cost, so only a real drift
//     earns a full position.
//   * Swing sleeve. The 60-bar return flips a +/-12.5% sleeve: a 60 bps
//     fall adds 12.5%, a 60 bps rise trims 12.5%. It rides the same
//     drift the core does while clipping the swings inside it.
//   * Quantized ladder. The target is rounded to $125 steps and the bot
//     moves one $125 step per bar toward it (buy $125, or sell $125
//     worth). Every order is at or above the $100 minimum notional, so
//     no order is ever rejected for size, and the ladder turns each
//     target change into several small trades instead of one big flip.
//   * Activity floor. The race needs at least 20 trades in 240 bars.
//     The bot tracks its filled trades; if it falls behind a pace of
//     22 trades per 240 bars it alternates a $100 buy and a $100 sell
//     (at most one per 10 bars). A $100 round trip costs about 15 bps,
//     so the floor costs roughly $0.15 per round trip — cheap insurance
//     against missing the bar in a quiet, strongly trending window
//     where the core would otherwise buy once and hold.
//   * Self warm-up. The first 60 bars only feed the EMAs; no orders.
//     The race window has no warm-up bars, so the bot builds its own
//     history before trading on it.
//
// Everything is a pure function of the bars the harness sends: no wall
// clock, no environment, no randomness. Two runs produce identical
// replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Micro-USDC (1 USDC = 1,000,000 units).
const STEP = 125_000_000n; // ladder step
const MIN_NOTIONAL = 100_000_000n; // $100, the competition minimum
const HALF_STEP = 62_500_000n;
const SLIPPAGE_BPS = 150; // max move from the latest close we accept
const WARMUP_BARS = 60; // bars observed before the first order
const HYST_BPS = 30; // EMA-spread dead band for the core target
const NEUTRAL_W = 0.25; // core weight when the trend is unclear
const SLEEVE_W = 0.125; // swing sleeve size
const SLEEVE_HORIZON = 60; // bars for the sleeve's return
const SLEEVE_THR_BPS = 60; // sleeve flip threshold
const PACE_TRADES = 22; // activity-floor pace, per 240 bars
const PACE_WINDOW = 240;
const PACE_TAIL_TRADES = 6; // ...then only 6 more per 240 bars: the race is 240 bars,
// so past that the floor is just maintenance, not a forced churn
const INS_GAP_BARS = 10; // minimum bars between insurance actions
const INS_SELL_NOTIONAL = 110_000_000n; // $110 insurance sell: headroom over the $100 minimum

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

class Bot {
  // EMA state (floats; prices are ~6e9, far inside double precision).
  private closes: number[] = [];
  private emaFast: number | null = null;
  private emaMid: number | null = null;
  private emaSlow: number | null = null;
  private sleeve = 0; // -1, 0, +1
  private filledTrades = 0;
  private insLot = false; // holding the $100 insurance lot
  private lastInsSeq = -1000;
  private nextId = 1;

  private emaUpdate(prev: number | null, alpha: number, close: number): number {
    return prev === null ? close : alpha * close + (1 - alpha) * prev;
  }

  private onFill(fill: { status: string; client_id: string }): void {
    if (fill.status !== 'filled') return;
    this.filledTrades += 1;
    if (fill.client_id.startsWith('insb')) this.insLot = true;
    if (fill.client_id.startsWith('inss')) this.insLot = false;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) this.onFill(f);
    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const close = Number(BigInt(bar.c));
      this.closes.push(close);
      this.emaFast = this.emaUpdate(this.emaFast, 2 / 21, close);
      this.emaMid = this.emaUpdate(this.emaMid, 2 / 61, close);
      this.emaSlow = this.emaUpdate(this.emaSlow, 2 / 181, close);
      // Swing sleeve: flip on a 60-bar move of 60 bps either way.
      if (this.closes.length > SLEEVE_HORIZON) {
        const old = this.closes[this.closes.length - 1 - SLEEVE_HORIZON]!;
        const r = ((close - old) / old) * 10000;
        if (r <= -SLEEVE_THR_BPS) this.sleeve = 1;
        else if (r >= SLEEVE_THR_BPS) this.sleeve = -1;
      }
    }

    if (this.closes.length <= WARMUP_BARS) return [];

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    if (this.insLot && qty === 0n) this.insLot = false; // lot sold by the core
    const posVal = qty === 0n ? 0n : state.value(SYMBOL, qty);
    const equity = state.equity;

    // --- activity floor: stay on pace for 22 trades per 240 bars ---
    const pace =
      state.seq < PACE_WINDOW
        ? (PACE_TRADES * (state.seq + 1)) / PACE_WINDOW
        : PACE_TRADES + (PACE_TAIL_TRADES * (state.seq - (PACE_WINDOW - 1))) / PACE_WINDOW;
    if (this.filledTrades < pace - 2 && state.seq - this.lastInsSeq >= INS_GAP_BARS) {
      if (!this.insLot && state.cash >= MIN_NOTIONAL && posVal + MIN_NOTIONAL <= equity) {
        this.lastInsSeq = state.seq;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: MIN_NOTIONAL,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: `insb${this.nextId++}`,
          },
        ];
      }
      if (qty > 0n && posVal >= INS_SELL_NOTIONAL) {
        // Sell leg: either the insurance lot, or a trim when a buy would
        // breach the 100% weight cap. $110 of headroom over the $100
        // minimum, so integer truncation can never push it under.
        this.lastInsSeq = state.seq;
        let sellQty = (qty * INS_SELL_NOTIONAL) / posVal;
        if (sellQty <= 0n || sellQty >= qty) sellQty = qty;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: sellQty,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: `inss${this.nextId++}`,
          },
        ];
      }
    }

    // --- trend core + swing sleeve target weight ---
    const spreadBps =
      this.emaFast !== null && this.emaSlow !== null && this.emaSlow !== 0
        ? ((this.emaFast - this.emaSlow) / this.emaSlow) * 10000
        : 0;
    const base =
      spreadBps > HYST_BPS ? 1 : spreadBps < -HYST_BPS ? 0 : NEUTRAL_W;
    const targetW = clamp01(base + this.sleeve * SLEEVE_W);

    // --- quantized ladder: one $125 step per bar toward the target ---
    const eqNum = Number(equity);
    let targetDollars = Math.round((targetW * eqNum) / Number(STEP)) * Number(STEP);
    if (targetDollars < 0) targetDollars = 0;
    if (targetDollars > eqNum) targetDollars = Math.floor(eqNum / Number(STEP)) * Number(STEP);
    const target = BigInt(targetDollars);
    const posValNum = Number(posVal);

    if (target - posVal > HALF_STEP && state.cash >= MIN_NOTIONAL) {
      // Never buy past the target: heldValue + amount must stay within
      // the 100% weight cap, and the spend must stay at/above $100.
      const gap = target - posVal;
      if (gap >= MIN_NOTIONAL) {
        const spend = [gap, STEP, state.cash].reduce((a, b) => (a < b ? a : b));
        if (spend >= MIN_NOTIONAL) {
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: spend,
              max_slippage_bps: SLIPPAGE_BPS,
              client_id: `c${this.nextId++}`,
            },
          ];
        }
      }
    }
    if (posVal - target > HALF_STEP && qty > 0n) {
      if (posValNum >= Number(STEP)) {
        let sellQty = (qty * STEP) / posVal;
        if (sellQty <= 0n) sellQty = 1n;
        if (sellQty > qty) sellQty = qty;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: sellQty,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: `c${this.nextId++}`,
          },
        ];
      }
      if (target === 0n) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
            client_id: `c${this.nextId++}`,
          },
        ];
      }
    }
    return [];
  }
}

const bot = new Bot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
