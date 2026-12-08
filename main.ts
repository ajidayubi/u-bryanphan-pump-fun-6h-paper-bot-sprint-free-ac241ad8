// Disciplined momentum scalper for the pump.fun 6h paper replay.
//
// Idea, in plain words: most fresh bonding curves die fast, so the bot only
// buys a young coin after the crowd has already proven it is moving up.
// A buy needs price momentum AND buy-dominated flow at the same time, on a
// coin that is still young; the stake is small and fixed, exits are
// mechanical (tiered take-profit — half at +15%, the rest at +35% — trailing
// stop, stop-loss, stale timeout), and two losing round trips in a row pause
// new entries for a while so a bad stretch cannot bleed the book through
// overtrading. One buy per coin, never all-in, never a re-entry after a sale.
// Fully deterministic: every decision comes from replayed events only, no
// clock, no environment, no randomness.
//
// Price is the curve ratio virtual_quote / virtual_token, kept as a scaled
// integer (x1e6) so every comparison is exact bigint arithmetic.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type ChainEvent,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SCALE = 1_000_000n;

// --- sizing ---------------------------------------------------------------
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 8n) / 100n; // 0.08 SOL, fixed
const MIN_CAP_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL of size cap
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;

// --- entry: young coin, confirmed momentum + buy flow ----------------------
const MIN_TRADES = 6; // need some history before trusting a move
const MAX_TRADES = 40; // too old: the early move is over, do not chase
const REF_TRADE = 3; // reference price is taken at the 3rd trade
const MIN_RISE_BPS = 2000; // +20% vs the reference price
const MIN_BUYERS = 6; // at least 6 distinct buyers
const MIN_BUYS = 8; // at least 8 buy trades seen
const WINDOW_TRADES = 12; // trailing window for flow
const MIN_BUY_SHARE_BPS = 7500; // >=75% of trailing SOL volume is buys

// --- exits: mechanical, no discretion, tiered take-profit ------------------
const TAKE_PROFIT_1_BPS = 11500; // +15% vs entry: sell half, bank the move
const TAKE_PROFIT_2_BPS = 13500; // +35% vs entry: sell the rest
const STOP_LOSS_BPS = 9000; // -10% vs entry: sell all
const TRAIL_ARM_BPS = 12000; // trailing stop arms at +20%
const TRAIL_DROP_BPS = 9200; // ...then sells on an 8% fall from the peak
const STALE_SLOTS = 900; // held this long and under +5%: free the capital
const STALE_GAIN_BPS = 10500;

// --- cooldown: stop feeding a losing streak ---------------------------------
const MAX_CONSEC_LOSSES = 2;
const COOLDOWN_SLOTS = 600;

interface Track {
  createdSlot: number;
  trades: number;
  buys: number;
  buyers: Set<string>;
  refPrice: bigint; // price at REF_TRADE, 0n until set
  recent: bigint[]; // last few trade prices, oldest first
  window: { buy: boolean; sol: bigint }[]; // last WINDOW_TRADES trades
  bought: boolean; // a buy was filled (or is pending) for this coin
  decided: boolean; // done with this coin: bought-and-sold, too old, complete
  entryCost: bigint; // SOL spent on the tokens still held, fees included
  entryTokens: bigint; // tokens bought on the buy fill
  heldTokens: bigint; // tokens still held (falls as partial sells fill)
  realized: bigint; // net SOL of the slices sold so far (proceeds minus cost)
  entryUnit: bigint; // cost per token, same scale as the mark price
  entrySlot: number;
  peak: bigint; // highest mark seen while holding
  tookHalf: boolean; // the +15% half-sale already filled
}

function newTrack(slot: number): Track {
  return {
    createdSlot: slot,
    trades: 0,
    buys: 0,
    buyers: new Set<string>(),
    refPrice: 0n,
    recent: [],
    window: [],
    bought: false,
    decided: false,
    entryCost: 0n,
    entryTokens: 0n,
    heldTokens: 0n,
    realized: 0n,
    entryUnit: 0n,
    entrySlot: 0,
    peak: 0n,
    tookHalf: false,
  };
}

/** Scaled price of a curve from its virtual reserves. */
function priceOf(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * SCALE) / virtualToken;
}

const tracks = new Map<string, Track>();
const dead = new Set<string>(); // mints finished with, never touched again
let consecLosses = 0;
let cooldownUntilSlot = -1;

function trackFor(mint: string, slot: number): Track | null {
  if (dead.has(mint)) return null;
  let t = tracks.get(mint);
  if (t === undefined) {
    t = newTrack(slot);
    tracks.set(mint, t);
  }
  return t;
}

