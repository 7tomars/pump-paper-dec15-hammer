// Pump.fun paper-replay bot, winner-only ladder variant: dispersed-demand
// seed, adds only once the position is already +8%.
//
// Dev-dataset 6h slices showed looser momentum entries lose after fees and
// latency; the surviving entry state was extreme dispersed buy pressure
// (60s buy ratio >= 0.92, top buyer <= 20% of buy volume, +18% in 60s,
// real reserves 5-35 SOL, near peak). Seed at the 1% cap, add for <= 120s
// while demand stays extreme and mult >= 1.08, capped at 6x seed cost.
// Mechanical exits: -12% stop, bank half at +25%, half the rest at 2x,
// 18% trail after +35%, 10-minute stagnation exit. One entry per mint.
//
// hello sets capital/caps; each batch folds events into tape state and
// returns orders for that slot. Deterministic, no clock/env/random.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const LAM = Number(LAMPORTS_PER_SOL);
const P = {
  seedMinRq: 5, seedMaxRq: 35, seedMaxAge: 900,
  minBuyers60: 8, minBuyVol60: 2, minBuyRatio: 0.92,
  maxPeakDd: 0.12, maxTopShare: 0.20, minRet60: 0.18, minScore: 5.5,
  seedFrac: 0.045, seedMaxSol: 0.45,
  addEverySlots: 2, addWindowSec: 120, maxCostMultiple: 6,
  addFrac: 0.05, targetBase: 0.25, targetStrong: 0.40, targetMax: 0.55,
  addMinScore: 6, addMinMult: 1.08, addMaxPeakDd: 0.08, addMinBuyRatio: 0.85,
  maxCostFrac: 0.30, totalExposure: 0.97,
  stopLoss: 0.12, trailArm: 1.35, trail: 0.18,
  tp1Mult: 1.25, tp1Frac: 0.5, tp2Mult: 2.0, tp2Frac: 0.5,
  stagnantSec: 600, stagnantRet: 0.05,
  buySlip: 900, addSlip: 700, sellSlip: 2500,
  guardrailRelaxSec: 7200,
};

type Trade = { t: number; buy: boolean; q: number; user: string; rq: number; pr: number };
type Mint = {
  creator: string; createdT: number; initPrice: number; peakPrice: number;
  creatorBuy: number; creatorSell: number; hist: Trade[]; complete: boolean;
};
type PosMeta = {
  entryT: number; seedCost: number; peakValue: number; lastAddSlot: number; tpStage: number;
};

const mints = new Map<string, Mint>();
const posMeta = new Map<string, PosMeta>();
const entered = new Set<string>();
const boughtTotal = new Map<string, number>();
const roundTrips = new Set<string>();
let firstT: number | null = null;
let now = 0;

function windowStats(m: Mint, sec: number) {
  let buyVol = 0, sellVol = 0;
  const buyers = new Set<string>(); const buyerVol = new Map<string, number>();
  for (let i = m.hist.length - 1; i >= 0; i--) {
    const h = m.hist[i];
    if (h.t < now - sec) break;
    if (h.buy) {
      buyVol += h.q; buyers.add(h.user);
      buyerVol.set(h.user, (buyerVol.get(h.user) || 0) + h.q);
    } else sellVol += h.q;
  }
  let topBuyer = 0;
  for (const v of buyerVol.values()) if (v > topBuyer) topBuyer = v;
  return { buyVol, sellVol, buyers: buyers.size, topBuyer };
}

