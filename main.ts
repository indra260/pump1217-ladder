// Pump1217 Ladder: a right-tail paper bot for the pump.fun 6h replay.
//
// Thesis: most fresh curves die quietly, a rare few run very far, so the
// only shape that fits is many tiny probes into coins where a real crowd
// has already shown up, fast cuts on the ones that stall, and larger
// pyramid adds into the ones that keep climbing. There is no fixed
// take-profit: winners are ridden behind a trailing stop so the tail,
// not the median trade, decides the score.
//
// Money discipline: a probe is small enough that a full funnel of dead
// probes costs a bounded, known bleed, while adds only ever happen at
// prices far above entry on curves with deep real reserves, where the
// 1%-of-reserve order cap still allows meaningful size.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- probe funnel -------------------------------------------------------
// A probe needs an early crowd, not a lone buyer: enough distinct buyers,
// enough total buy flow, and fresh buy flow in the last few hundred slots.
const PROBE_SOL = 0.015;
const PROBE_CAP = 34;
const GATE_TRADES = 7;
const GATE_BUYERS = 5;
const GATE_BUY_SOL = 3;
const GATE_RECENT_SOL = 1.1;
const RECENT_WINDOW_SLOTS = 160;
const MIN_REAL_SOL = 1.2;
const MAX_REAL_SOL = 28;
const PEAK_FLOOR = 0.9; // do not chase a coin already far off its peak
const MAX_SELL_SHARE = 0.42; // sells must still be a minority of flow
const MAX_AGE_SLOTS = 12_000;
const PROBE_COOLDOWN_SLOTS = 900; // spread the funnel across the window
// Rescue lane: if the funnel is behind the pace needed to clear the
// 20-coin guardrail inside a 6h window, accept a thinner crowd.
const RESCUE_TRADES = 8;
const RESCUE_BUYERS = 6;
const RESCUE_BUY_SOL = 3;
const RESCUE_RECENT_SOL = 0.8;

// ---- exits --------------------------------------------------------------
const JUDGE_SLOTS = 90; // give a probe this long to prove follow-through
const JUDGE_MIN_GAIN = 0.98; // below this multiple at judge time: cut
const HARD_STOP = 0.86; // -14% from entry: out, no debate
const TIME_STOP_SLOTS = 16_000;
const TIME_STOP_GAIN = 1.25; // old and not up enough: recycle the slot
const TRAIL_ARM_GAIN = 1.4; // trailing stop arms once up 40%
const TRAIL_KEEP = 0.8; // sell when price falls 20% under the peak
const BANK_GAIN = 1.6; // bank half once here, ride the rest
const BANK_SHARE_PCT = 50n;

// ---- pyramid ------------------------------------------------------------
const ADD_SOL = 0.09;
const ADD_CAP = 6;
const ADD_FIRST_GAIN = 1.3; // first add only well above entry
const ADD_STEP = 1.2; // each later add needs another leg up
const ADD_MIN_REAL_SOL = 8;
const ADD_COOLDOWN_SLOTS = 30;

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface Coin {
  creator: string;
  createdSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  recent: { slot: number; sol: number }[];
  peakPrice: number;
  lastPrice: number;
  realSol: number;
  creatorSold: boolean;
  complete: boolean;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  adds: number;
  lastAddPrice: number;
  lastAddSlot: number;
  banked: boolean;
  judged: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const probedEver = new Set<string>(); // one probe per mint, ever: no re-entry churn
let probesUsed = 0;
let lastProbeSlot = -1_000_000;
let firstSlot = -1;
let orderSeq = 0;

function priceOf(virtualSol: string, virtualTokens: string): number {
  const tokens = Number(BigInt(virtualTokens));
  if (!(tokens > 0)) return 0;
  return Number(BigInt(virtualSol)) / tokens;
}

function recentBuySol(coin: Coin, slot: number): number {
  let total = 0;
  for (const r of coin.recent) {
    if (slot - r.slot <= RECENT_WINDOW_SLOTS) total += r.sol;
  }
  return total;
}

function foldEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      if (!coins.has(ev.mint)) {
        coins.set(ev.mint, {
          creator: ev.creator,
          createdSlot: ev.slot,
          lastTradeSlot: ev.slot,
          trades: 0,
          buyers: new Set(),
          buySol: 0,
          sellSol: 0,
          recent: [],
          peakPrice: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          lastPrice: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          realSol: 0,
          creatorSold: false,
          complete: false,
        });
      }
      continue;
    }
    if (ev.event === 'CompleteEvent') {
      const coin = coins.get(ev.mint);
      if (coin) coin.complete = true;
      continue;
    }
    // TradeEvent
    let coin = coins.get(ev.mint);
    if (!coin) {
      coin = {
        creator: ev.creator,
        createdSlot: ev.slot,
        lastTradeSlot: ev.slot,
        trades: 0,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        recent: [],
        peakPrice: 0,
        lastPrice: 0,
        realSol: 0,
        creatorSold: false,
        complete: false,
      };
      coins.set(ev.mint, coin);
    }
    const sol = Number(BigInt(ev.sol_amount)) / LAMPORTS;
    coin.trades += 1;
    coin.lastTradeSlot = ev.slot;
    if (ev.is_buy) {
      coin.buyers.add(ev.user);
      coin.buySol += sol;
      coin.recent.push({ slot: ev.slot, sol });
      if (coin.recent.length > 400) {
        coin.recent = coin.recent.filter((r) => ev.slot - r.slot <= RECENT_WINDOW_SLOTS);
      }
    } else {
      coin.sellSol += sol;
      if (ev.user === coin.creator) coin.creatorSold = true;
    }
    const price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
    if (price > 0) {
      coin.lastPrice = price;
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
    coin.realSol = Number(BigInt(ev.real_sol_reserves)) / LAMPORTS;
    const position = held.get(ev.mint);
    if (position && price > position.peakPrice) position.peakPrice = price;
  }
}

function foldFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const quote = Number(BigInt(fill.quote_lamports));
    const tokens = Number(BigInt(fill.token_amount));
    if (fill.side === 'buy' && tokens > 0) {
      const price = quote / tokens;
      const existing = held.get(fill.mint);
      if (existing) {
        existing.adds += 1;
        existing.lastAddPrice = price;
        existing.lastAddSlot = batch.slot;
        if (price > existing.peakPrice) existing.peakPrice = price;
      } else {
        held.set(fill.mint, {
          entryPrice: price,
          entrySlot: batch.slot,
          peakPrice: price,
          adds: 0,
          lastAddPrice: price,
          lastAddSlot: batch.slot,
          banked: false,
          judged: false,
        });
      }
    }
    if (fill.side === 'sell' && !state.positions.has(fill.mint)) {
      held.delete(fill.mint);
    }
  }
  // Drop bookkeeping for mints the account no longer holds and that have
  // no buy in flight (flatten/complete closes arrive as fills too).
  for (const mint of [...held.keys()]) {
    if (state.positions.has(mint)) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
    }
    if (!pendingBuy) held.delete(mint);
  }
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === side) out.add(p.order.mint);
  }
  return out;
}

function sellOrder(mint: string, tokens: bigint, tag: string): OrderInput {
  orderSeq += 1;
  return {
    side: 'sell',
    mint,
    token_amount: tokens,
    max_slippage_bps: SELL_SLIPPAGE_BPS,
    client_id: `${tag}${orderSeq}`,
  };
}

function buyOrder(mint: string, sol: number, tag: string): OrderInput {
  orderSeq += 1;
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.round(sol * LAMPORTS)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
    client_id: `${tag}${orderSeq}`,
  };
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  for (const [mint, position] of state.positions) {
    if (selling.has(mint)) continue;
    const coin = coins.get(mint);
    const meta = held.get(mint);
    if (!coin || !meta || coin.lastPrice <= 0 || meta.entryPrice <= 0) continue;
    const gain = coin.lastPrice / meta.entryPrice;
    const age = batch.slot - meta.entrySlot;
    const peakGain = meta.peakPrice / meta.entryPrice;
    let reason = '';
    if (coin.creatorSold) reason = 'creator';
    else if (gain <= HARD_STOP) reason = 'stop';
    else if (!meta.judged && age >= JUDGE_SLOTS && gain < JUDGE_MIN_GAIN) reason = 'judge';
    else if (peakGain >= TRAIL_ARM_GAIN && coin.lastPrice < meta.peakPrice * TRAIL_KEEP) reason = 'trail';
    else if (age >= TIME_STOP_SLOTS && gain < TIME_STOP_GAIN) reason = 'time';
    if (age >= JUDGE_SLOTS) meta.judged = true;
    if (reason) {
      orders.push(sellOrder(mint, position.token_amount, `x${reason}`));
      continue;
    }
    if (!meta.banked && gain >= BANK_GAIN) {
      const part = (position.token_amount * BANK_SHARE_PCT) / 100n;
      if (part > 0n && part < position.token_amount) {
        meta.banked = true;
        orders.push(sellOrder(mint, part, 'bank'));
      }
    }
  }
  return orders;
}

