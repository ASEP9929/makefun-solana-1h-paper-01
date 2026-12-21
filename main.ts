// Solana 1H Bar Paper Sprint entry: regime-aware momentum rotation.
//
// Idea: buy-and-hold owns the whole basket through every drawdown. This bot
// tries to beat it three ways over a 72-hour window it cannot see in advance:
//   1. Regime filter - total exposure scales with the basket's own trend, so
//      a falling market is mostly ridden in cash instead of in the basket.
//   2. Momentum tilt - capital concentrates in the few symbols with the best
//      volatility-adjusted 6h/24h momentum, capped well under the 25% limit,
//      with a holding bonus so positions are not churned on noise (the dev
//      window showed fees, not direction, are the easiest way to lose).
//   3. Risk brakes - per-position stop-loss, an equity drawdown brake, a wide
//      no-trade band, infrequent rebalancing, and an order-size cap from pool
//      depth so price impact stays small.
// Everything is a pure function of the bars the harness sends: no clock, no
// randomness, no network, so two runs produce byte-identical order logs.

import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Order { side: 'buy' | 'sell'; client_id: string; symbol: string; max_slippage_bps: number; notional_quote_units?: U64; qty?: U64 }

// ---- tuning constants (fractions of equity unless noted) ----
const MAX_WEIGHT = 0.22;        // per-symbol cap, under the 2500bps harness cap
const MAX_INVESTED = 0.92;      // never fully invested; keep a cash buffer
const BAND = 0.05;              // no-trade band: ignore drifts under 5% of equity
const MIN_TRADE = 120;          // USDC floor for an order to be worth its fee
const STOP_LOSS = -0.06;        // exit a position down 6% from average cost
const REBALANCE_EVERY = 12;     // bars between scheduled rebalances
const TOP_N = 3;                // symbols held at once
const HOLD_BONUS = 0.35;        // score bonus for a symbol already held
const IMPACT_CAP = 0.006;       // order <= 0.6% of the shallowest pool hop
const SLIPPAGE_BPS = 400;       // generous cap; depth cap does the real guarding

interface SymState {
  info: HelloSymbol;
  closes: number[];             // close prices in USDC, oldest first
  depthUsdc: number;            // shallowest c_depth hop, in USDC
  lastClose: number;
}

let quoteScale = 6;
let warmupBars = 0;
let maxOrders = 16;
const syms = new Map<string, SymState>();
let orderSeq = 0;
let peakEquity = 0;
let lastRebalanceSeq = -100;
let tradeCount = 0;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  if (!(then > 0)) return null;
  return now / then - 1;
}

function hourlyVol(closes: number[], bars: number): number {
  const n = Math.min(bars, closes.length - 1);
  if (n < 3) return 0.01;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(varr), 0.0015, 0.08);
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e += k * (closes[i] - e);
  return e;
}

/** Volatility-adjusted momentum score; >0 means trending up. */
function score(s: SymState): number {
  const c = s.closes;
  if (c.length < 4) return 0;
  const vol = hourlyVol(c, 24);
  const r6 = retOver(c, Math.min(6, c.length - 1)) ?? 0;
  const r24 = retOver(c, Math.min(24, c.length - 1)) ?? r6;
  const trend = c.length >= 12 ? ema(c, 6) / ema(c, 18) - 1 : r6;
  // Normalise each horizon by the move a random walk of this vol would make.
  return 0.4 * (r6 / (vol * Math.sqrt(6))) + 0.4 * (r24 / (vol * Math.sqrt(24))) + 0.2 * (trend / (vol * 3));
}

/** Basket trend: median 24h return (shorter early on). Drives total exposure. */
function regime(): number {
  const rs: number[] = [];
  for (const s of syms.values()) {
    const r = retOver(s.closes, Math.min(24, s.closes.length - 1));
    if (r !== null) rs.push(r);
  }
  if (rs.length === 0) return 0;
  rs.sort((a, b) => a - b);
  return rs[Math.floor(rs.length / 2)];
}

