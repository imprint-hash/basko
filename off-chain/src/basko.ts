import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  mConStr,
  certificate,
  ForgeScript,
  guard,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  referenceInput,
  resolveScriptHash,
  serializePlutusScript,
  serializeRewardAddress,
  spend,
  stringToHex,
  TxBuilder,
  type Payer,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";

import {
  type ChainIO,
  findSettingsUtxo,
  findValidator,
  getBundledBlueprint,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Off-chain bindings for the Basko basket validator (../on-chain/validators/basko.ak).
// Framework-agnostic: no Node-only imports, so a browser frontend can use it.
//
// One script plays every role: it mints the state NFT and BASKO shares, locks
// the basket UTxO, owns the basket's stake credential, and certifies stake
// delegation. The basket address uses the script for payment AND stake, so the
// ADA inside earns staking rewards.

/** Lovelace that always stays in the basket (mirrors `reserve_lovelace`). */
export const RESERVE_LOVELACE = 2_000_000n;
export const STATE_TOKEN = stringToHex("state");
export const SHARE_TOKEN = stringToHex("BASKO");

/** A Cardano asset; lovelace is `{ policy: "", name: "" }`. Name in hex. */
export type AssetId = { policy: string; name: string };
export const LOVELACE: AssetId = { policy: "", name: "" };

/** `num / den`. */
export type Rate = { num: bigint; den: bigint };

/** Last price the market paid: `lovelace / units`. */
export type Mark = { asset: AssetId; lovelace: bigint; units: bigint };

export type Auction = {
  sell: AssetId;
  buy: AssetId;
  remaining: bigint;
  startRate: Rate;
  endRate: Rate;
  startTime: number;
  endTime: number;
};

export type BasketDatum = {
  supply: bigint;
  marks: Mark[];
  auction: Auction | null;
  lastAuctionAt: number;
};

/** The basket's rules, stored in the contracts-library Settings UTxO. */
export type BasketParams = {
  joinPaused: boolean;
  rebalancer: string;
  maxTrancheBps: bigint;
  maxStepBps: bigint;
  cooldownMs: bigint;
  minDurationMs: bigint;
  target: { asset: AssetId; bps: bigint }[];
};

export type SeedRef = { txHash: string; outputIndex: number };

export const unitOf = (a: AssetId): string =>
  a.policy === "" ? "lovelace" : a.policy + a.name;

export function assetOfUnit(unit: string): AssetId {
  return unit === "lovelace"
    ? LOVELACE
    : { policy: unit.slice(0, 56), name: unit.slice(56) };
}

// ---------------------------------------------------------------------------
// Plutus data encoding (must match ../on-chain/lib/basko/types.ak)
// ---------------------------------------------------------------------------

const bool = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));
const opt = (x: Data | null): Data => (x === null ? mConStr1([]) : mConStr0([x]));
const assetData = (a: AssetId): Data => mConStr0([a.policy, a.name]);
const rateData = (r: Rate): Data => mConStr0([r.num, r.den]);
const markData = (m: Mark): Data => mConStr0([assetData(m.asset), m.lovelace, m.units]);

export const auctionData = (a: Auction): Data =>
  mConStr0([
    assetData(a.sell),
    assetData(a.buy),
    a.remaining,
    rateData(a.startRate),
    rateData(a.endRate),
    a.startTime,
    a.endTime,
  ]);

export const datumData = (d: BasketDatum): Data =>
  mConStr0([
    d.supply,
    d.marks.map(markData),
    opt(d.auction ? auctionData(d.auction) : null),
    d.lastAuctionAt,
  ]);

export const paramsData = (p: BasketParams): Data =>
  mConStr0([
    mConStr0([
      bool(p.joinPaused),
      p.rebalancer,
      p.maxTrancheBps,
      p.maxStepBps,
      p.cooldownMs,
      p.minDurationMs,
      new Map<Data, Data>(p.target.map((t) => [assetData(t.asset), t.bps])),
    ]),
  ]);