function addOrders(state: BotState, batch: Batch, slotsFree: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const buying = pendingMints(state, 'buy');
  const selling = pendingMints(state, 'sell');
  const ranked: { mint: string; gain: number }[] = [];
  for (const mint of state.positions.keys()) {
    const coin = coins.get(mint);
    const meta = held.get(mint);
    if (!coin || !meta || coin.complete || coin.creatorSold) continue;
    if (buying.has(mint) || selling.has(mint)) continue;
    if (meta.adds >= ADD_CAP) continue;
    if (batch.slot - meta.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
    if (coin.realSol < ADD_MIN_REAL_SOL) continue;
    const gain = coin.lastPrice / meta.entryPrice;
    const need = meta.adds === 0 ? ADD_FIRST_GAIN : (meta.lastAddPrice / meta.entryPrice) * ADD_STEP;
    if (gain < need) continue;
    ranked.push({ mint, gain });
  }
  ranked.sort((a, b) => b.gain - a.gain || (a.mint < b.mint ? -1 : 1));
  for (const { mint } of ranked) {
    if (orders.length >= slotsFree) break;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.round(ADD_SOL * LAMPORTS));
    const size = want < cap ? want : cap;
    if (size < 10_000_000n) continue; // under the round-trip floor: skip
    if (state.freeCashLamports() < size + state.txFeeLamports()) break;
    orders.push(buyOrder(mint, Number(size) / LAMPORTS, 'add'));
  }
  return orders;
}

function probeOrders(state: BotState, batch: Batch, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0 || probesUsed >= PROBE_CAP) return [];
  if (batch.slot - lastProbeSlot < PROBE_COOLDOWN_SLOTS) return [];
  const elapsed = firstSlot >= 0 ? batch.slot - firstSlot : 0;
  // Pace: a 6h window is roughly 54k slots; want the guardrail funnel
  // comfortably started well before the halfway mark.
  const paceTarget = Math.min(PROBE_CAP, 6 + Math.floor(elapsed / 2200));
  const rescue = probesUsed < paceTarget - 20;
  const buying = pendingMints(state, 'buy');
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, coin] of coins) {
    if (coin.complete || coin.creatorSold) continue;
    if (held.has(mint) || state.positions.has(mint) || buying.has(mint)) continue;
    if (probedEver.has(mint)) continue;
    if (batch.slot - coin.createdSlot > MAX_AGE_SLOTS) continue;
    if (batch.slot - coin.lastTradeSlot > 400) continue;
    if (coin.realSol < MIN_REAL_SOL || coin.realSol > MAX_REAL_SOL) continue;
    if (coin.lastPrice <= 0 || coin.peakPrice <= 0) continue;
    if (coin.lastPrice < coin.peakPrice * PEAK_FLOOR) continue;
    if (coin.buySol > 0 && coin.sellSol / coin.buySol > MAX_SELL_SHARE) continue;
    const recent = recentBuySol(coin, batch.slot);
    const strict =
      coin.trades >= GATE_TRADES &&
      coin.buyers.size >= GATE_BUYERS &&
      coin.buySol >= GATE_BUY_SOL &&
      recent >= GATE_RECENT_SOL;
    const thin =
      rescue &&
      coin.trades >= RESCUE_TRADES &&
      coin.buyers.size >= RESCUE_BUYERS &&
      coin.buySol >= RESCUE_BUY_SOL &&
      recent >= RESCUE_RECENT_SOL;
    if (!strict && !thin) continue;
    const score = recent * 2 + coin.buyers.size * 0.15 + Math.min(coin.buySol, 30) * 0.05;
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  for (const { mint } of candidates) {
    if (orders.length >= slotsFree || probesUsed >= PROBE_CAP) break;
    const cap = state.maxBuyLamports(mint);
    const want = BigInt(Math.round(PROBE_SOL * LAMPORTS));
    const size = want < cap ? want : cap;
    if (size < 10_000_000n) continue;
    if (state.freeCashLamports() < size + state.txFeeLamports()) break;
    probesUsed += 1;
    lastProbeSlot = batch.slot;
    probedEver.add(mint);
    orders.push(buyOrder(mint, Number(size) / LAMPORTS, 'probe'));
  }
  return orders;
}

function prune(batch: Batch): void {
  if (coins.size < 4000) return;
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (batch.slot - coin.lastTradeSlot > 40_000) coins.delete(mint);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    foldEvents(batch);
    foldFills(state, batch);
    prune(batch);
    const orders: OrderInput[] = [];
    orders.push(...exitOrders(state, batch));
    const maxOpen = state.hello.caps.max_open_positions;
    const committed = state.committedPositionCount();
    const slotsFree = Math.max(0, maxOpen - committed);
    // Adds first: capital follows proven winners before new probes.
    const adds = addOrders(state, batch, Math.max(0, 16 - orders.length));
    orders.push(...adds);
    const probes = probeOrders(state, batch, Math.min(slotsFree, 16 - orders.length));
    orders.push(...probes);
    return orders.slice(0, 16);
  },
});
