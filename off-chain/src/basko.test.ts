import { deserializeDatum, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type Auction,
  BaskoContract,
  datumData,
  decodeBasketDatum,
  decodeParams,
  defaultBasketParams,
  joinCost,
  leavePayout,
  LOVELACE,
  markOf,
  navLovelace,
  paramsData,
  priceFor,
  rateAt,
  starterMarks,
  TBTC,
  TEST_COIN_POLICY,
  TUSD,
  updateMarks,
} from "./basko.js";
import { hasBundledBlueprint } from "./contract.js";
import { settingsRefFor } from "./settings.js";

// Pure off-chain mirrors of the validator's arithmetic (../on-chain/lib/basko/rules.ak).
// If these drift from the contract, the CLI and the web app build transactions
// the chain rejects, so they are pinned here.

const P = TEST_COIN_POLICY;
const btc = { policy: P, name: TBTC };
const holdings = new Map<string, bigint>([
  ["lovelace", 1000n],
  [P + TBTC, 500n],
  [P + TUSD, 300n],
]);

describe("join and leave are proportional, rounded in the basket's favour", () => {
  it("joining charges at least a fair slice of every coin (rounded up)", () => {
    const cost = joinCost(holdings, 100n, 10n);
    expect(cost.get("lovelace")).toBe(100n);
    expect(cost.get(P + TBTC)).toBe(50n);
    expect(cost.get(P + TUSD)).toBe(30n);
    // 1 share of 3: 1000/3 = 333.33 → 334
    expect(joinCost(holdings, 3n, 1n).get("lovelace")).toBe(334n);
  });

  it("leaving pays at most a fair slice of every coin (rounded down)", () => {
    expect(leavePayout(holdings, 3n, 1n).get("lovelace")).toBe(333n);
    const all = leavePayout(holdings, 100n, 100n);
    expect([...all.values()]).toEqual([1000n, 500n, 300n]);
  });

  it("a join followed by a leave of the same shares never profits", () => {
    for (const supply of [7n, 100n, 999n]) {
      for (const s of [1n, 3n, 50n]) {
        const c = joinCost(holdings, supply, s);
        const after = new Map([...holdings].map(([u, q]) => [u, q + c.get(u)!]));
        const back = leavePayout(after, supply + s, s);
        for (const [u, q] of back) expect(q).toBeLessThanOrEqual(c.get(u)!);
      }
    }
  });
});

describe("Dutch auction price", () => {
  const a: Auction = {
    sell: btc,
    buy: LOVELACE,
    remaining: 100n,
    startRate: { num: 21n, den: 10n },
    endRate: { num: 18n, den: 10n },
    startTime: 0,
    endTime: 1000,
  };

  it("falls linearly from the start rate to the end rate", () => {
    const r0 = rateAt(a, 0);
    const r1 = rateAt(a, 1000);
    const mid = rateAt(a, 500);
    expect(Number(r0.num) / Number(r0.den)).toBeCloseTo(2.1);
    expect(Number(r1.num) / Number(r1.den)).toBeCloseTo(1.8);
    expect(Number(mid.num) / Number(mid.den)).toBeCloseTo(1.95);
    // clamped outside the window
    expect(Number(rateAt(a, 5000).num) / Number(rateAt(a, 5000).den)).toBeCloseTo(1.8);
  });

  it("charges the rounded-up price for an amount", () => {
    expect(priceFor(a, 0, 10n)).toBe(21n);
    expect(priceFor(a, 1000, 10n)).toBe(18n);
    expect(priceFor(a, 1000, 1n)).toBe(2n); // 1.8 → 2
  });

  it("a fill moves the non-ADA mark to the price just paid", () => {
    const marks = updateMarks(starterMarks(P), a, 10n, 19n);
    expect(markOf(marks, btc)).toEqual({ num: 19n, den: 10n });
    expect(markOf(marks, LOVELACE)).toEqual({ num: 1n, den: 1n });
  });
});

describe("value at last market prices", () => {
  it("adds ADA plus each coin times its mark", () => {
    // 1000 + 500*2250 + 300*5/2
    expect(navLovelace(holdings, starterMarks(P))).toBe(1000n + 1_125_000n + 750n);
  });
});

describe("on-chain data encodings round-trip", () => {
  it("basket datum", () => {
    const d = {
      supply: 1_000_000_000n,
      marks: starterMarks(P),
      auction: {
        sell: btc,
        buy: LOVELACE,
        remaining: 13_000n,
        startRate: { num: 2362n, den: 1n },
        endRate: { num: 2137n, den: 1n },
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_240_000,
      },
      lastAuctionAt: 1_700_000_240_000,
    };
    const cbor = serializeData(datumData(d));
    expect(decodeBasketDatum(cbor)).toEqual(d);
    const none = { ...d, auction: null };
    expect(decodeBasketDatum(serializeData(datumData(none)))).toEqual(none);
  });

  it("basket rules (Settings value)", () => {
    const p = defaultBasketParams("44".repeat(28), P);
    const json = deserializeDatum(serializeData(paramsData(p)));
    expect(decodeParams(json as never)).toEqual(p);
  });
});

describe("test coins", () => {
  it("use one fixed, open policy so any visitor can mint them", () => {
    expect(TEST_COIN_POLICY).toMatch(/^[0-9a-f]{56}$/);
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("the Basko script", () => {
  it("is parameterised by its seed: different baskets get different policies and addresses", () => {
    const settings = settingsRefFor(
      { seedUtxo: { txHash: "aa".repeat(32), outputIndex: 0 }, authKeyHash: "bb".repeat(28), applyDelay: 0 },
      0,
    );
    const mk = (i: number) =>
      new BaskoContract({
        provider: {} as never,
        network: "preprod",
        wallet: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        settings,
        seed: { txHash: "cc".repeat(32), outputIndex: i },
      });
    const a = mk(0);
    const b = mk(1);
    expect(a.policyId).not.toBe(b.policyId);
    // payment AND stake credential are the script itself, so the ADA earns rewards
    expect(a.address.startsWith("addr_test1x")).toBe(true);
    expect(a.rewardAddress.startsWith("stake_test1")).toBe(true);
  });
});