export const Redeemer = {
  join: () => mConStr0([0]),
  leave: () => mConStr1([0]),
  open: (a: Auction) => mConStr2([0, auctionData(a)]),
  take: (amount: bigint) => mConStr3([0, amount]),
  compound: () => mConStr(4, [0]),
  create: () => mConStr0([0]),
  shares: () => mConStr1([]),
};

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

type J = {
  constructor?: number | bigint;
  fields?: J[];
  int?: number | bigint;
  bytes?: string;
  list?: J[];
  map?: { k: J; v: J }[];
};

const int = (j: J | undefined): bigint => BigInt(j?.int ?? 0);
const bytes = (j: J | undefined): string => j?.bytes ?? "";
const ctor = (j: J | undefined): number => Number(j?.constructor ?? -1);
const asset = (j: J | undefined): AssetId => ({
  policy: bytes(j?.fields?.[0]),
  name: bytes(j?.fields?.[1]),
});
const rate = (j: J | undefined): Rate => ({
  num: int(j?.fields?.[0]),
  den: int(j?.fields?.[1]),
});

function decodeAuction(j: J): Auction {
  const f = j.fields ?? [];
  return {
    sell: asset(f[0]),
    buy: asset(f[1]),
    remaining: int(f[2]),
    startRate: rate(f[3]),
    endRate: rate(f[4]),
    startTime: Number(int(f[5])),
    endTime: Number(int(f[6])),
  };
}

export function decodeBasketDatum(cbor: string): BasketDatum {
  const j = deserializeDatum<J>(cbor);
  const f = j.fields ?? [];
  const auction = ctor(f[2]) === 0 ? decodeAuction(f[2]!.fields![0]!) : null;
  return {
    supply: int(f[0]),
    marks: (f[1]?.list ?? []).map((m) => ({
      asset: asset(m.fields?.[0]),
      lovelace: int(m.fields?.[1]),
      units: int(m.fields?.[2]),
    })),
    auction,
    lastAuctionAt: Number(int(f[3])),
  };
}

/** Decode `ProtocolSettings { params }` (the Settings `current` value). */
export function decodeParams(j: J): BasketParams {
  const f = j.fields?.[0]?.fields ?? [];
  return {
    joinPaused: ctor(f[0]) === 1,
    rebalancer: bytes(f[1]),
    maxTrancheBps: int(f[2]),
    maxStepBps: int(f[3]),
    cooldownMs: int(f[4]),
    minDurationMs: int(f[5]),
    target: (f[6]?.map ?? []).map(({ k, v }) => ({ asset: asset(k), bps: int(v) })),
  };
}

// ---------------------------------------------------------------------------
// Pure rules (mirror ../on-chain/lib/basko/rules.ak)
// ---------------------------------------------------------------------------

export type Holdings = Map<string, bigint>;

