// Hourly Solana trading bot (make.fun, solana-bars-1h, 72h final window, long only).
//
// Idea: beat equal-weight buy-and-hold by (a) not being fully invested in a
// downtrend, (b) concentrating in the strongest names in an uptrend, and
// (c) cutting losers fast. Cold start (no warm-up is promised), so exposure
// is staged:
//   1. First tradable bar: a small equal-weight basket (20% of equity) so an
//      immediate rally is not missed entirely while history builds.
//   2. Every 12 bars from bar 12: rank symbols by volatility-adjusted
//      momentum over 12/24/48h (only the horizons history supports), keep
//      only positive scores, top 3 (top 4 when the regime is strongly up, so
//      the 25% per-symbol cap still allows near-full gross exposure).
//   3. Gross exposure follows the market regime (equal-weight 12h/24h log
//      return): ~97% up, 50% flat, 20% down, 15% hard down; no positive
//      momentum at all means all cash.
//   4. Risk control every bar: exit a position worth 2.5% under its cost or
//      3% under its peak close since entry, then cool that symbol down for
//      12 bars. Rebalance sells trim to target; buys that sell proceeds must
//      fund are topped up on the next bar.
//   5. A late fallback keeps the trade count above the 8-trade guardrail.
//
// Deterministic: no clock, no environment, no randomness; float math only on
// ratios of closes. Orders fill at the next open; max_slippage_bps 200 covers
// hourly open gaps (practice max ~129 bps) plus pool impact on these sizes.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 200;
const INIT_GROSS = 0.2;
const FIRST_REBALANCE = 12;
const REBALANCE_EVERY = 12;
const HORIZONS: readonly (readonly [number, number])[] = [
  [12, 0.4],
  [24, 0.35],
  [48, 0.25],
];
const STOP_LOSS = 0.025;
const TRAILING_STOP = 0.03;
const COOLDOWN_BARS = 12;
const MIN_TRADE_USD = 100; // in quote units below via usd()
const MIN_BUY_USD = 150;

/** Close history (raw units as float; only ratios are used), per symbol. */
const hist = new Map<string, number[]>();
/** Peak close since the current position was first seen held, per symbol. */
const peak = new Map<string, number>();
/** Bar index until which a stopped-out symbol may not re-enter. */
const cooldownUntil = new Map<string, number>();
/** Buys deferred to the next bar because sell proceeds fund them. */
let pendingBuys: { symbol: string; usd: number }[] | null = null;
let started = false;
let fills = 0;

/** Quote units for a USD amount (capital quote_scale is 6 for USDC). */
function usd(state: BarsState, amount: number): bigint {
  return BigInt(Math.floor(amount * 10 ** state.hello.capital.quote_scale));
}

/** USD value of a quote-unit amount. */
function toUsd(state: BarsState, units: bigint): number {
  return Number(units) / 10 ** state.hello.capital.quote_scale;
}

/** Current USD value of the held position in `symbol` (0 when flat). */
function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0 : toUsd(state, state.value(symbol, pos.qty));
}

/** Volatility-adjusted momentum score, or null without enough history. */
function score(symbol: string): number | null {
  const h = hist.get(symbol);
  if (h === undefined || h.length === 0) return null;
  let weighted = 0;
  let weightSum = 0;
  for (const [bars, weight] of HORIZONS) {
    if (h.length > bars) {
      weighted += weight * Math.log(h[h.length - 1]! / h[h.length - 1 - bars]!);
      weightSum += weight;
    }
  }
  if (weightSum === 0) return null;
  let momentum = weighted / weightSum;
  if (h.length > 13) {
    // RMS hourly log return over the last 12 bars: prefer calm strength.
    let squares = 0;
    for (let j = h.length - 12; j < h.length; j++) {
      const r = Math.log(h[j]! / h[j - 1]!);
      squares += r * r;
    }
    momentum /= 0.004 + Math.sqrt(squares / 12);
  }
  return momentum;
}

/** Equal-weight market log return over `bars` bars (0 without history). */
function marketReturn(state: BarsState, bars: number): number {
  let sum = 0;
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const h = hist.get(symbol);
    if (h !== undefined && h.length > bars) {
      sum += Math.log(h[h.length - 1]! / h[h.length - 1 - bars]!);
      count++;
    }
  }
  return count === 0 ? 0 : sum / count;
}

/** Target gross exposure (fraction of equity) for the current regime. */
function grossExposure(state: BarsState, bar: number): number {
  const m12 = marketReturn(state, 12);
  const m24 = bar >= 24 ? marketReturn(state, 24) : m12 * 2;
  if (m12 > 0.005 && m24 > 0) return 0.97;
  if (m12 > -0.005) return 0.5;
  if (m12 > -0.02) return 0.2;
  return 0.15;
}

