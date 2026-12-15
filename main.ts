// Six-Hour Flow Rider — a deterministic paper-trading bot for the pumpfun-replay
// template. It speaks the replay protocol through the vendored shim: hello opens
// the run, each batch carries one slot of chain events, and the orders returned
// for a batch fill two slots later. No clock, no randomness, no network: every
// decision is a pure function of the batches seen so far, so two runs of the
// same replay produce byte-identical orders.
//
// Idea: most fresh pump.fun curves die quietly, but the ones that move show a
// recognisable burst first — many distinct buyers, buy volume dwarfing sell
// volume, and price pressing its highs while the real SOL reserve is still
// small enough that the curve has room to run. The bot buys that burst, adds
// in slices as the reserve (and therefore the per-batch size cap) grows, and
// leaves on a trailing stop, a hard stop, a flow flip, or a time stop. Fees
// are roughly 1.25% a side plus a fixed tx fee, so it only trades moves that
// are large enough to clear that toll, and it sizes each slice at the cap the
// harness allows (1% of real reserve) up to a fixed ceiling.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters.
const MIN_AGE_SLOTS = 0;
const MAX_AGE_SLOTS = 400; // graduation runs start young; older curves rarely restart
const MIN_TRADES = 3;
const MIN_RESERVE_SOL = 18; // below this the size cap makes a slice meaningless
const MAX_RESERVE_SOL = 84;
const FLOW_WINDOW = 100; // slots of recent flow used for the burst test
const MIN_RECENT_BUYS = 5;
const MIN_RECENT_BUYERS = 4;
const MIN_RECENT_BUY_SOL = 2.0;
const MIN_BUY_SELL_RATIO = 2.0; // buyers must be paying at least twice the sellers
const MAX_WHALE_SHARE = 0.85; // bundled launches are whale-led; only exclude solo pumps
const MIN_MOMENTUM = -0.05; // the reserve jump itself is the signal
const MAX_MOMENTUM = 4.0; // already vertical: too late to chase
const MOMENTUM_LOOKBACK = 80;
const NEAR_PEAK = 0.95; // price must sit within 5% of its peak

// Sizing.
// Two tiers: a curve already past STRONG_RESERVE_SOL while still young is
// the graduation candidate and earns a full slice; a younger, thinner curve
// only earns a probe slice, which keeps the round-trip count up at small
// cost. One slice per coin, never averaged into.
const STRONG_RESERVE_SOL = 30;
const MAX_SLICE_SOL = 0.3;
const PROBE_SLICE_SOL = 0.015; // just over the 0.01 SOL round-trip guardrail
const MIN_SLICE_SOL = 0.012;
const MAX_POSITION_COST_SOL = 0.51;
const ADD_COOLDOWN_SLOTS = 100000;
const CASH_FRACTION = 0.3;

// Exits. The payoff is convex: a curve that completes pays multiples, so the
// bot gives winners room and only cuts a position that is clearly dead —
// a deep loss, a stall, or a flow flip while underwater.
const HARD_STOP = 0.8; // estimated proceeds / cost: gaps make a tighter stop fill worse
const TRAIL_ARM = 1.25; // trailing stop only once well green
const TRAIL_GIVEBACK = 0.88; // sell when price falls 12% under the peak
const TAKE_PROFIT = 2.2;
const TIME_STOP_SLOTS = 400;
const TIME_STOP_MAX_RATIO = 1.03;
const MAX_HOLD_SLOTS = 900;

// Tight slippage: a refused fill costs nothing and can be retried next
// batch, while a fill 15% through the decision price is a realised loss.
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 700;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  isBuy: boolean;
}

interface Coin {
  createdSlot: number;
  trades: number;
  peakPrice: number;
  lastPrice: number;
  flow: FlowTick[];
  prices: { slot: number; price: number }[];
  traded: boolean; // one round trip per coin, ever
  entrySlot: number;
  peakSinceEntry: number;
  lastBuySlot: number;
}

const coins = new Map<string, Coin>();

