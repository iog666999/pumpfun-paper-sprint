// Pump.fun 6h Paper Sprint bot: two legs, one position per mint.
//
//   BASE ("flow flip"): small quick flips on mid-curve coins with confirmed
//     buy flow. Stake 0.012 SOL, TP +10%, SL -20%, max hold 100 slots.
//     This leg exists to clear the guardrail (>= 20 distinct coins with
//     >= 0.01 SOL round trips) at a small expected cost.
//   LOT ("deep-curve ride"): big bets on coins whose real SOL reserve has
//     reached >= 50 SOL. On the dev window such coins complete (migrate,
//     price ~14.7x create) about half the time; the leg rides them with a
//     wide stop (-30%), a far take-profit (+200%) and a 500-slot cap so a
//     completion close banks the move instead of an early exit.
//
// Why these shapes (dev-window evidence, 24h / 1222 coins):
//   - Price is almost a deterministic function of real SOL reserves, so
//     "momentum" is reserve inflow; most coins peak early and bleed back.
//   - Fast flips with TP +10% / SL -20% / hold 100 lose ~0.10 SOL per
//     24h over ~236 coins (fees dominate); larger stakes only scale the loss.
//   - Buying at real-reserve >= 50 SOL with TP +200% / SL -30% / hold 750
//     made +0.52 SOL over 16 coins in the dev window, positive in 3 of the
//     4 six-hour quarters (-0.03 / +0.08 / +0.54 / +0.11); at >= 40 SOL the
//     halves disagree (-0.15 / +0.91). The edge lives in the few completers,
//     so the leg is sized 0.4 SOL (the 1%-of-reserve cap at 50 SOL is 0.5 SOL)
//     and the base leg keeps the entry guardrail-qualified. The kit's own
//     stress test (20 rebuilt windows) still shows a median near zero, so
//     the dev score is not a stable expectation — see REPORT.md.
//   - The final window is 6h of unseen coins, so nothing here is tuned to
//     a single coin: every threshold is a round number in a flat region of
//     the offline grid (see REPORT.md).
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration
// only over insertion-ordered maps fed by the batch stream. All money math
// is BigInt lamports.

import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, charged on sells (and buys, inside quote)
const MAX_SLIPPAGE_BPS = 10_000;

export interface LegParams {
  name: 'base' | 'lot';
  stakeLamports: bigint;
  minBuyLamports: bigint;
  minRqLamports: bigint;
  maxRqLamports: bigint;
  entryWindow: number; // slots of tape to measure flow over
  minNetLamports: bigint; // net buy SOL over the window
  minBuys: number;
  minBuyers: number;
  minRunupBps: bigint; // price now vs create price, minus 1, in bps
  maxRunupBps: bigint;
  tpBps: bigint; // take profit, bps over cost
  slBps: bigint; // stop loss, bps under cost
  maxHold: number; // slots
  exitOnDevSell: boolean;
}

export const BASE_LEG: LegParams = {
  name: 'base',
  stakeLamports: 12_000_000n, // 0.012 SOL: just above the 0.01 SOL round-trip bar
  minBuyLamports: 10_000_000n,
  minRqLamports: 5_000_000_000n,
  maxRqLamports: 30_000_000_000n,
  entryWindow: 30,
  minNetLamports: 2_000_000_000n,
  minBuys: 5,
  minBuyers: 8,
  minRunupBps: 500n,
  maxRunupBps: 10_000n,
  tpBps: 1_000n,
  slBps: 2_000n,
  maxHold: 100,
  exitOnDevSell: true,
};