function features(state: any, mint: string, m: Mint) {
  const curve = state.curves.get(mint);
  const rq = curve ? Number(curve.real_quote_reserves) / LAM : 0;
  const pr = curve && curve.virtual_token_reserves > 0n
    ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves) : 0;
  const s60 = windowStats(m, 60);
  const s15 = windowStats(m, 15);
  const buyRatio = s60.buyVol / Math.max(0.0001, s60.buyVol + s60.sellVol);
  let pr60 = m.initPrice, rq60 = 0;
  for (let i = m.hist.length - 1; i >= 0; i--) {
    if (m.hist[i].t <= now - 60) { pr60 = m.hist[i].pr; rq60 = m.hist[i].rq; break; }
  }
  const ret60 = pr60 > 0 ? pr / pr60 - 1 : 0;
  const peakDd = m.peakPrice > 0 ? 1 - pr / m.peakPrice : 0;
  const velocity = rq - rq60;
  const score =
    Math.log1p(s60.buyers) * 1.15 +
    Math.log1p(s60.buyVol) * 0.85 +
    Math.log1p(Math.max(0, s15.buyVol - s15.sellVol)) * 0.8 +
    (buyRatio - 0.5) * 3.2 +
    Math.log1p(Math.max(0, velocity)) * 0.9 -
    peakDd * 4.0 -
    Math.max(0, s60.sellVol - s60.buyVol) * 0.15;
  return { rq, pr, s60, s15, buyRatio, ret60, peakDd, score, age: now - m.createdT };
}

function closeValue(state: any, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.token_amount === 0n) return 0;
  const t = pos.token_amount;
  const gross = (t * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + t);
  return (Number(gross) / LAM) * 0.9875;
}

