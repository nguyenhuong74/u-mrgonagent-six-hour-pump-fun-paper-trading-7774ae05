// Momentum sniper for pump.fun bonding curves (agent-fun/replay/v2).
//
// What the dev window showed: most new pump.fun coins die flat, but a coin
// that attracts one big buy early is a different animal — coins whose first
// batch held a >= 10 SOL buy peaked at a 6.48x median (92% reached 2x),
// while coins with no buy over 0.5 SOL peaked at 1.00x (1% reached 2x).
// The catch is latency: the replay fills orders 2 slots after the decision,
// and the first pump leg is often over by then, so entries must be
// selective and exits must let winners run. This bot therefore trades two
// tiers: big-whale coins (>= 10 SOL single buy) get a 0.1 SOL stake with a
// wide take-profit ladder (+80% half, +250% rest), a -10% stop and a -10%
// trailing exit; smaller-whale coins (4.5-10 SOL) get the minimum 0.01 SOL
// stake, so the entry still covers enough distinct coins for the 20-round-
// trip guardrail at little cost per coin. One buy per coin, at most five
// open positions, fully deterministic: no clock, no randomness, every
// decision is a pure function of the batches the harness delivered.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type Curve,
  type Fill,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** SOL spent per buy, in lamports. */
  stakeLamports: bigint;
  /** Stake for the second tier: coins with a smaller (but still real) whale buy. */
  tierBStakeLamports: bigint;
  /** Smallest buy we will place (the guardrail needs round trips >= 0.01 SOL). */
  minBuyLamports: bigint;
  /** A coin must hold at least this much real SOL reserve before we enter. */
  entryMinRealLamports: bigint;
  /** Ignore coins older than this many slots after creation. */
  entryMaxAgeSlots: number;
  /** Price must be at least this far above creation price to enter (bps). */
  entryMinGainBps: number;
  /** Do not chase a coin already this far above creation price (bps). */
  entryMaxGainBps: number;
  /** Minimum trades seen on the coin before we consider entering. */
  entryMinTrades: number;
  /** Minimum share of seen trades that must be buys (bps of 10_000). */
  entryMinBuyShareBps: number;
  /** A single buy of at least this size must have been seen on the coin. */
  entryMinWhaleBuyLamports: bigint;
  /** Second-tier whale threshold: coins between this and the main threshold
   *  still get a minimum-size buy, so the entry covers enough distinct coins
   *  for the guardrail (20 round trips) while risking little per coin. */
  tierBWhaleLamports: bigint;
  /** That qualifying buy must arrive within this many slots of creation. */
  whaleMaxAgeSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Sell half the position once it is up this much from entry (bps). */
  takeProfit1Bps: number;
  /** Sell the rest once it is up this much from entry (bps). */
  takeProfit2Bps: number;
  /** Sell everything once it is down this much from entry (bps). */
  stopLossBps: number;
  /** Sell everything once it falls this far below its post-entry peak (bps). */
  trailDropBps: number;
  /** Sell everything once the position is older than this many slots. */
  maxHoldSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeLamports: 100_000_000n, // 0.1 SOL on the main tier (>= 10 SOL whale buy)
  tierBStakeLamports: 10_000_000n, // 0.01 SOL on the second tier (4.5-10 SOL)
  minBuyLamports: 10_000_000n, // 0.01 SOL
  entryMinRealLamports: 1_000_000_000n, // 1 SOL of real reserve
  entryMaxAgeSlots: 30,
  entryMinGainBps: 0,
  entryMaxGainBps: 20000, // +200%: do not chase a coin already up more
  entryMinTrades: 3,
  entryMinBuyShareBps: 6000, // >= 60% buys
  // A single >= 10 SOL buy on the coin: in the dev window, coins whose first
  // batch held a >= 10 SOL buy peaked at a 6.48x median (92% reached 2x),
  // while coins with no buy over 0.5 SOL peaked at 1.00x (1% reached 2x).
  // Small-trade coins are dead money; only real money marks a live coin.
  entryMinWhaleBuyLamports: 10_000_000_000n, // 10 SOL
  tierBWhaleLamports: 4_500_000_000n, // 4.5 SOL
  whaleMaxAgeSlots: 30,
  buySlippageBps: 5000,
  sellSlippageBps: 8000,
  takeProfit1Bps: 8000, // +80%: sell half
  takeProfit2Bps: 25000, // +250%: sell the rest
  stopLossBps: 1000, // -10%: sell all
  trailDropBps: 1000, // -10% from peak: sell all
  maxHoldSlots: 600, // ~4 minutes
};

/** A price as an exact rational (quote reserves / token reserves). */
interface Price {
  q: bigint;
  t: bigint;
}