function exposureFor(reg: number, drawdown: number): number {
  // Smooth ramp: -6% basket trend -> ~9% invested, +8% -> fully invested.
  // Deliberately defensive: in a 72h window, avoiding the basket's drawdown
  // is worth more than squeezing the last part of a rally.
  let e = clamp(0.45 + reg * 6, 0.08, 1);
  if (drawdown > 0.07) e *= 0.55;        // equity brake
  if (drawdown > 0.12) e *= 0.5;
  return e * MAX_INVESTED;
}

function targetWeights(drawdown: number, heldSyms: Set<string>): Map<string, number> {
  const targets = new Map<string, number>();
  const exposure = exposureFor(regime(), drawdown);
  const scored = [...syms.values()]
    .filter((s) => s.closes.length >= 2 && s.lastClose > 0)
    .map((s) => ({
      sym: s.info.symbol,
      sc: score(s) + (heldSyms.has(s.info.symbol) ? HOLD_BONUS : 0),
    }))
    .sort((a, b) => b.sc - a.sc || (a.sym < b.sym ? -1 : 1));

  const haveHistory = [...syms.values()].some((s) => s.closes.length >= 8);
  if (!haveHistory) {
    // Cold start with no warm-up: phase into a diversified basket at low
    // exposure; momentum takes over once a few bars of history exist.
    const each = Math.min(MAX_WEIGHT, (exposure * 0.45) / Math.max(1, scored.length));
    for (const { sym } of scored) targets.set(sym, each);
    return targets;
  }

  // Only hold names actually trending up; in a broad selloff that can be
  // none, which is the point - cash beats the basket then.
  const picks = scored.filter((p) => p.sc > 0.15).slice(0, TOP_N);
  if (picks.length === 0) {
    // Defensive ballast: keep a small SOL/WETH toehold so a sharp reversal
    // is not missed entirely, sized far below buy-and-hold.
    for (const sym of ['SOL', 'WETH']) {
      if (syms.has(sym)) targets.set(sym, Math.min(0.05, exposure / 2));
    }
    return targets;
  }
  const totalScore = picks.reduce((a, p) => a + p.sc, 0);
  let assigned = 0;
  for (const p of picks) {
    const w = Math.min(MAX_WEIGHT, (exposure * p.sc) / totalScore);
    targets.set(p.sym, w);
    assigned += w;
  }
  // Redistribute cap leftovers to uncapped picks, one deterministic pass.
  let leftover = exposure - assigned;
  for (const p of picks) {
    if (leftover <= 0.001) break;
    const room = MAX_WEIGHT - (targets.get(p.sym) ?? 0);
    const add = Math.min(room, leftover);
    targets.set(p.sym, (targets.get(p.sym) ?? 0) + add);
    leftover -= add;
  }
  return targets;
}

