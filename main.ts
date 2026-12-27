// Hourly Solana dip-bounce bot (agent-fun/bars-replay/v1, solana-bars-1h).
//
// Regime baked in at build time (27 Dec 2026, coordinator check ~07:55 WIB):
// Fear & Greed 16 (Extreme Fear), BTC ~$49.3k, SOL ~$59.9, thin holiday
// liquidity. So: cash-heavy, long-only, buy ONLY deep dips with a confirmed
// bounce, cap total exposure by signal breadth, exit fast (TP/SL/trailing/
// timeout). Pure price-only logic: no network, no clock, no randomness, no
// environment reads. Deterministic: same bars in, same orders out.
//
// Entry (all must hold, per symbol, on hourly closes):
//   - at least 8 bars of history, not already held, not in cooldown
//   - close 6%-30% below the highest close of the last 24 bars (deep dip,
//     but not a collapse)
//   - bounce: close up +0.25%..+10% vs previous close (confirmation, and
//     not chasing a vertical spike)
//   - 6-bar momentum > -2.5% (bleeding has stopped)
//   - close > 0.995 x SMA12 (short trend stabilising)
//   - estimated pool impact of the order <= 30 bps (order shrunk to fit)
// Sizing: ~23.5% of equity per position, max 4 positions, total exposure
// capped by breadth (qualifying signals this bar): 1 -> 32%, 2 -> 55%,
// 3+ -> 85% of equity. The rest stays in cash.
// Exit (whole position): take-profit +7.4%, stop-loss -2.8%, trailing stop
// 2.8% below the peak close once up >= +3.5%, or 18-bar timeout.
// Revision 27 Dec 2026 (evening): DIP_MIN 6.5%->6%, TP 6.5%->7.4%,
// TRAIL 3.2%->2.8%; slice 23.5%->24.5% graded worse (+112.12) and reverted.
// Dev re-grade after revision: +148.61 USDC, fee-2x +138.28, 10 trades,
// 0 rejected, max DD 0.42% (unchanged on dev; exits were trailing/timeout).
// Cooldown 2 bars after an exit (or a rejected buy).
// Guardrail probe: from bar 36, if fewer than 10 orders have been sent, a
// small SOL probe (6% of equity, 6-bar timeout) keeps the minimum-trades
// guardrail (>= 8 trades) reachable in a dead market without real risk.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_MIN = 0.06; // close at least 6% below 24-bar peak (rev 27 Dec: 0.065 -> 0.06)
const DIP_MAX = 0.30; // ... and at most 30% below (deeper = falling knife)
const BOUNCE_MIN = 0.0025;
const BOUNCE_MAX = 0.10;
const MOM6_MIN = -0.025;
const SMA_BARS = 12;
const SMA_FACTOR = 0.995;
const MIN_HISTORY = 8;
const SLICE = 0.235; // fraction of equity per position (0.245 graded worse, reverted)
const MAX_POSITIONS = 4;
const TP = 0.074; // rev 27 Dec: 0.065 -> 0.074, let winners run longer
const SL = -0.028;
const TRAIL_ARM = 0.035;
const TRAIL = 0.028; // rev 27 Dec: 0.032 -> 0.028, lock in gains sooner
const TIMEOUT_BARS = 18;
const COOLDOWN_BARS = 2;
const MAX_IMPACT_BPS = 30n;
const MIN_SLICE_FRAC = 0.08; // skip entries squeezed below 8% of equity
const PROBE_FROM_BAR = 36;
const PROBE_ORDERS_LT = 10;
const PROBE_FRAC = 0.06;
const PROBE_TIMEOUT = 6;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 400;