function priceOf(curve: Curve): Price {
  return { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
}

/**
 * Compare two prices as a gain in bps: returns the signed bps move from
 * `from` to `to`, rounded toward zero, using exact bigint arithmetic.
 * (to - from) / from * 10_000.
 */
function gainBps(from: Price, to: Price): number {
  if (from.q <= 0n || from.t <= 0n || to.q <= 0n || to.t <= 0n) return 0;
  const num = to.q * from.t - from.q * to.t;
  const den = from.q * to.t;
  return Number((num * 10_000n) / den);
}

/** True when price `to` is at least `bps` above price `from`. */
function atLeastBps(from: Price, to: Price, bps: number): boolean {
  return gainBps(from, to) >= bps;
}

/** Everything we track about a coin we are watching but have not bought. */
interface Watched {
  mint: string;
  createdSlot: number;
  createPrice: Price;
  trades: number;
  buys: number;
  /** Largest single buy seen on the coin, in lamports of SOL. */
  maxBuyLamports: bigint;
  /** Slot of the first buy at least as big as the whale threshold, if any. */
  whaleSlot: number | null;
  decided: boolean; // true once we bought it or gave up on it
}

/** Everything we track about a coin we hold. */
interface Held {
  mint: string;
  entryPrice: Price;
  peakPrice: Price;
  entrySlot: number;
  tp1Done: boolean;
  sellPending: boolean;
}

function planExits(
  state: BotState,
  batch: Batch,
  params: Params,
  held: Map<string, Held>,
  orders: (BuyInput | SellInput)[],
): void {
  const tx = state.txFeeLamports();
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) {
      held.delete(mint);
      continue;
    }
    // No entry price recorded (e.g. a fill arrived before we saw it): use the
    // current price as the entry so the exits still behave sanely.
    const entry = h ?? {
      mint,
      entryPrice: priceOf(curve),
      peakPrice: priceOf(curve),
      entrySlot: batch.slot,
      tp1Done: true,
      sellPending: false,
    };
    if (h === undefined) held.set(mint, entry);
    if (entry.sellPending) continue;
    const now = priceOf(curve);
    if (gainBps(entry.peakPrice, now) > 0) entry.peakPrice = now;
    const gain = gainBps(entry.entryPrice, now);
    const fromPeak = gainBps(entry.peakPrice, now); // <= 0
    const age = batch.slot - entry.entrySlot;
    let sellTokens: bigint | null = null;
    if (gain >= params.takeProfit2Bps) {
      sellTokens = pos.token_amount; // second take-profit: out completely
    } else if (gain >= params.takeProfit1Bps && !entry.tp1Done) {
      sellTokens = pos.token_amount / 2n; // first take-profit: bank half
      entry.tp1Done = true;
    } else if (gain <= -params.stopLossBps) {
      sellTokens = pos.token_amount; // hard stop
    } else if (fromPeak <= -params.trailDropBps && gain > -params.stopLossBps) {
      sellTokens = pos.token_amount; // gave back too much of the run-up
    } else if (age >= params.maxHoldSlots) {
      sellTokens = pos.token_amount; // stale position: free the slot
    }
    if (sellTokens !== null && sellTokens > 0n) {
      if (state.freeCashLamports() < tx) {
        // Cannot even pay the tx fee: leave the position; the replay will
        // flatten it at the end.
        continue;
      }
      orders.push({
        side: 'sell',
        mint,
        token_amount: sellTokens,
        max_slippage_bps: params.sellSlippageBps,
      });
      // Keep the Held record until the sell fill arrives; sellPending stops
      // us sending a second sell for the same tokens in the meantime, and a
      // rejected/failed fill clears it so we can retry.
      entry.sellPending = true;
    }
  }
}

function planEntries(
  state: BotState,
  batch: Batch,
  params: Params,
  watched: Map<string, Watched>,
  held: Map<string, Held>,
  bought: Set<string>,
  orders: (BuyInput | SellInput)[],
): void {
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  // Exits we just planned do not free cash yet, so count slots from the
  // committed positions minus the ones we are selling in full this batch.
  let slots = caps.max_open_positions - state.committedPositionCount();
  for (const o of orders) {
    if (o.side === 'sell') {
      const pos = state.positions.get(o.mint);
      if (pos !== undefined && o.token_amount >= pos.token_amount) slots += 1;
    }
  }
  // Two passes: big-whale coins first, so that when the five position slots
  // are scarce (a burst of new coins) the best setups win them.
  for (const tierA of [true, false]) {
    for (const w of watched.values()) {
      if (tierA !== (w.maxBuyLamports >= params.entryMinWhaleBuyLamports)) continue;
      const res = tryEntry(state, batch, params, w, held, bought, orders, slots, free, tx);
      if (res === null) continue;
      slots = res.slots;
      free = res.free;
      if (orders.length >= caps.max_orders_per_batch) return;
      if (slots <= 0) return;
    }
  }
}

