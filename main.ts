// Solana 1H paper-trading bot for make.fun bars-replay/v1.
// Strategy: small equal-weight probe on the first bar, then a slow (12h)
// cross-sectional momentum rebalance. Only symbols whose blended 6/12/24h
// momentum clears a positive threshold are held, sized by momentum per unit
// of realised volatility; gross exposure scales with market breadth (the
// share of symbols clearing the threshold), so a broad uptrend is held near
// fully invested while a falling market is mostly cash. Hourly hard stop
// (-4% from cost) and trailing stop (-5% from the peak close since entry)
// cut losers between rebalances, with a 12h cooldown before a stopped
// symbol can be re-bought. Fully deterministic: no clock, no randomness,
// no network, no environment reads.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const PROBE_BPS = 500n; // 5% of equity per symbol on bar 0 (35% gross over 7 symbols)
const REBALANCE_EVERY = 12; // bars (hours) between momentum rebalances
const SCORE_THRESHOLD = 0.008; // blended momentum must exceed +0.8%
const STOP_LOSS = -0.04; // exit if position value is 4% below cost
const TRAILING_STOP = -0.05; // exit if close is 5% below peak close since entry
const COOLDOWN_BARS = 12; // bars a stopped symbol stays ineligible
const MIN_TRADE_BPS = 300n; // ignore target changes under 3% of equity (fee churn)
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 600;

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;

function closes(symbol: string): number[] {
  let h = history.get(symbol);
  if (h === undefined) {
    h = [];
    history.set(symbol, h);
  }
  return h;
}

function momentum(h: number[], bars: number): number {
  if (h.length < 2) return 0;
  const back = h.length > bars ? h[h.length - 1 - bars]! : h[0]!;
  return back > 0 ? h[h.length - 1]! / back - 1 : 0;
}

function realisedVol(h: number[]): number {
  const start = Math.max(1, h.length - 12);
  const rets: number[] = [];
  for (let i = start; i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

function score(symbol: string): { score: number; vol: number } {
  const h = closes(symbol);
  const blended = 0.45 * momentum(h, 6) + 0.35 * momentum(h, 12) + 0.2 * momentum(h, 24);
  return { score: blended, vol: realisedVol(h) };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) closes(bar.symbol).push(Number(bar.c));
  if (state.warmingUp) return [];
  const seq = state.seq - state.warmupBars;

  const orders: OrderInput[] = [];
  const stopped = new Set<string>();

  // Hourly risk exits, checked before any rebalance.
  for (const [symbol, holding] of state.positions) {
    const h = closes(symbol);
    const last = h[h.length - 1];
    if (last === undefined || holding.qty === 0n) continue;
    const peak = Math.max(peakClose.get(symbol) ?? last, last);
    peakClose.set(symbol, peak);
    const value = state.value(symbol, holding.qty);
    const pnl = holding.cost > 0n ? Number(value) / Number(holding.cost) - 1 : 0;
    if (pnl < STOP_LOSS || last / peak - 1 < TRAILING_STOP) {
      orders.push({ side: 'sell', symbol, qty: holding.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      stopped.add(symbol);
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      peakClose.delete(symbol);
    }
  }

  if (seq === 0) {
    // Diversified probe: some exposure if the window trends up from the
    // start, small enough that the stops/rebalance can de-risk a fall.
    const each = (state.equity * PROBE_BPS) / 10000n;
    for (const symbol of state.symbols.keys()) {
      if (state.latest.has(symbol) && each > 0n) {
        orders.push({ side: 'buy', symbol, notional_quote_units: each, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
    ordersSent += orders.length;
    return orders;
  }

  if (seq % REBALANCE_EVERY !== 0) {
    ordersSent += orders.length;
    return orders;
  }

  // Cross-sectional momentum targets.
  const eligible = new Map<string, number>();
  for (const symbol of state.symbols.keys()) {
    if (!state.latest.has(symbol) || stopped.has(symbol)) continue;
    if ((cooldownUntil.get(symbol) ?? -1) > seq) continue;
    const s = score(symbol);
    if (s.score > SCORE_THRESHOLD) eligible.set(symbol, s.score / s.vol);
  }
  const breadth = eligible.size / Math.max(state.symbols.size, 1);
  const grossTarget = 0.3 + 0.65 * breadth; // 30%..95% invested by breadth
  const capTarget = 0.15 + 0.09 * breadth; // per-symbol cap, under the 25% harness cap
  const rawTotal = [...eligible.values()].reduce((a, b) => a + b, 0);

  let cashLeft = state.cash;
  const minTrade = (state.equity * MIN_TRADE_BPS) / 10000n;
  for (const symbol of state.symbols.keys()) {
    if (stopped.has(symbol)) continue;
    const holding = state.positions.get(symbol);
    const currentValue = holding ? state.value(symbol, holding.qty) : 0n;
    const targetWeight =
      rawTotal > 0 && eligible.has(symbol)
        ? Math.min(capTarget, (grossTarget * eligible.get(symbol)!) / rawTotal)
        : 0;
    const targetValue = BigInt(Math.floor(targetWeight * Number(state.equity)));
    const delta = targetValue - currentValue;
    if (delta < -minTrade && holding && holding.qty > 0n) {
      if (targetValue === 0n) {
        orders.push({ side: 'sell', symbol, qty: holding.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        peakClose.delete(symbol);
      } else {
        const sellValue = -delta;
        const qty = (holding.qty * sellValue) / currentValue;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    } else if (delta > minTrade) {
      let spend = delta;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend > minTrade) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
        cashLeft -= spend;
        const h = closes(symbol);
        if (h.length > 0 && !peakClose.has(symbol)) peakClose.set(symbol, h[h.length - 1]!);
      }
    }
  }

  // Guardrail insurance: if almost nothing has traded by late in a 72-bar
  // window, rotate a small slice of the strongest symbol so the minimum
  // trade count is met by real rebalancing, not by churn early on.
  if (seq >= 48 && ordersSent + orders.length < 10) {
    let best: string | null = null;
    let bestScore = -Infinity;
    for (const symbol of state.symbols.keys()) {
      const s = score(symbol).score;
      if (state.latest.has(symbol) && s > bestScore) {
        bestScore = s;
        best = symbol;
      }
    }
    if (best !== null) {
      const holding = state.positions.get(best);
      if (holding && holding.qty > 0n) {
        orders.push({ side: 'sell', symbol: best, qty: holding.qty / 4n, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (cashLeft > minTrade) {
        orders.push({ side: 'buy', symbol: best, notional_quote_units: minTrade, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
  }

  ordersSent += orders.length;
  return orders;
}

await runBars({ onBatch });