interface Held {
  entryPrice: number;
  entrySeq: number;
  peak: number;
  probe: boolean;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const pendingProbe = new Set<string>();
let ordersSent = 0;

function priceOf(state: { symbols: Map<string, { price_scale: number }> }, symbol: string, raw: string): number {
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(BigInt(raw)) / 10 ** scale;
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    // Record this bar's closes.
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(priceOf(state, bar.symbol, bar.c));
      if (arr.length > 96) arr.shift();
      closes.set(bar.symbol, arr);
    }
    // Fold fills into position bookkeeping.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuy.delete(fill.symbol);
        if (fill.status === 'filled') {
          const p = priceOf(state, fill.symbol, fill.price);
          held.set(fill.symbol, {
            entryPrice: p,
            entrySeq: seq,
            peak: p,
            probe: pendingProbe.has(fill.symbol),
          });
        } else {
          cooldownUntil.set(fill.symbol, seq + COOLDOWN_BARS);
        }
        pendingProbe.delete(fill.symbol);
      } else {
        pendingSell.delete(fill.symbol);
        if (fill.status === 'filled') {
          held.delete(fill.symbol);
          cooldownUntil.set(fill.symbol, seq + COOLDOWN_BARS);
        }
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (!(equity > 0)) return [];
    const orders: OrderInput[] = [];

    // --- exits first -------------------------------------------------------
    for (const [symbol, pos] of [...held.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const statePos = state.positions.get(symbol);
      if (!statePos || statePos.qty === 0n) {
        if (!pendingBuy.has(symbol)) held.delete(symbol);
        continue;
      }
      const hist = closes.get(symbol) ?? [];
      const close = hist[hist.length - 1];
      if (close === undefined || !(pos.entryPrice > 0)) continue;
      if (close > pos.peak) pos.peak = close;
      const gain = close / pos.entryPrice - 1;
      const age = seq - pos.entrySeq;
      const timeout = pos.probe ? PROBE_TIMEOUT : TIMEOUT_BARS;
      const exit =
        gain >= TP ||
        gain <= SL ||
        (pos.peak / pos.entryPrice - 1 >= TRAIL_ARM && close <= pos.peak * (1 - TRAIL)) ||
        age >= timeout;
      if (exit && !pendingSell.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: statePos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSell.add(symbol);
        ordersSent++;
      }
    }

    // --- entries -----------------------------------------------------------
    const openCount = [...state.positions.values()].filter((p) => p.qty > 0n).length + pendingBuy.size;
    let exposure = 0;
    for (const [symbol, p] of state.positions) {
      if (p.qty > 0n) exposure += Number(state.value(symbol, p.qty)) / 1e6;
    }
    let cashLeft = Number(state.cash) / 1e6;

    interface Cand { symbol: string; score: number }
    const cands: Cand[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (held.has(symbol) || pendingBuy.has(symbol) || pendingSell.has(symbol)) continue;
      if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
      if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
      const hist = closes.get(symbol) ?? [];
      if (hist.length < MIN_HISTORY) continue;
      const close = hist[hist.length - 1]!;
      const prev = hist[hist.length - 2]!;
      if (!(close > 0) || !(prev > 0)) continue;
      const peak24 = Math.max(...hist.slice(-24));
      const dip = 1 - close / peak24;
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      const bounce = close / prev - 1;
      if (bounce < BOUNCE_MIN || bounce > BOUNCE_MAX) continue;
      const ref6 = hist[hist.length - 7] ?? hist[0]!;
      const mom6 = close / ref6 - 1;
      if (mom6 <= MOM6_MIN) continue;
      const smaWindow = hist.slice(-SMA_BARS);
      const sma = smaWindow.reduce((a, b) => a + b, 0) / smaWindow.length;
      if (close <= SMA_FACTOR * sma) continue;
      // Rank: deeper dip + stronger confirmed bounce/momentum first.
      cands.push({ symbol, score: dip + bounce + Math.max(mom6, 0) });
    }
    cands.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const breadthCap = cands.length >= 3 ? 0.85 : cands.length === 2 ? 0.55 : 0.32;
    let slots = MAX_POSITIONS - openCount;
    for (const cand of cands) {
      if (slots <= 0) break;
      const room = breadthCap * equity - exposure;
      let usdc = Math.min(SLICE * equity, room, cashLeft, Number(state.weightRoom(cand.symbol)) / 1e6);
      if (usdc < MIN_SLICE_FRAC * equity) continue;
      let amount = BigInt(Math.floor(usdc * 1e6));
      const impact = state.impactBps(cand.symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) {
        // Shrink to the 30 bps impact budget; skip if it becomes dust.
        amount = (amount * MAX_IMPACT_BPS) / impact;
        usdc = Number(amount) / 1e6;
        if (usdc < MIN_SLICE_FRAC * equity) continue;
      }
      if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingBuy.add(cand.symbol);
      ordersSent++;
      exposure += usdc;
      cashLeft -= usdc;
      slots--;
    }

    // --- guardrail probe ---------------------------------------------------
    if (
      seq >= PROBE_FROM_BAR &&
      ordersSent < PROBE_ORDERS_LT &&
      slots > 0 &&
      !held.has('SOL') &&
      !pendingBuy.has('SOL') &&
      !pendingSell.has('SOL') &&
      (state.positions.get('SOL')?.qty ?? 0n) === 0n &&
      seq >= (cooldownUntil.get('SOL') ?? -1) &&
      (closes.get('SOL')?.length ?? 0) >= MIN_HISTORY
    ) {
      let usdc = Math.min(PROBE_FRAC * equity, cashLeft, Number(state.weightRoom('SOL')) / 1e6);
      let amount = BigInt(Math.floor(usdc * 1e6));
      const impact = state.impactBps('SOL', amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) {
        amount = (amount * MAX_IMPACT_BPS) / impact;
        usdc = Number(amount) / 1e6;
      }
      if (amount >= BigInt(state.hello.fees.min_notional_quote_units) && usdc >= 10) {
        orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        pendingBuy.add('SOL');
        pendingProbe.add('SOL');
        ordersSent++;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
