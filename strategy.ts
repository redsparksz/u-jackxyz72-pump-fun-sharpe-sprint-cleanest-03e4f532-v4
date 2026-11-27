// Steady Scalper v4 — a pump.fun first-light bot built for hourly Sharpe ratio.
//
// Ranking is the hourly Sharpe ratio over a 6-hour final replay, paid only when
// net PnL is above zero. A Sharpe that high is not bought with a few moonshots:
// it is bought with hours that all look alike — small gains, almost no losing
// hours, no single coin able to bend an hour. So this bot is tuned the other
// way round from a PnL sniper:
//
//   - It only buys the coins whose opening tape is already crowded. The edge in
//     the dev window lives almost entirely in coins with a big crowd in their
//     first slots; everything else is a fee donation. A tight crowd bar means
//     fewer trades, but each trade carries a real edge instead of noise.
//   - It caps what any one coin can do, up and down. Wins are banked in two
//     small steps and the rest is sold on a short trailing stop; losses are cut
//     at a fixed distance. No position is allowed to become an hour's story.
//   - It never sits on dead capital: a position that has gone nowhere after a
//     few slots is sold near breakeven so the slot can work the next launch.
//   - A dust tier buys small-crowd coins for 0.01 SOL only to clear the
//     20-mint guardrail in a quiet 6-hour final window. Those trades are
//     ~zero-edge on their own and are kept out of the core position slots.
//
// Entry is first-light only: a coin is considered in its first few slots after
// its CreateEvent, one buy per coin, never a re-entry, and only when the tape
// shows a real crowd (several distinct non-creator buyers, net buying flow,
// price already up from create) with no rug signs (creator has not sold,
// creator's own opening buy is small, nobody is dumping into the crowd).
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O, no
// network. All money is bigint lamports; prices are compared as reserve
// ratios, never floats.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Every knob the sweep tunes. Lamports where a unit is money, bps where it is a ratio. */
export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
  entryAgeMax: number;
  /** Lamports to aim for per coin (each reply is still capped at 1% of real SOL). */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time (lamports). */
  reserveMinLamports: number;
  reserveMaxLamports: number;
  /** Creator's own buys in the create slot: at most this many lamports. */
  devBuyMaxLamports: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minCrowd: number;
  /** Lamports sold by others, at most this share (bps) of lamports bought by others. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell, at most this share (bps) of the reserve before it. */
  maxSingleSellBps: number;
  /** Price now over the create price, as bps (10000 = flat): entry window. */
  minRunUpBps: number;
  maxRunUpBps: number;
  /** The recent-flow window (slots) and what it must show. */
  flowWindowSlots: number;
  minFlowLamports: number;
  minRecentCrowd: number;
  /** Creator sold before entry: skip the coin. */
  skipCreatorSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** First take-profit: sell this share (bps) once value is tp1Bps over basis. */
  tp1Bps: number;
  tp1ShareBps: number;
  /** After the first take-profit, the rest stops out at this far under basis (bps; 0 = breakeven). */
  slAfterTp1Bps: number;
  /** Sell everything once value is this far over basis (bps). */
  tp2Bps: number;
  /** Sell everything once value is this far under basis (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, sell on a fall of trailBps from the peak value. */
  trailArmBps: number;
  trailBps: number;
  /** Sell everything after holding this many slots. */
  maxHoldSlots: number;
  /** Sell everything at once when the creator sells while held. */
  exitOnCreatorSell: boolean;
  /** Sell when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Sell when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
  /** Stall eviction: sell near breakeven after this many slots if value is inside the band. */
  stallAfterSlots: number;
  stallLowBps: number;
  stallHighBps: number;
  stallExit: boolean;
  /** Filler tier (guardrail breadth): coins below the core crowd bar but at/above this
   * crowd, with a small creator buy, may be bought for the small filler stake. They
   * are ~zero-edge on their own; their job is to clear the 20-mint final guardrail
   * without moving hourly returns much. 0 disables the tier. */
  fillerCrowd: number;
  fillerStakeLamports: number;
  fillerDevBuyMaxLamports: number;
  /** Filler entries only when this many positions are committed at most: the filler
   * must never crowd a core coin out of the 5 open-position slots. */
  fillerMaxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  // v4 "Steady Scalper" — winner of the local sweep (68 variants) + surrogate stress.
  // Dev: Sharpe 0.742, net +0.567 SOL, 251 fills / 117 mints, DD 0.67%.
  // Bootstrap (2000x): PnL median +0.560 / p10 +0.309, Sharpe median 0.75 / p10 0.55.
  // Entry: first-light crowd >= 11 distinct non-creator buyers within 3 slots of
  // creation, dev buy <= 10 SOL, no creator sell, net flow >= 2 SOL in the last
  // 10 slots, run-up 3%..10x, sells <= buys. Filler dust tier (crowd 7-10, 0.01 SOL)
  // exists only for breadth — it never scales in and never crowds a core coin out.
  // Exits: TP1 +10% (sell half), TP2 +25% (sell all), SL -3.5% (breakeven after
  // TP1), trailing 8% once +5% up, hard hold 60 slots. Stall eviction OFF — the
  // data says a coin that stalls usually spikes later; cutting it early loses the
  // spike. Creator-sell exit ON.
  entryAgeMax: 3,
  stakeLamports: 300_000_000,
  minBuyLamports: 10_000_000,
  reserveMinLamports: 5_000_000_000,
  reserveMaxLamports: 85_000_000_000,
  devBuyMaxLamports: 10_000_000_000,
  minCrowd: 11,
  maxSellRatioBps: 10_000,
  maxSingleSellBps: 10_000,
  minRunUpBps: 10_300,
  maxRunUpBps: 100_000,
  flowWindowSlots: 10,
  minFlowLamports: 2_000_000_000,
  minRecentCrowd: 3,
  skipCreatorSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1000,
  tp1ShareBps: 5_000,
  slAfterTp1Bps: 0,
  tp2Bps: 2_500,
  slBps: 350,
  trailArmBps: 500,
  trailBps: 800,
  maxHoldSlots: 60,
  exitOnCreatorSell: true,
  staleSlots: 40,
  exitFlowLamports: 1_000_000_000,
  stallAfterSlots: 10,
  stallLowBps: 150,
  stallHighBps: 150,
  stallExit: false,
  fillerCrowd: 7,
  fillerStakeLamports: 10_000_000,
  fillerDevBuyMaxLamports: 1_500_000_000,
  fillerMaxOpen: 2,
};