export const LOT_LEG: LegParams = {
  name: 'lot',
  stakeLamports: 400_000_000n, // 0.4 SOL; the 1% reserve cap binds first below 40 SOL rq
  minBuyLamports: 10_000_000n,
  minRqLamports: 50_000_000_000n,
  maxRqLamports: 1_000_000_000_000_000n,
  entryWindow: 100,
  minNetLamports: 500_000_000n,
  minBuys: 3,
  minBuyers: 5,
  minRunupBps: 0n,
  maxRunupBps: 100_000n,
  tpBps: 20_000n,
  slBps: 3_000n,
  maxHold: 750,
  exitOnDevSell: false,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Tape {
  created: number | null;
  creator: Pubkey | null;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  trades: Tick[];
  enteredLegs: Set<'base' | 'lot'>;
  complete: boolean;
}

interface Held {
  leg: LegParams;
  openedSlot: number;
  txPaid: bigint;
  peakValue: bigint;
}

/** What selling `tokens` against (vq, vt) pays after curve fees (1.25%). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        vq0: 0n,
        vt0: 1n,
        devBuy: 0n,
        devSold: false,
        buyers: new Set(),
        trades: [],
        enteredLegs: new Set(),
        complete: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = state.txFeeLamports();
      const traded = new Set<Pubkey>();

      for (const e of batch.events) {
        const t = tapeOf(e.mint);
        if (e.event === 'CreateEvent') {
          t.created = e.slot;
          t.creator = e.creator;
          t.vq0 = BigInt(e.virtual_quote_reserves);
          t.vt0 = BigInt(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const sol = BigInt(e.sol_amount);
          t.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          if (e.is_buy) {
            if (e.user === t.creator && e.slot === t.created) t.devBuy += sol;
            else if (e.user !== t.creator) t.buyers.add(e.user);
          } else if (e.user === t.creator) {
            t.devSold = true;
          }
        } else {
          t.complete = true;
        }
      }
      // Prune tapes to the longest window any leg needs.
      const keep = Math.max(BASE_LEG.entryWindow, LOT_LEG.entryWindow) + 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      // Account fills: tx fees paid, and new positions (from our own buys).
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
        else pendingSell.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return { vq: BigInt(mk.virtual_quote_reserves), vt: BigInt(mk.virtual_token_reserves) };
        }
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // --- Exits first. ---
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy.has(mint) && !pendingSell.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue; // harness closes it
        if (pendingSell.has(mint)) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const value = sellValue(pos.token_amount, r.vq, r.vt) - tx;
        if (value > h.peakValue) h.peakValue = value;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS <= basis * (BPS - h.leg.slBps)) exit = true;
          if (value * BPS >= basis * (BPS + h.leg.tpBps)) exit = true;
        }
        if (now - h.openedSlot >= h.leg.maxHold) exit = true;
        if (h.leg.exitOnDevSell && tapes.get(mint)?.devSold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }

      // --- Entries. Lottery leg first (it is the money leg), then base. ---
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      // state.committedPositionCount() does not see the orders of this reply
      // yet, so count them locally to never exceed the position cap.
      let open = state.committedPositionCount();
      const flow = (t: Tape, window: number): { net: bigint; buys: number; buyers: number } => {
        let net = 0n;
        let buys = 0;
        const buyers = new Set<Pubkey>();
        for (const tr of t.trades) {
          if (tr.slot <= now - window) continue;
          if (tr.isBuy) {
            net += tr.sol;
            buys++;
            buyers.add(tr.user);
          } else {
            net -= tr.sol;
          }
        }
        return { net, buys, buyers: buyers.size };
      };

      for (const leg of [LOT_LEG, BASE_LEG]) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const t = tapes.get(mint)!;
          if (t.created === null || t.complete) continue;
          if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          if (t.enteredLegs.has(leg.name)) continue;
          if (t.devSold) continue; // both legs skip creator-sold launches
          if (open >= state.hello.caps.max_open_positions) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = curve.real_quote_reserves;
          if (rq < leg.minRqLamports || rq > leg.maxRqLamports) continue;
          const fl = flow(t, leg.entryWindow);
          if (fl.buys < leg.minBuys || fl.buyers < leg.minBuyers) continue;
          if (fl.net < leg.minNetLamports) continue;
          // Price run-up vs create: (vq/vt) / (vq0/vt0) - 1, in bps, cross-multiplied.
          const runupBps =
            (curve.virtual_quote_reserves * t.vt0 * BPS) / (curve.virtual_token_reserves * t.vq0) - BPS;
          if (runupBps < leg.minRunupBps || runupBps > leg.maxRunupBps) continue;
          const capBuy = state.maxBuyLamports(mint);
          let amount = leg.stakeLamports < capBuy ? leg.stakeLamports : capBuy;
          if (amount < leg.minBuyLamports) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          free -= amount + tx;
          open += 1;
          t.enteredLegs.add(leg.name);
          // Record the position now; the fill (slot +2) confirms it. If the
          // buy is rejected the cleanup pass drops it when no position shows.
          held.set(mint, { leg, openedSlot: now, txPaid: 0n, peakValue: 0n });
        }
      }
      return orders;
    },
  };
}