/** Shareholders' holdings by unit: the basket value minus the state NFT and reserve. */
export function holdingsOf(utxo: UTxO, policyId: string): Holdings {
  const h: Holdings = new Map([["lovelace", 0n]]);
  for (const { unit, quantity } of utxo.output.amount) {
    if (unit.startsWith(policyId)) continue;
    h.set(unit, (h.get(unit) ?? 0n) + BigInt(quantity));
  }
  h.set("lovelace", h.get("lovelace")! - RESERVE_LOVELACE);
  return h;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** What joining with `shares` new shares costs, per unit (rounded up). */
export function joinCost(h: Holdings, supply: bigint, shares: bigint): Holdings {
  return new Map([...h].map(([u, q]) => [u, ceilDiv(q * shares, supply)]));
}

/** What leaving with `shares` returns, per unit (rounded down). */
export function leavePayout(h: Holdings, supply: bigint, shares: bigint): Holdings {
  return new Map([...h].map(([u, q]) => [u, (q * shares) / supply]));
}

export function rateAt(a: Auction, now: number): Rate {
  const dur = BigInt(a.endTime - a.startTime);
  const el = BigInt(Math.min(Math.max(now - a.startTime, 0), a.endTime - a.startTime));
  const { startRate: s, endRate: e } = a;
  return {
    num: s.num * e.den * (dur - el) + e.num * s.den * el,
    den: s.den * e.den * dur,
  };
}

export function priceFor(a: Auction, now: number, amount: bigint): bigint {
  const r = rateAt(a, now);
  return ceilDiv(amount * r.num, r.den);
}

export function updateMarks(marks: Mark[], a: Auction, amount: bigint, paid: bigint): Mark[] {
  const [assetId, lovelace, units] =
    a.buy.policy === "" ? [a.sell, paid, amount] : [a.buy, amount, paid];
  return [
    { asset: assetId, lovelace, units },
    ...marks.filter((m) => unitOf(m.asset) !== unitOf(assetId)),
  ];
}

/** Last market price of an asset in lovelace per unit. */
export function markOf(marks: Mark[], a: AssetId): Rate | null {
  if (a.policy === "") return { num: 1n, den: 1n };
  const m = marks.find((x) => unitOf(x.asset) === unitOf(a));
  return m ? { num: m.lovelace, den: m.units } : null;
}

/** Value of the shareholders' holdings in lovelace at the last market prices. */
export function navLovelace(h: Holdings, marks: Mark[]): bigint {
  let total = 0n;
  for (const [unit, q] of h) {
    const m = markOf(marks, assetOfUnit(unit));
    if (m) total += (q * m.num) / m.den;
  }
  return total;
}

export function toValue(h: Holdings, extra: Record<string, bigint> = {}): Record<string, bigint> {
  const v: Record<string, bigint> = { ...extra };
  for (const [u, q] of h) if (q > 0n) v[u] = (v[u] ?? 0n) + q;
  return v;
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

export type BasketState = {
  utxo: UTxO;
  datum: BasketDatum;
  holdings: Holdings;
};

export type BaskoInput = {
  provider: ChainIO;
  network: NetworkInput;
  /** Who pays and signs: a wallet, or a bare address for read-only builds (e.g. the attack lab). */
  wallet: TxWallet | Payer;
  settings: SettingsRef;
  /** The one-shot seed UTxO that identifies this basket. */
  seed: SeedRef;
};

export class BaskoContract {
  readonly policyId: string;
  readonly address: string;
  readonly rewardAddress: string;
  readonly script: { code: string; version: typeof LANGUAGE_VERSION };
  readonly builder: TxBuilder;

  constructor(private readonly input: BaskoInput) {
    const code = BaskoContract.scriptFor(input.seed, input.settings);
    this.script = { code, version: LANGUAGE_VERSION };
    this.policyId = resolveScriptHash(code, LANGUAGE_VERSION);
    const networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.address = serializePlutusScript(this.script, this.policyId, networkId, true).address;
    this.rewardAddress = serializeRewardAddress(this.policyId, true, networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The basket script parameterised by its seed and Settings instance. */
  static scriptFor(seed: SeedRef, settings: SettingsRef): string {
    const compiled = findValidator(getBundledBlueprint(), "basko.spend");
    return applyParamsToScript(compiled, [
      mConStr0([seed.txHash, seed.outputIndex]),
      settings.policyId,
      settings.tokenName,
    ]);
  }

  get shareUnit(): string {
    return this.policyId + SHARE_TOKEN;
  }

  get stateUnit(): string {
    return this.policyId + STATE_TOKEN;
  }

  /** The basket UTxO, its datum and holdings, or null before creation. */
  async state(): Promise<BasketState | null> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.address, this.stateUnit);
    const utxo = utxos.find((u) => u.output.plutusData);
    if (!utxo) return null;
    return {
      utxo,
      datum: decodeBasketDatum(utxo.output.plutusData!),
      holdings: holdingsOf(utxo, this.policyId),
    };
  }

  async mustState(): Promise<BasketState> {
    const s = await this.state();
    if (!s) throw new Error(`No basket found at ${this.address}`);
    return s;
  }

  async settingsUtxo(): Promise<UTxO> {
    const u = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (!u) throw new Error(`Settings UTxO not found at ${this.input.settings.address}`);
    return u;
  }

  /** Read the basket's rules from Settings. */
  async params(): Promise<BasketParams> {
    const u = await this.settingsUtxo();
    const j = deserializeDatum<J>(u.output.plutusData!);
    return decodeParams(j.fields![0]!);
  }

  basketOut(value: Record<string, bigint>, datum: BasketDatum) {
    return output({
      address: this.address,
      value: { ...value, [this.stateUnit]: 1n },
      datum: { type: "inline", data: datumData(datum) },
      label: "basket",
    });
  }

  spendBasket(utxo: UTxO, redeemer: Data) {
    return spend.plutus({ utxo, script: this.script, redeemer: { data: redeemer }, label: "basket" });
  }

  mintShares(qty: bigint) {
    return mint.plutus({
      script: this.script,
      redeemer: { data: Redeemer.shares() },
      assets: { [SHARE_TOKEN]: qty },
    });
  }

  /**
   * Create the basket: spend the seed, mint the state NFT and `shares` BASKO,
   * and lock `deposit` (by unit) with the given starting marks.
   */
  async create(deposit: Record<string, bigint>, shares: bigint, marks: Mark[]): Promise<BuiltTx> {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos.find(
      (u) => u.txHash === this.input.seed.txHash && u.outputIndex === this.input.seed.outputIndex,
    );
    if (!seed) throw new Error("The seed UTxO is not in the wallet");
    const lovelace = (deposit.lovelace ?? 0n) + RESERVE_LOVELACE;
    return this.builder.build(
      [
        this.basketOut(
          { ...deposit, lovelace },
          { supply: shares, marks, auction: null, lastAuctionAt: 0 },
        ),
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.script,
          redeemer: { data: Redeemer.create() },
          assets: { [STATE_TOKEN]: 1n, [SHARE_TOKEN]: shares },
        }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Deposit every asset in proportion and receive `shares` BASKO. */
  async join(shares: bigint): Promise<BuiltTx> {
    const s = await this.mustState();
    const cost = joinCost(s.holdings, s.datum.supply, shares);
    const after = new Map([...s.holdings].map(([u, q]) => [u, q + (cost.get(u) ?? 0n)]));
    return this.builder.build(
      [
        this.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), {
          ...s.datum,
          supply: s.datum.supply + shares,
        }),
        this.spendBasket(s.utxo, Redeemer.join()),
        this.mintShares(shares),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Burn `shares` BASKO and take out the same fraction of every asset. */
  async leave(shares: bigint): Promise<BuiltTx> {
    const s = await this.mustState();
    const payout = leavePayout(s.holdings, s.datum.supply, shares);
    const after = new Map([...s.holdings].map(([u, q]) => [u, q - (payout.get(u) ?? 0n)]));
    return this.builder.build(
      [
        this.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), {
          ...s.datum,
          supply: s.datum.supply - shares,
        }),
        this.spendBasket(s.utxo, Redeemer.leave()),
        this.mintShares(-shares),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Rebalancer: open a capped falling-price auction starting at `now`. */
  /** `ttlMs`: how long the transaction stays valid (a short devnet has a near time horizon). */
  async openAuction(auction: Auction, now: number, ttlMs = 600_000): Promise<BuiltTx> {
    const s = await this.mustState();
    const params = await this.params();
    return this.builder.build(
      [
        this.basketOut(toValue(s.holdings, { lovelace: RESERVE_LOVELACE }), {
          ...s.datum,
          auction,
          lastAuctionAt: auction.endTime,
        }),
        this.spendBasket(s.utxo, Redeemer.open(auction)),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: params.rebalancer }),
        validity({ from: now, until: now + ttlMs }),
      ],
      { payer: this.input.wallet },
    );
  }

  /**
   * Fill `amount` units of the open auction at the rate for `now` (a slot
   * boundary, e.g. the latest block time): pay the buy asset, get the sell asset.
   */
  async take(amount: bigint, now: number, ttlMs = 600_000): Promise<{ built: BuiltTx; paid: bigint }> {
    const s = await this.mustState();
    const a = s.datum.auction;
    if (!a) throw new Error("No auction is open");
    const paid = priceFor(a, now, amount);
    const sellU = unitOf(a.sell);
    const buyU = unitOf(a.buy);
    const after = new Map(s.holdings);
    after.set(sellU, (after.get(sellU) ?? 0n) - amount);
    after.set(buyU, (after.get(buyU) ?? 0n) + paid);
    const remaining = a.remaining - amount;
    const built = await this.builder.build(
      [
        this.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), {
          ...s.datum,
          auction: remaining === 0n ? null : { ...a, remaining },
          marks: updateMarks(s.datum.marks, a, amount, paid),
        }),
        this.spendBasket(s.utxo, Redeemer.take(amount)),
        validity({ from: now, until: Math.min(a.endTime, now + ttlMs) }),
      ],
      { payer: this.input.wallet },
    );
    return { built, paid };
  }

  /** The basket's staking rewards not yet withdrawn, in lovelace. */
  async pendingRewards(): Promise<bigint> {
    try {
      const info = await this.input.provider.fetchAccountInfo(this.rewardAddress);
      return BigInt(info?.rewards ?? 0);
    } catch {
      return 0n;
    }
  }

  /** Withdraw the basket's staking rewards and fold them back into the basket. */
  async compound(): Promise<BuiltTx> {
    const s = await this.mustState();
    const reward = await this.pendingRewards();
    if (reward === 0n) throw new Error("No staking rewards to compound yet");
    const after = new Map(s.holdings);
    after.set("lovelace", after.get("lovelace")! + reward);
    return this.builder.build(
      [
        this.basketOut(toValue(after, { lovelace: RESERVE_LOVELACE }), s.datum),
        this.spendBasket(s.utxo, Redeemer.compound()),
        withdrawal.plutus({
          script: this.script,
          redeemer: { data: mConStr0([]) },
          amount: reward,
        }),
      ],
      { payer: this.input.wallet },
    );
  }

  /** Rebalancer: register the basket's stake and delegate it to `pool`. */
  async delegate(pool: string): Promise<BuiltTx> {
    const params = await this.params();
    return this.builder.build(
      [
        certificate.stakeRegistrationAndDelegation({
          stake: this.rewardAddress,
          pool,
          witness: { plutus: this.script, redeemer: { data: mConStr0([]) } } as never,
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: params.rebalancer }),
      ],
      { payer: this.input.wallet },
    );
  }
}

// ---------------------------------------------------------------------------
// Test coins (preprod/devnet only)
// ---------------------------------------------------------------------------

/** Test stand-ins for Bitcoin and a dollar. 1 tBTC = 1e8 units, 1 tUSD = 1e6. */
export const TBTC = stringToHex("tBTC");
export const TUSD = stringToHex("tUSD");

/**
 * An open native policy (`all []`, always satisfied): a public faucet so any
 * visitor can mint test coins and join a basket in kind. Never use on mainnet.
 */
export const TEST_COIN_SCRIPT = ForgeScript.fromNativeScript({ type: "all", scripts: [] });
export const TEST_COIN_POLICY = resolveScriptHash(TEST_COIN_SCRIPT);

export function mintTestCoinsParts(tbtcUnits: bigint, tusdUnits: bigint) {
  return [mint.native({ script: TEST_COIN_SCRIPT, assets: { [TBTC]: tbtcUnits, [TUSD]: tusdUnits } })];
}

/** Starting marks: ADA $0.40, BTC $90,000, USD $1 (lovelace per unit). */
export const starterMarks = (testPolicy: string): Mark[] => [
  { asset: { policy: testPolicy, name: TBTC }, lovelace: 2250n, units: 1n },
  { asset: { policy: testPolicy, name: TUSD }, lovelace: 5n, units: 2n },
];

/** "Basko Starter" rules: 40/30/30, auctions of at most 10% at most 10% under the last price. */
export const defaultBasketParams = (rebalancer: string, testPolicy: string): BasketParams => ({
  joinPaused: false,
  rebalancer,
  maxTrancheBps: 1000n,
  maxStepBps: 1000n,
  cooldownMs: 60_000n,
  minDurationMs: 120_000n,
  target: [
    { asset: LOVELACE, bps: 4000n },
    { asset: { policy: testPolicy, name: TBTC }, bps: 3000n },
    { asset: { policy: testPolicy, name: TUSD }, bps: 3000n },
  ],
});
