import { type BuiltTx, guard, type Payer, validity } from "@meshsdk/core";

import {
  type Auction,
  type BaskoContract,
  LOVELACE,
  leavePayout,
  markOf,
  priceFor,
  RESERVE_LOVELACE,
  Redeemer,
  toValue,
  unitOf,
  updateMarks,
} from "./basko.js";

// "Try to rob Basko": each attack builds a real transaction against the live
// basket. Building runs the on-chain scripts (Mesh's local evaluator), so a
// rejected attack never reaches the chain. Every attack here MUST fail.

export type AttackName =
  | "overdraw-on-leave"
  | "stranger-opens-auction"
  | "fake-price-auction"
  | "oversized-auction"
  | "drain-basket"
  | "underpay-auction"
  | "control-honest-auction";

export const ATTACKS: Record<AttackName, string> = {
  "overdraw-on-leave": "Leave with 10 BASKO but take twice your fair share",
  "stranger-opens-auction": "A stranger (not the rebalancer) opens an auction",
  "fake-price-auction": "Replay the Indexed Finance trick: sell tBTC at half its price",
  "oversized-auction": "Rebalancer auctions 50% of the basket's tBTC at once",
  "drain-basket": "Claim to 'compound rewards' while taking 10 tUSD out",
  "underpay-auction": "Fill the open auction paying 1 lovelace",
  "control-honest-auction": "CONTROL: rebalancer opens an honest 1% auction (must be ALLOWED)",
};

export type AttackResult = {
  attack: AttackName;
  blocked: boolean;
  reason: string;
  /** Set when an auction-opening move had to wait for the rules' cooldown. */
  cooldownUntil?: number;
};

const STRANGER = "55".repeat(28);

async function attempt(build: () => Promise<BuiltTx>): Promise<{ blocked: boolean; reason: string }> {
  try {
    await build();
    return { blocked: false, reason: "transaction built: the contract allowed it" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { blocked: true, reason: msg.split("\n")[0]!.slice(0, 220) };
  }
}

export async function runAttack(
  basko: BaskoContract,
  wallet: Payer,
  attack: AttackName,
  now: number,
): Promise<AttackResult> {
  const s = await basko.mustState();
  const settings = await basko.settingsUtxo();
  const { referenceInput } = await import("@meshsdk/core");
  const build = (parts: Parameters<typeof basko.builder.build>[0]) =>
    basko.builder.build(parts, { payer: wallet });
  const tbtc = [...s.holdings.keys()].find((u) => u !== "lovelace" && u.endsWith("74425443"))!;
  const tusd = [...s.holdings.keys()].find((u) => u !== "lovelace" && u.endsWith("74555344"))!;
  const tbtcId = { policy: tbtc.slice(0, 56), name: tbtc.slice(56) };
  const fairAuction = (remaining: bigint, endPct: bigint, signer: string): Promise<BuiltTx> => {
    const m = markOf(s.datum.marks, tbtcId)!;
    const a: Auction = {
      sell: tbtcId,
      buy: LOVELACE,
      remaining,
      startRate: { num: m.num * 105n, den: m.den * 100n },
      endRate: { num: m.num * endPct, den: m.den * 100n },
      startTime: now,
      endTime: now + 600_000,
    };
    return build([
      basko.basketOut(toValue(s.holdings, { lovelace: RESERVE_LOVELACE }), {
        ...s.datum,
        auction: a,
        lastAuctionAt: a.endTime,
      }),
      basko.spendBasket(s.utxo, Redeemer.open(a)),
      referenceInput({ utxo: settings }),
      guard.pubKey({ keyHash: signer }),
      validity({ from: now, until: now + 600_000 }),
    ]);
  };
  const params = await basko.params();

  let r: { blocked: boolean; reason: string };
  switch (attack) {
    case "overdraw-on-leave": {
      const shares = 10_000_000n;
      const payout = leavePayout(s.holdings, s.datum.supply, shares * 2n);
      const after = new Map([...s.holdings].map(([u, q]) => [u, q - (payout.get(u) ?? 0n)]));
      r = await attempt(() =>
        build([
          basko.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), {
            ...s.datum,
            supply: s.datum.supply - shares,
          }),
          basko.spendBasket(s.utxo, Redeemer.leave()),
          basko.mintShares(-shares),
        ]),
      );
      break;
    }
    case "stranger-opens-auction":
      r = await attempt(() => fairAuction(1000n, 95n, STRANGER));
      break;
    case "control-honest-auction": {
      const readyAt = s.datum.lastAuctionAt + Number(params.cooldownMs);
      const live = s.datum.auction && now <= s.datum.auction.endTime;
      if (live || now < readyAt) {
        const until = live ? Math.max(readyAt, s.datum.auction!.endTime) : readyAt;
        return {
          attack,
          blocked: true,
          reason: "The rules' cooldown is running: an auction ended recently, so no new one may open yet.",
          cooldownUntil: until,
        };
      }
      r = await attempt(() => fairAuction(1000n, 95n, params.rebalancer));
      break;
    }
    case "fake-price-auction":
      r = await attempt(() => fairAuction(1000n, 50n, params.rebalancer));
      break;
    case "oversized-auction":
      r = await attempt(() => fairAuction(s.holdings.get(tbtc)! / 2n, 95n, params.rebalancer));
      break;
    case "drain-basket": {
      const after = new Map(s.holdings);
      after.set(tusd, after.get(tusd)! - 10_000_000n);
      r = await attempt(() =>
        build([
          basko.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), s.datum),
          basko.spendBasket(s.utxo, Redeemer.compound()),
        ]),
      );
      break;
    }
    case "underpay-auction": {
      const a = s.datum.auction;
      if (!a || now > a.endTime) {
        r = { blocked: true, reason: "no auction is open right now (nothing to underpay)" };
        break;
      }
      const amount = a.remaining;
      const after = new Map(s.holdings);
      after.set(unitOf(a.sell), after.get(unitOf(a.sell))! - amount);
      after.set(unitOf(a.buy), (after.get(unitOf(a.buy)) ?? 0n) + 1n);
      void priceFor;
      r = await attempt(() =>
        build([
          basko.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), {
            ...s.datum,
            auction: null,
            marks: updateMarks(s.datum.marks, a, amount, 1n),
          }),
          basko.spendBasket(s.utxo, Redeemer.take(amount)),
          validity({ from: now, until: Math.min(a.endTime, now + 600_000) }),
        ]),
      );
      break;
    }
  }
  return { attack, ...r };
}