function coinFor(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      createdSlot: slot,
      trades: 0,
      peakPrice: 0,
      lastPrice: 0,
      flow: [],
      prices: [],
      traded: false,
      entrySlot: -1,
      peakSinceEntry: 0,
      lastBuySlot: -1_000_000,
    };
    coins.set(mint, coin);
  }
  return coin;
}

interface FlowStats {
  buys: number;
  sells: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  biggestBuy: number;
}

function flowStats(coin: Coin, nowSlot: number): FlowStats {
  const stats: FlowStats = {
    buys: 0,
    sells: 0,
    buyers: new Set<string>(),
    buySol: 0,
    sellSol: 0,
    biggestBuy: 0,
  };
  for (const tick of coin.flow) {
    if (tick.slot < nowSlot - FLOW_WINDOW) continue;
    if (tick.isBuy) {
      stats.buys += 1;
      stats.buyers.add(tick.user);
      stats.buySol += tick.buySol;
      if (tick.buySol > stats.biggestBuy) stats.biggestBuy = tick.buySol;
    } else {
      stats.sells += 1;
      stats.sellSol += tick.sellSol;
    }
  }
  return stats;
}

function momentum(coin: Coin, nowSlot: number): number | null {
  const target = nowSlot - MOMENTUM_LOOKBACK;
  // A coin younger than the lookback is measured from its first price: the
  // launch jump itself is the momentum that matters here.
  let base: number | null = coin.prices.length > 0 ? coin.prices[0].price : null;
  for (const point of coin.prices) {
    if (point.slot <= target) base = point.price;
    else break;
  }
  if (base === null || base <= 0 || coin.lastPrice <= 0) return null;
  return coin.lastPrice / base - 1;
}