/** A buy order for roughly `amountUsd`, capped by cash room and weight cap. */
function buyOrder(state: BarsState, symbol: string, amountUsd: number, cashLeft: bigint): OrderInput | null {
  let amount = usd(state, amountUsd);
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > cashLeft) amount = cashLeft;
  if (amount < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  if (toUsd(state, amount) < MIN_TRADE_USD) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIP_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') fills++;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const h = hist.get(symbol) ?? [];
      h.push(Number(close));
      hist.set(symbol, h);
      if (state.positions.has(symbol)) {
        const seen = peak.get(symbol);
        if (seen === undefined || h[h.length - 1]! > seen) peak.set(symbol, h[h.length - 1]!);
      } else {
        peak.delete(symbol);
      }
    }
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars;
    const equityUsd = toUsd(state, state.equity);
    const orders: OrderInput[] = [];

    // Deferred buys: sell proceeds have landed, top the targets up now.
    if (pendingBuys !== null) {
      const deferred = pendingBuys;
      pendingBuys = null;
      let cashLeft = state.cash;
      for (const { symbol, usd: amount } of deferred) {
        const order = buyOrder(state, symbol, amount, cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      if (orders.length > 0) return orders;
    }

    // Staged entry: small equal-weight basket on the first tradable bar.
    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      let cashLeft = state.cash;
      for (const symbol of priced) {
        const order = buyOrder(state, symbol, (equityUsd * INIT_GROSS) / priced.length, cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      return orders;
    }

    // Risk control, every bar: stop-loss and trailing stop, full exit.
    const sold = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = positionUsd(state, symbol);
      const cost = toUsd(state, pos.cost);
      const h = hist.get(symbol);
      const last = h === undefined ? undefined : h[h.length - 1];
      const peakClose = peak.get(symbol);
      const stopped = value < cost * (1 - STOP_LOSS);
      const trailed = last !== undefined && peakClose !== undefined && last < peakClose * (1 - TRAILING_STOP);
      if (stopped || trailed) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
        sold.add(symbol);
        cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
      }
    }

    const isRebalance = bar >= FIRST_REBALANCE && (bar - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    if (!isRebalance) {
      // Guardrail fallback: never finish under the 8-trade minimum.
      if (bar >= 62 && bar % 2 === 0 && fills < 10 && orders.length === 0 && toUsd(state, state.cash) > 600) {
        let best: string | null = null;
        let bestReturn = -Infinity;
        for (const { symbol } of state.hello.symbols) {
          const h = hist.get(symbol);
          if (h !== undefined && h.length > 6) {
            const r = h[h.length - 1]! / h[h.length - 7]!;
            if (r > bestReturn) {
              bestReturn = r;
              best = symbol;
            }
          }
        }
        if (best !== null) {
          const order = buyOrder(state, best, 500, state.cash);
          if (order !== null) orders.push(order);
        }
      }
      return orders;
    }

    // Rebalance: rank by score, keep positive momentum only.
    const scored: { symbol: string; value: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const value = score(symbol);
      if (value !== null) scored.push({ symbol, value });
    }
    scored.sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
    const gross = grossExposure(state, bar);
    const slots = gross > 0.8 ? 4 : 3;
    const target = scored
      .slice(0, slots)
      .filter((x) => x.value > 0 && (cooldownUntil.get(x.symbol) ?? -1) <= bar);
    const targetUsd = new Map<string, number>();
    if (target.length > 0) {
      const weightSum = target.reduce((sum, x) => sum + Math.max(x.value, 0.01), 0);
      for (const x of target) {
        const weight = Math.min(0.25, (gross * Math.max(x.value, 0.01)) / weightSum);
        targetUsd.set(x.symbol, weight * equityUsd);
      }
    }

    // Trim or exit everything held above its target (no target = exit).
    for (const [symbol, pos] of state.positions) {
      if (sold.has(symbol)) continue;
      const value = positionUsd(state, symbol);
      const wanted = targetUsd.get(symbol) ?? 0;
      if (value > 0 && wanted < value * 0.55 && value - wanted > 50) {
        const sellQty = (pos.qty * BigInt(Math.floor(((value - wanted) / value) * 1e9))) / 1000000000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIP_BPS });
          sold.add(symbol);
        }
      }
    }

    // Buy targets that are underweight, with the cash on hand; whatever the
    // pending sells must fund is deferred to the next bar.
    const buys: { symbol: string; usd: number }[] = [];
    for (const x of target) {
      if (sold.has(x.symbol)) continue;
      const need = (targetUsd.get(x.symbol) ?? 0) - positionUsd(state, x.symbol);
      if (need > MIN_BUY_USD) buys.push({ symbol: x.symbol, usd: need });
    }
    const totalNeed = buys.reduce((sum, b) => sum + b.usd, 0);
    const cashUsd = toUsd(state, state.cash);
    if (buys.length > 0 && cashUsd > MIN_TRADE_USD) {
      const scale = Math.min(1, (cashUsd * 0.99) / totalNeed);
      let cashLeft = state.cash;
      for (const b of buys) {
        const order = buyOrder(state, b.symbol, b.usd * scale, cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      if (scale < 0.9 && sold.size > 0) {
        pendingBuys = buys.map((b) => ({ symbol: b.symbol, usd: b.usd * (1 - scale) }));
      }
    } else if (buys.length > 0 && sold.size > 0) {
      pendingBuys = buys;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