/** Fold this batch's fills into the entry / cooldown books. */
function applyFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const t = tracks.get(f.mint);
    if (t === undefined) continue;
    if (f.side === 'buy') {
      t.bought = true;
      t.entryCost = BigInt(f.quote_lamports);
      t.entryTokens = BigInt(f.token_amount);
      t.heldTokens = t.entryTokens;
      t.realized = 0n;
      t.entryUnit = t.entryTokens > 0n ? (t.entryCost * SCALE) / t.entryTokens : 0n;
      t.entrySlot = f.slot;
      t.peak = t.entryUnit;
      t.tookHalf = false;
    } else {
      // A sell: our exit, or the harness closing the curve / flattening.
      // Judge the round trip only once the position is fully closed, so a
      // partial profit-take does not count as a win or a loss on its own.
      const sold = BigInt(f.token_amount);
      const heldBefore = t.heldTokens > 0n ? t.heldTokens : sold;
      const sliceCost = (t.entryCost * sold) / heldBefore;
      t.realized += BigInt(f.quote_lamports) - sliceCost;
      t.entryCost -= sliceCost;
      t.heldTokens = heldBefore - sold;
      if (t.heldTokens <= 0n) {
        if (t.entryTokens > 0n) {
          if (t.realized >= 0n) {
            consecLosses = 0;
          } else {
            consecLosses += 1;
            if (consecLosses >= MAX_CONSEC_LOSSES) {
              cooldownUntilSlot = state.slot + COOLDOWN_SLOTS;
              consecLosses = 0;
            }
          }
        }
        t.entryCost = 0n;
        t.entryTokens = 0n;
        t.heldTokens = 0n;
        t.entryUnit = 0n;
        t.peak = 0n;
        t.decided = true;
        dead.add(f.mint);
      }
    }
  }
}

/** Fold this batch's events into the per-coin flow books. */
function applyEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      trackFor(e.mint, e.slot);
      continue;
    }
    if (e.event === 'CompleteEvent') {
      const t = tracks.get(e.mint);
      if (t !== undefined) {
        t.decided = true;
        dead.add(e.mint);
      }
      continue;
    }
    // TradeEvent
    const t = trackFor(e.mint, e.slot);
    if (t === null || t.decided) continue;
    t.trades += 1;
    const sol = BigInt(e.sol_amount);
    if (e.is_buy) {
      t.buys += 1;
      t.buyers.add(e.user);
    }
    t.window.push({ buy: e.is_buy, sol });
    if (t.window.length > WINDOW_TRADES) t.window.shift();
    const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
    t.recent.push(p);
    if (t.recent.length > 6) t.recent.shift();
    if (t.trades === REF_TRADE) t.refPrice = p;
    if (t.trades > MAX_TRADES) {
      t.decided = true;
      dead.add(e.mint);
    }
  }
}

/** Buy share of trailing SOL volume, in bps. */
function buyShareBps(t: Track): number {
  let buy = 0n;
  let total = 0n;
  for (const w of t.window) {
    total += w.sol;
    if (w.buy) buy += w.sol;
  }
  if (total <= 0n) return 0;
  return Number((buy * 10_000n) / total);
}

/** Entry rule: young, up sharply from its early price, still rising, and the
 *  recent flow is dominated by buyers from several distinct wallets. */
function entryOk(state: BotState, t: Track, mint: string): boolean {
  if (t.decided || t.bought) return false;
  if (t.trades < MIN_TRADES || t.trades > MAX_TRADES) return false;
  if (t.refPrice <= 0n || t.buys < MIN_BUYS || t.buyers.size < MIN_BUYERS) return false;
  if (state.maxBuyLamports(mint) < MIN_CAP_LAMPORTS) return false;
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (now <= 0n) return false;
  // +12% vs the reference price at trade 3.
  if (now * 10_000n < t.refPrice * (10_000n + BigInt(MIN_RISE_BPS))) return false;
  // Still rising: not below the price 5 trades ago.
  if (t.recent.length >= 6 && now < t.recent[0]) return false;
  // Flow: buyers dominate the trailing window.
  if (buyShareBps(t) < MIN_BUY_SHARE_BPS) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    applyFills(state, batch);
    applyEvents(batch);

    // --- exits first: tiered take-profit, then the hard exits --------------
    // A sell already in flight is not sent again: the position still shows
    // its tokens until the fill lands, and a duplicate would be rejected.
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const t = tracks.get(mint);
      const curve = state.curves.get(mint);
      if (t === undefined || curve === undefined || curve.complete) continue;
      if (t.entryUnit <= 0n) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (mark <= 0n) continue;
      if (mark > t.peak) t.peak = mark;
      const tp1 =
        !t.tookHalf && mark * 10_000n >= t.entryUnit * BigInt(TAKE_PROFIT_1_BPS);
      const tp2 = mark * 10_000n >= t.entryUnit * BigInt(TAKE_PROFIT_2_BPS);
      const sl = mark * 10_000n <= t.entryUnit * BigInt(STOP_LOSS_BPS);
      const trail =
        t.peak * 10_000n >= t.entryUnit * BigInt(TRAIL_ARM_BPS) &&
        mark * 10_000n <= t.peak * BigInt(TRAIL_DROP_BPS);
      const stale =
        state.slot - t.entrySlot > STALE_SLOTS &&
        mark * 10_000n < t.entryUnit * BigInt(STALE_GAIN_BPS);
      let amount = 0n;
      if (tp1) {
        amount = pos.token_amount / 2n; // bank half at +15%
        t.tookHalf = true;
      } else if (tp2 || sl || trail || stale) {
        amount = pos.token_amount; // sell the rest (or everything)
      }
      if (amount > 0n) {
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        pendingSells.add(mint);
      }
    }

    // --- entries: only while the cooldown is off ---------------------------
    if (state.slot >= cooldownUntilSlot) {
      let slots = caps.max_open_positions - state.committedPositionCount();
      const pendingBuys = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      }
      for (const e of batch.events as ChainEvent[]) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (pendingBuys.has(mint)) continue;
        const t = tracks.get(mint);
        if (t === undefined || !entryOk(state, t, mint)) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_CAP_LAMPORTS) continue;
        if (free < amount + tx) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        t.bought = true; // one shot per coin; the fill records the entry
        pendingBuys.add(mint);
        free -= amount + tx;
        slots -= 1;
      }
    }

    return orders;
  },
});