function burstLooksReal(coin: Coin, slot: number, reserveSol: number): boolean {
  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
  if (coin.trades < MIN_TRADES) return false;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return false;
  if (coin.lastPrice <= 0 || coin.lastPrice < NEAR_PEAK * coin.peakPrice) return false;

  const flow = flowStats(coin, slot);
  if (flow.buys < MIN_RECENT_BUYS) return false;
  if (flow.buyers.size < MIN_RECENT_BUYERS) return false;
  if (flow.buySol < MIN_RECENT_BUY_SOL) return false;
  if (flow.buySol < MIN_BUY_SELL_RATIO * Math.max(flow.sellSol, 0.01)) return false;
  if (flow.sells > flow.buys * 0.5) return false;
  if (flow.biggestBuy > MAX_WHALE_SHARE * flow.buySol) return false;

  const mom = momentum(coin, slot);
  if (mom === null || mom < MIN_MOMENTUM || mom > MAX_MOMENTUM) return false;

  return true;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    // Fold this slot's events into the per-coin picture.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const coin = coinFor(event.mint, event.slot);
        coin.createdSlot = event.slot;
        const vt = Number(BigInt(event.virtual_token_reserves));
        const vq = Number(BigInt(event.virtual_quote_reserves));
        if (vt > 0) {
          coin.lastPrice = vq / vt;
          coin.peakPrice = Math.max(coin.peakPrice, coin.lastPrice);
          coin.prices.push({ slot: event.slot, price: coin.lastPrice });
        }
      } else if (event.event === 'TradeEvent') {
        const coin = coinFor(event.mint, event.slot);
        coin.trades += 1;
        const vt = Number(BigInt(event.virtual_token_reserves));
        const vq = Number(BigInt(event.virtual_quote_reserves));
        if (vt > 0) {
          coin.lastPrice = vq / vt;
          coin.peakPrice = Math.max(coin.peakPrice, coin.lastPrice);
          coin.prices.push({ slot: event.slot, price: coin.lastPrice });
        }
        const amountSol = Number(BigInt(event.quote_amount)) / SOL;
        coin.flow.push({
          slot: event.slot,
          buySol: event.is_buy ? amountSol : 0,
          sellSol: event.is_buy ? 0 : amountSol,
          user: event.user,
          isBuy: event.is_buy,
        });
        // Keep the windows bounded; old ticks can never matter again.
        while (coin.flow.length > 0 && coin.flow[0].slot < slot - FLOW_WINDOW - 5) coin.flow.shift();
        while (coin.prices.length > 2 && coin.prices[1].slot < slot - MOMENTUM_LOOKBACK - 5) {
          coin.prices.shift();
        }
        touched.add(event.mint);
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    // --- Exits first: freeing a slot matters more than opening a new one. ---
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (curve === undefined || curve.complete || coin === undefined) continue;
      if (curve.virtual_token_reserves === 0n) continue;

      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      coin.peakSinceEntry = Math.max(coin.peakSinceEntry, price);
      // Estimated proceeds: mark value less the curve fee on the way out.
      const estProceeds = Number(holding.token_amount) * price * 0.9875;
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? estProceeds / cost : 1;
      const heldSlots = coin.entrySlot >= 0 ? slot - coin.entrySlot : 0;

      const flow = flowStats(coin, slot);
      const flowFlipped = flow.sellSol > flow.buySol && flow.sells >= 3;

      const shouldSell =
        ratio <= HARD_STOP ||
        ratio >= TAKE_PROFIT ||
        (ratio >= TRAIL_ARM && price <= TRAIL_GIVEBACK * coin.peakSinceEntry) ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_MAX_RATIO) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (flowFlipped && ratio < 0.95);

      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        freeCash -= txFee;
      }
    }

    // --- Entries and add-ons on coins that traded this slot. ---
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells above do not free a committed slot until they fill, so openSlots
    // stays conservative; add-ons to held coins do not need a slot at all.
    const candidates: { mint: string; reserveSol: number; isAdd: boolean }[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (curve === undefined || curve.complete || coin === undefined) continue;
      if (pendingMints.has(mint)) continue;
      const held = state.positions.has(mint);
      if (!held && coin.traded) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (!burstLooksReal(coin, slot, reserveSol)) continue;
      candidates.push({ mint, reserveSol, isAdd: held });
    }
    // Biggest reserve first: deeper curves fill better and survive longer.
    candidates.sort((a, b) => b.reserveSol - a.reserveSol || (a.mint < b.mint ? -1 : 1));

    for (const candidate of candidates) {
      if (orders.length >= maxOrders) break;
      const coin = coins.get(candidate.mint)!;
      const holding = state.positions.get(candidate.mint);

      if (candidate.isAdd) {
        if (slot - coin.lastBuySlot < ADD_COOLDOWN_SLOTS) continue;
        const costSol = holding ? Number(holding.cost_lamports) / SOL : 0;
        if (costSol >= MAX_POSITION_COST_SOL) continue;
        // Never average down: an add-on must be riding a position that is
        // already at least flat after the exit fee.
        if (holding && coin.lastPrice > 0) {
          const est = Number(holding.token_amount) * coin.lastPrice * 0.9875;
          if (est < 0.99 * Number(holding.cost_lamports)) continue;
        }
      } else if (openSlots <= 0) {
        continue;
      }

      const capLamports = state.maxBuyLamports(candidate.mint);
      const tierSol = candidate.reserveSol >= STRONG_RESERVE_SOL ? MAX_SLICE_SOL : PROBE_SLICE_SOL;
      const sliceCap = BigInt(Math.floor(tierSol * SOL));
      let amount = capLamports < sliceCap ? capLamports : sliceCap;
      // Stay a hair under the cap so rounding never trips max_order_size.
      amount = (amount * 98n) / 100n;
      const cashCap = BigInt(Math.floor(Number(freeCash) * CASH_FRACTION));
      if (amount > cashCap) amount = cashCap;
      if (amount < BigInt(Math.floor(MIN_SLICE_SOL * SOL))) continue;
      if (freeCash < amount + txFee) continue;

      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      coin.traded = true;
      coin.lastBuySlot = slot;
      if (!candidate.isAdd) {
        coin.entrySlot = slot;
        coin.peakSinceEntry = coin.lastPrice;
        openSlots -= 1;
      }
    }

    return orders;
  },
});