function decide(seq: number, account: Account): Order[] {
  const unit = 10 ** quoteScale;
  const cash = Number(BigInt(account.cash_quote_units)) / unit;
  const equity = Number(BigInt(account.equity_quote_units)) / unit;
  if (!(equity > 0)) return [];
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qty: bigint; value: number; cost: number }>();
  for (const p of account.positions) {
    const s = syms.get(p.symbol);
    if (!s) continue;
    const qty = BigInt(p.qty);
    const value = (Number(qty) / 10 ** s.info.qty_scale) * s.lastClose;
    held.set(p.symbol, { qty, value, cost: Number(BigInt(p.cost_quote_units)) / unit });
  }

  const orders: Order[] = [];
  const push = (o: Omit<Order, 'client_id' | 'max_slippage_bps'>) => {
    if (orders.length >= maxOrders) return;
    orders.push({ ...o, client_id: `o${++orderSeq}`, max_slippage_bps: SLIPPAGE_BPS });
    tradeCount++;
  };

  // 1. Stop-losses fire immediately, whatever the rebalance schedule says.
  const stopped = new Set<string>();
  for (const [sym, h] of held) {
    if (h.cost > 0 && h.value / h.cost - 1 <= STOP_LOSS && h.qty > 0n) {
      push({ side: 'sell', symbol: sym, qty: h.qty.toString() });
      stopped.add(sym);
    }
  }

  // 2. Scheduled rebalance toward target weights (also on the first tradable
  //    bar, and whenever we hold nothing but targets say invest). The early
  //    6-bar cadence until 8 trades exist keeps the guardrail comfortably met
  //    even if the final window is quiet.
  const sinceRebalance = seq - lastRebalanceSeq;
  const targets = targetWeights(drawdown, new Set(held.keys()));
  const wantInvest = [...targets.values()].reduce((a, b) => a + b, 0) > 0.05;
  const due = sinceRebalance >= REBALANCE_EVERY
    || (held.size === 0 && wantInvest && sinceRebalance >= 3)
    || (tradeCount < 8 && sinceRebalance >= 6);
  if (!due) return orders;
  lastRebalanceSeq = seq;

  // Sells first (they do not fund same-bar buys, so buys size off cash only).
  const allSyms = new Set([...held.keys(), ...targets.keys()]);
  const buys: { sym: string; usdc: number }[] = [];
  for (const sym of [...allSyms].sort()) {
    if (stopped.has(sym)) continue;
    const s = syms.get(sym);
    if (!s || s.lastClose <= 0) continue;
    const cur = (held.get(sym)?.value ?? 0) / equity;
    const tgt = targets.get(sym) ?? 0;
    const diffUsdc = (tgt - cur) * equity;
    if (Math.abs(diffUsdc) < Math.max(MIN_TRADE, BAND * equity)) continue;
    if (diffUsdc < 0) {
      const h = held.get(sym);
      if (!h || h.qty === 0n) continue;
      const frac = clamp(-diffUsdc / Math.max(h.value, 1e-9), 0, 1);
      let qty = BigInt(Math.floor(Number(h.qty) * frac));
      if (frac > 0.97) qty = h.qty;
      // Depth cap on sells too: trim quantity to the impact budget.
      const capUsdc = s.depthUsdc > 0 ? s.depthUsdc * IMPACT_CAP : Infinity;
      if (h.value * frac > capUsdc && h.value > 0) {
        qty = BigInt(Math.floor(Number(h.qty) * (capUsdc / h.value)));
      }
      if (qty > 0n) push({ side: 'sell', symbol: sym, qty: qty.toString() });
    } else {
      buys.push({ sym, usdc: diffUsdc });
    }
  }

  // Buys sized off current cash (sell proceeds land next bar), largest first,
  // each capped by pool depth so impact stays inside the budget.
  buys.sort((a, b) => b.usdc - a.usdc || (a.sym < b.sym ? -1 : 1));
  let cashLeft = cash * 0.995;
  for (const b of buys) {
    const s = syms.get(b.sym);
    if (!s) continue;
    let usdc = Math.min(b.usdc, cashLeft);
    if (s.depthUsdc > 0) usdc = Math.min(usdc, s.depthUsdc * IMPACT_CAP);
    if (usdc < MIN_TRADE) continue;
    const notional = BigInt(Math.floor(usdc * unit));
    if (notional <= 0n) continue;
    push({ side: 'buy', symbol: b.sym, notional_quote_units: notional.toString() });
    cashLeft -= usdc;
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      const hello = msg as unknown as {
        symbols: HelloSymbol[]; capital: { quote_scale: number };
        caps: { max_orders_per_bar: number }; warmup_bars?: number;
      };
      quoteScale = hello.capital.quote_scale;
      maxOrders = hello.caps.max_orders_per_bar;
      warmupBars = hello.warmup_bars ?? 0;
      for (const info of hello.symbols) {
        syms.set(info.symbol, { info, closes: [], depthUsdc: 0, lastClose: 0 });
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as { seq: number; bars: Bar[]; account: Account };
      for (const bar of batch.bars) {
        const s = syms.get(bar.symbol);
        if (!s) continue;
        const close = Number(BigInt(bar.c)) / 10 ** s.info.price_scale;
        if (close > 0) {
          s.closes.push(close);
          if (s.closes.length > 96) s.closes.shift();
          s.lastClose = close;
        }
        const depths = bar.c_depth.map((d) => Number(BigInt(d)) / 1e6).filter((d) => d > 0);
        if (depths.length > 0) s.depthUsdc = Math.min(...depths);
      }
      const orders = batch.seq < warmupBars ? [] : decide(batch.seq, batch.account);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      rl.close();
      process.stdin.destroy();
      return;
    }
  }
}

await main();