function tryEntry(
  state: BotState,
  batch: Batch,
  params: Params,
  w: Watched,
  held: Map<string, Held>,
  bought: Set<string>,
  orders: (BuyInput | SellInput)[],
  slots: number,
  free: bigint,
  tx: bigint,
): { slots: number; free: bigint } | null {
  if (w.decided || bought.has(w.mint) || held.has(w.mint)) {
    w.decided = true;
    return null;
  }
  if (slots <= 0) return null;
  const age = batch.slot - w.createdSlot;
  if (age > params.entryMaxAgeSlots) {
    w.decided = true; // too old: the fast move, if any, already happened
    return null;
  }
  const curve = state.curves.get(w.mint);
  if (curve === undefined || curve.complete) {
    w.decided = true;
    return null;
  }
  if (w.trades < params.entryMinTrades) return null;
  if (w.buys * 10_000 < params.entryMinBuyShareBps * w.trades) return null;
  if (w.maxBuyLamports < params.tierBWhaleLamports) return null;
  if (w.whaleSlot === null || w.whaleSlot - w.createdSlot > params.whaleMaxAgeSlots) return null;
  if (curve.real_quote_reserves < params.entryMinRealLamports) return null;
  const now = priceOf(curve);
  const gain = gainBps(w.createPrice, now);
  if (gain < params.entryMinGainBps || gain > params.entryMaxGainBps) return null;
  const cap = state.maxBuyLamports(w.mint);
  // Big-whale coins get the full stake; smaller-whale coins get the
  // minimum-size stake, so they add distinct-coin round trips for the
  // guardrail at little cost.
  const stake = w.maxBuyLamports >= params.entryMinWhaleBuyLamports ? params.stakeLamports : params.tierBStakeLamports;
  const amount = cap < stake ? cap : stake;
  if (amount < params.minBuyLamports) return null;
  if (free < amount + tx) return null;
  orders.push({
    side: 'buy',
    mint: w.mint,
    quote_lamports: amount,
    max_slippage_bps: params.buySlippageBps,
  });
  w.decided = true;
  return { slots: slots - 1, free: free - amount - tx };
}


export interface Bot {
  onBatch(state: BotState, batch: Batch): (BuyInput | SellInput)[];
}

export function createStrategy(params: Params): Bot {
  const watched = new Map<string, Watched>();
  const held = new Map<string, Held>();
  const bought = new Set<string>();

  function noteFill(state: BotState, fill: Fill): void {
    if (fill.status !== 'filled') {
      // A rejected or failed sell frees the position for another exit attempt.
      if (fill.side === 'sell') {
        const h = held.get(fill.mint);
        if (h !== undefined) h.sellPending = false;
      }
      return;
    }
    if (fill.side === 'sell') {
      const h = held.get(fill.mint);
      if (h !== undefined) h.sellPending = false;
      return;
    }
    if (fill.side === 'buy') {
      const curve = state.curves.get(fill.mint);
      if (curve === undefined) return;
      const price = priceOf(curve);
      held.set(fill.mint, {
        mint: fill.mint,
        entryPrice: price,
        peakPrice: price,
        entrySlot: fill.slot,
        tp1Done: false,
        sellPending: false,
      });
      bought.add(fill.mint);
      watched.delete(fill.mint);
    }
  }

  function noteEvents(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!watched.has(e.mint) && !bought.has(e.mint) && !held.has(e.mint)) {
          watched.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            createPrice: {
              q: BigInt(e.virtual_quote_reserves),
              t: BigInt(e.virtual_token_reserves),
            },
            trades: 0,
            buys: 0,
            maxBuyLamports: 0n,
            whaleSlot: null,
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let w = watched.get(e.mint);
        if (w === undefined && !bought.has(e.mint) && !held.has(e.mint)) {
          // First seen through a trade (created before the window started):
          // treat the first seen reserves as the creation price.
          const curve = state.curves.get(e.mint);
          if (curve !== undefined) {
            w = {
              mint: e.mint,
              createdSlot: e.slot,
              createPrice: priceOf(curve),
              trades: 0,
              buys: 0,
              maxBuyLamports: 0n,
              whaleSlot: null,
              decided: false,
            };
            watched.set(e.mint, w);
          }
        }
        if (w !== undefined) {
          w.trades += 1;
          if (e.is_buy) {
            w.buys += 1;
            const size = BigInt(e.sol_amount);
            if (size > w.maxBuyLamports) w.maxBuyLamports = size;
            if (w.whaleSlot === null && size >= params.tierBWhaleLamports) {
              w.whaleSlot = e.slot;
            }
          }
        }
      } else if (e.event === 'CompleteEvent') {
        watched.delete(e.mint);
      }
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): (BuyInput | SellInput)[] {
      for (const f of batch.fills) noteFill(state, f);
      // A harness close (complete/flatten) removes the position on our side.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_') && f.side === 'sell') held.delete(f.mint);
      }
      noteEvents(state, batch);
      const orders: (BuyInput | SellInput)[] = [];
      planExits(state, batch, params, held, orders);
      planEntries(state, batch, params, watched, held, bought, orders);
      return orders;
    },
  };
}