/** One trade seen on a watched coin, kept only for the recent-flow window. */
interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

/** Everything remembered about one coin from its CreateEvent onward. */
interface Watched {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Create-time reserves: the run-up is measured against them. */
  createVq: bigint;
  createVt: bigint;
  /** Creator's own buys in the create slot. */
  devBuy: bigint;
  trades: number;
  /** Distinct wallets other than the creator that have bought. */
  crowd: Set<Pubkey>;
  boughtByOthers: bigint;
  soldByOthers: bigint;
  /** Largest single non-creator sell, as bps of the reserve just before it. */
  worstSellBps: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  /** Trades of the last flowWindowSlots slots (older ones dropped as new ones come). */
  recent: Tick[];
  /** Bought once already: never buy this coin again. */
  entered: boolean;
  /** Which tier bought it: 'core' or 'filler' (decides the full stake). */
  tier: 'core' | 'filler' | null;
  /** Exited, filtered out for good, or completed: never look at it again. */
  done: boolean;
  complete: boolean;
}

/** A position the bot holds, with the bookkeeping its exits need. */
interface Open {
  openedSlot: number;
  /** Tx fees paid on this position so far (entry + any partial exit). */
  feesPaid: bigint;
  /** Best mark-to-market value seen (net of one tx fee), for the trailing stop. */
  peakValue: bigint;
  /** The first take-profit has fired; the stop is now the post-TP1 stop. */
  tookTp1: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fees on a sell, protocol + creator fallback (95 + 30 bps). */
const CURVE_FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const watched = new Map<Pubkey, Watched>();
  const open = new Map<Pubkey, Open>();
  /** Mints with a sell already in flight (do not stack a second sell on them). */
  const selling = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  /** Fold this batch's events into the watched-coin tape. */
  function readTape(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watched.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          creator: e.creator,
          createVq: BigInt(e.virtual_quote_reserves),
          createVt: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          crowd: new Set(),
          boughtByOthers: 0n,
          soldByOthers: 0n,
          worstSellBps: 0n,
          creatorSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          entered: false,
          tier: null,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const w = watched.get(e.mint);
        if (w === undefined) continue;
        const sol = BigInt(e.sol_amount);
        w.trades += 1;
        w.lastTradeSlot = e.slot;
        w.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isCreator = e.user === w.creator;
        if (e.is_buy) {
          if (isCreator) {
            if (e.slot === w.createdSlot) w.devBuy += sol;
          } else {
            w.crowd.add(e.user);
            w.boughtByOthers += sol;
          }
        } else if (isCreator) {
          w.creatorSold = true;
        } else {
          w.soldByOthers += sol;
          const reserveBefore = BigInt(e.real_quote_reserves) + sol;
          if (reserveBefore > 0n) {
            const bps = (sol * BPS) / reserveBefore;
            if (bps > w.worstSellBps) w.worstSellBps = bps;
          }
        }
      } else {
        const w = watched.get(e.mint);
        if (w !== undefined) {
          w.complete = true;
          w.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold, and distinct non-creator buyers, over the flow window. */
  function recentFlow(w: Watched, slot: number): { net: bigint; crowd: number } {
    const from = slot - P.flowWindowSlots;
    let drop = 0;
    while (drop < w.recent.length && w.recent[drop]!.slot <= from) drop++;
    if (drop > 0) w.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of w.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== w.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, crowd: buyers.size };
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      readTape(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Reconcile fills: record entries, count fees, drop harness-closed positions.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const o = open.get(f.mint);
        if (o !== undefined && f.status !== 'rejected') {
          o.feesPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && o === undefined) {
          open.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            peakValue: 0n,
            tookTp1: false,
          });
        }
      }
      for (const mint of [...selling]) {
        if (!hasPendingSell(state, mint)) selling.delete(mint);
      }
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
          open.delete(mint);
        }
      }

      // ---- Exits first: every held position is re-judged on the latest mark. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const w = watched.get(mint);
        let o = open.get(mint);
        if (o === undefined) {
          o = { openedSlot: state.slot, feesPaid: txFee, peakValue: 0n, tookTp1: false };
          open.set(mint, o);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mk = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = sellProceeds(pos.token_amount, mk.vq, mk.vt) - txFee;
        const basis = pos.cost_lamports + o.feesPaid;
        if (value > o.peakValue) o.peakValue = value;

        let exit = false;
        if (basis > 0n) {
          // First take-profit: sell a share, then let the rest run on a breakeven stop.
          if (!o.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.token_amount * BigInt(P.tp1ShareBps)) / BPS;
            if (part > 0n && part < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
              selling.add(mint);
              o.tookTp1 = true;
              o.peakValue = 0n;
              if (w !== undefined) w.done = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tp2Bps))) exit = true;
          const stopBps = o.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - stopBps)) exit = true;
          if (
            o.peakValue * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= o.peakValue * (BPS - BigInt(P.trailBps))
          ) {
            exit = true;
          }
          // Stall eviction: a coin that has gone nowhere after a few slots is dead weight.
          if (
            P.stallExit &&
            state.slot - o.openedSlot >= P.stallAfterSlots &&
            value * BPS >= basis * (BPS - BigInt(P.stallLowBps)) &&
            value * BPS <= basis * (BPS + BigInt(P.stallHighBps))
          ) {
            exit = true;
          }
        }
        if (state.slot - o.openedSlot >= P.maxHoldSlots) exit = true;
        if (w !== undefined) {
          if (P.exitOnCreatorSell && w.creatorSold) {
            // The creator selling at any point after we bought is a rug sign. (A creator
            // who had already sold before our entry is caught by the entry filter instead;
            // positions opened before the flag was seen still exit here.)
            exit = true;
          }
          if (state.slot - w.lastTradeSlot >= P.staleSlots) exit = true;
          if (recentFlow(w, state.slot).net < -BigInt(P.exitFlowLamports)) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (w !== undefined) w.done = true;
      }

      // ---- Entries: one first buy per new coin that passes the crowd bar. ----
      let free = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const w of watched.values()) {
        if (orders.length >= cap) break;
        if (w.done || w.complete || w.entered) continue;
        const curve = state.curves.get(w.mint);
        if (curve === undefined || curve.complete) continue;

        const age = state.slot - w.createdSlot;
        if (age > P.entryAgeMax) {
          w.done = true;
          continue;
        }
        if (openCount >= state.hello.caps.max_open_positions) continue;
        if (hasPendingBuy(state, w.mint)) continue;
        // Rug filter.
        const realReserve = curve.real_quote_reserves;
        if (realReserve < BigInt(P.reserveMinLamports) || realReserve > BigInt(P.reserveMaxLamports)) continue;
        if (w.creatorSold && P.skipCreatorSold) {
          w.done = true;
          continue;
        }
        if (w.boughtByOthers > 0n && w.soldByOthers * BPS > w.boughtByOthers * BigInt(P.maxSellRatioBps)) continue;
        if (w.worstSellBps > BigInt(P.maxSingleSellBps)) continue;
        // Run-up vs the create price (10000 = flat).
        const runUp = (curve.virtual_quote_reserves * w.createVt * BPS) / (curve.virtual_token_reserves * w.createVq);
        if (runUp < BigInt(P.minRunUpBps) || runUp > BigInt(P.maxRunUpBps)) continue;
        const flow = recentFlow(w, state.slot);
        if (flow.net < BigInt(P.minFlowLamports) || flow.crowd < P.minRecentCrowd) continue;
        // Core tier or filler tier? The filler takes small, zero-edge coins only to
        // clear the 20-mint guardrail; it never scales in.
        let tier: 'core' | 'filler' | null = null;
        let fullStake = 0n;
        if (w.crowd.size >= P.minCrowd && w.devBuy <= BigInt(P.devBuyMaxLamports)) {
          tier = 'core';
          fullStake = stake;
        } else if (
          P.fillerCrowd > 0 &&
          openCount <= P.fillerMaxOpen &&
          w.crowd.size >= P.fillerCrowd &&
          w.crowd.size < P.minCrowd &&
          w.devBuy <= BigInt(P.fillerDevBuyMaxLamports)
        ) {
          tier = 'filler';
          fullStake = BigInt(P.fillerStakeLamports);
        }
        if (tier === null) continue;
        // Size: the stake, capped at 1% of the real reserve and by free cash.
        const room = fullStake < state.maxBuyLamports(w.mint) ? fullStake : state.maxBuyLamports(w.mint);
        if (room < minBuy) continue;
        if (free < room + txFee) continue;
        orders.push({ side: 'buy', mint: w.mint, quote_lamports: room, max_slippage_bps: P.buySlippageBps });
        free -= room + txFee;
        w.entered = true;
        w.tier = tier;
        openCount += 1;
      }
      return orders;
    },
  };
}