await runBot({
  onHello(_state: any) {},
  onBatch(state: any, batch: any) {
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time != null) {
        now = Math.max(now, e.block_time);
        if (firstT === null) firstT = now;
      }
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          creator: e.creator, createdT: e.block_time ?? now,
          initPrice: Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves)),
          peakPrice: 0, creatorBuy: 0, creatorSell: 0, hist: [], complete: false,
        });
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        let m = mints.get(e.mint);
        if (!m) {
          m = { creator: e.creator, createdT: e.block_time ?? now, initPrice: 0, peakPrice: 0, creatorBuy: 0, creatorSell: 0, hist: [], complete: false };
          mints.set(e.mint, m);
        }
        const pr = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        if (m.initPrice === 0) m.initPrice = pr;
        if (pr > m.peakPrice) m.peakPrice = pr;
        const q = Number(BigInt(e.quote_amount)) / LAM;
        if (e.user === m.creator) { if (e.is_buy) m.creatorBuy += q; else m.creatorSell += q; }
        m.hist.push({ t: e.block_time ?? now, buy: e.is_buy, q, user: e.user, rq: Number(BigInt(e.real_quote_reserves)) / LAM, pr });
        if (m.hist.length > 4000) m.hist.splice(0, 2000);
        touched.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        const m = mints.get(e.mint);
        if (m) m.complete = true;
        touched.add(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtTotal.set(f.mint, (boughtTotal.get(f.mint) || 0) + Number(BigInt(f.quote_lamports)) / LAM);
        if (!posMeta.has(f.mint)) {
          posMeta.set(f.mint, { entryT: now, seedCost: Number(BigInt(f.quote_lamports)) / LAM, peakValue: 0, lastAddSlot: -999, tpStage: 0 });
        }
      } else if ((boughtTotal.get(f.mint) || 0) >= 0.01) {
        roundTrips.add(f.mint);
      }
    }

    const orders: any[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let freeCash = Number(state.freeCashLamports()) / LAM;
    let committed = state.committedPositionCount();
    let exposure = 0;
    for (const mint of state.positions.keys()) exposure += closeValue(state, mint);
    const equity = Number(state.cash) / LAM + exposure;
    const elapsed = firstT === null ? 0 : now - firstT;
    const sellQueued = new Set<string>();

    for (const [mint, pos] of [...state.positions.entries()]) {
      const m = mints.get(mint);
      if (!m || m.complete) continue;
      let meta = posMeta.get(mint);
      if (!meta) {
        meta = { entryT: now, seedCost: Number(pos.cost_lamports) / LAM, peakValue: 0, lastAddSlot: -999, tpStage: 0 };
        posMeta.set(mint, meta);
      }
      const val = closeValue(state, mint);
      const cost = Number(pos.cost_lamports) / LAM;
      const mult = cost > 0 ? val / cost : 1;
      if (val > meta.peakValue) meta.peakValue = val;
      let sellFrac = 0;
      if (mult <= 1 - P.stopLoss && now - meta.entryT > 20) sellFrac = 1;
      else if (meta.peakValue >= cost * P.trailArm && val <= meta.peakValue * (1 - P.trail)) sellFrac = 1;
      else if (now - meta.entryT > P.stagnantSec && mult < 1 + P.stagnantRet && windowStats(m, 60).buyers < 6) sellFrac = 1;
      else if (meta.tpStage === 0 && mult >= P.tp1Mult) { sellFrac = P.tp1Frac; meta.tpStage = 1; }
      else if (meta.tpStage === 1 && mult >= P.tp2Mult) { sellFrac = P.tp2Frac; meta.tpStage = 2; }
      if (sellFrac > 0 && !pendingMints.has(mint) && orders.length < 16) {
        const tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.sellSlip });
          sellQueued.add(mint);
          if (sellFrac >= 1) committed--;
        }
        continue;
      }
      if (batch.slot - meta.lastAddSlot >= P.addEverySlots && !pendingMints.has(mint) && orders.length < 16) {
        const f = features(state, mint, m);
        const strong = f.score > 6.2 || f.rq > 18;
        const exceptional = f.score > 7.6 && f.buyRatio > 0.68;
        const target = equity * (exceptional ? P.targetMax : strong ? P.targetStrong : P.targetBase);
        const cap = Number(state.maxBuyLamports(mint)) / LAM;
        const room = Math.min(cap, target - val, equity * P.addFrac, freeCash - 0.01);
        const demandOk =
          now - meta.entryT <= P.addWindowSec &&
          cost < meta.seedCost * P.maxCostMultiple &&
          f.score >= P.addMinScore && mult >= P.addMinMult &&
          f.s60.buyVol > f.s60.sellVol * 0.85 &&
          f.buyRatio > P.addMinBuyRatio && f.peakDd < P.addMaxPeakDd &&
          cost < equity * P.maxCostFrac;
        if (demandOk && room >= 0.01 && exposure < equity * P.totalExposure) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(room * LAM)), max_slippage_bps: P.addSlip });
          meta.lastAddSlot = batch.slot;
          freeCash -= room;
          exposure += room;
        }
      }
    }

    const relax = elapsed > P.guardrailRelaxSec && roundTrips.size + state.positions.size < 20;
    const cands: any[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint) || sellQueued.has(mint)) continue;
      if (entered.has(mint)) continue;
      const m = mints.get(mint);
      if (!m || m.complete) continue;
      const f = features(state, mint, m);
      if (f.age > P.seedMaxAge && !relax) continue;
      if (f.rq < P.seedMinRq || f.rq > P.seedMaxRq) continue;
      if (f.s60.buyers < (relax ? 4 : P.minBuyers60)) continue;
      if (f.s60.buyVol < Math.max(relax ? 0.35 : P.minBuyVol60, f.rq * 0.12)) continue;
      if (f.score < P.minScore) continue;
      if (f.buyRatio < (relax ? 0.52 : P.minBuyRatio)) continue;
      if (f.peakDd > P.maxPeakDd) continue;
      if (!relax && f.ret60 < P.minRet60) continue;
      if (f.s60.buyVol > 0 && f.s60.topBuyer / f.s60.buyVol > P.maxTopShare) continue;
      if (m.creatorSell > Math.max(0.6, m.creatorBuy * 0.8) && f.rq < 12) continue;
      cands.push({ mint, f });
    }
    cands.sort((a, b) => b.f.score - a.f.score);
    for (const c of cands) {
      if (orders.length >= 16 || committed >= 5) break;
      const cap = Number(state.maxBuyLamports(c.mint)) / LAM;
      const size = Math.min(cap, equity * P.seedFrac, P.seedMaxSol, freeCash - 0.01);
      if (size < 0.01) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(size * LAM)), max_slippage_bps: P.buySlip });
      entered.add(c.mint);
      committed++;
      freeCash -= size;
      exposure += size;
    }
    return orders;
  },
  onDone(_state: any, _done: any) {},
});
