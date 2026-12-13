import {
  applyParamsToScript,
  type BuiltTx,
  certificate,
  type Data,
  deserializeAddress,
  ForgeScript,
  mConStr0,
  mConStr1,
  type NetworkInput,
  networkConfig,
  resolveScriptHash,
  serializeRewardAddress,
  type PartEntry,
  type PlutusScript,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  acceptDraftParts,
  createProposalParts,
  createStakePositionParts,
  type DaoSettings,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  type ProposalDatum,
  proposalScript,
  proposalScriptAddress,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  type StakePositionDatum,
  stakeScript,
  stakeScriptAddress,
  tallyParts,
  voteParts,
  voteScript,
  voteScriptAddress,
} from "@contracts-library/meshjs";

import { type BaskoContract, type BasketParams, paramsData, SHARE_TOKEN } from "./basko.js";
import { type ChainIO, findValidator, getBundledBlueprint } from "./contract.js";
import { decodeSettings, PROPOSE_TTL_MS, type SettingsDeployment, settingsScriptFor } from "./settings.js";

// BASKO holders vote on rule changes, with the contracts-library DAO.
//
// Basko's Settings names the `basko_governor` script (../on-chain/validators/
// governance.ak) as the only party that may propose a change. The governor
// agrees only inside the transaction that closes a DAO poll with a winner,
// and only if that winner's script runs too. Each poll has two options:
//
//   yes: `basko_vote_option(Some(new rules))`, runs only if it won and Settings
//        receives exactly those rules as pending;
//   no:  `basko_vote_option(None)`, runs only if it won and Settings is left
//        untouched.
//
// The DAO's own Settings (thresholds, timings, the three DAO validator hashes)
// is frozen: its propose rule is a native script nobody can satisfy, so nobody
// can swap in a fake proposal validator.
//
// Lifecycle (contracts-library DAO): open a stake position (lock BASKO) →
// create a proposal → accept the draft → vote → end voting → tally → end the
// proposal, which in the same transaction proposes the new rules to Settings →
// wait the Settings apply delay (holders can still leave) → apply.
//
// Framework-agnostic: no Node-only imports.

/** A script nobody can run (`any []`): the DAO's frozen propose rule. */
export const NOBODY = ForgeScript.fromNativeScript({ type: "any", scripts: [] });
export const NOBODY_HASH = resolveScriptHash(NOBODY);

/** Everything needed to re-derive the DAO. Bigints as decimal strings (JSON). */
export type DaoDeployment = {
  /** The DAO Settings seed (a wallet UTxO kept unspent until `launch`). */
  seedUtxo: { txHash: string; outputIndex: number };
  /** Key that may apply (never propose) DAO Settings changes; none can be proposed. */
  applyKeyHash: string;
  thresholds: { create: string; cosign: string; accept: string; vote: string; execute: string };
  /** Phase lengths, POSIX ms. */
  timings: { draftLength: number; votingLength: number; tallyLength: number };
};

const big = (t: DaoDeployment["thresholds"]) => ({
  create: BigInt(t.create),
  cosign: BigInt(t.cosign),
  accept: BigInt(t.accept),
  vote: BigInt(t.vote),
  execute: BigInt(t.execute),
});

/** The DAO's own Settings script (untyped: its value is `DaoSettings`). */
export function daoSettingsScript(dao: DaoDeployment): PlutusScript {
  return settingsScript({
    seedUtxo: dao.seedUtxo,
    proposeAuth: { kind: "script", hash: NOBODY_HASH },
    applyAuth: { kind: "key", hash: dao.applyKeyHash },
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
}

const hashOf = (s: PlutusScript) => resolveScriptHash(s.code, s.version);

export function daoSettingsPolicy(dao: DaoDeployment): string {
  return hashOf(daoSettingsScript(dao));
}

/** `basko_governor`, bound to the DAO's Settings. Basko Settings' proposer. */
export function governorScript(daoPolicy: string): PlutusScript {
  const code = applyParamsToScript(
    findValidator(getBundledBlueprint(), "basko_governor.withdraw"),
    [daoPolicy, SETTINGS_TOKEN_NAME],
  );
  return { code, version: "V3" };
}

/** One ballot option: `rules` for "yes", null for "no". */
export function voteOptionScript(
  proposalPolicy: string,
  baskoSettingsPolicy: string,
  rules: BasketParams | null,
): PlutusScript {
  const code = applyParamsToScript(
    findValidator(getBundledBlueprint(), "basko_vote_option.withdraw"),
    [
      proposalPolicy,
      baskoSettingsPolicy,
      SETTINGS_TOKEN_NAME,
      rules ? mConStr0([paramsData(rules)]) : mConStr1([]),
    ],
  );
  return { code, version: "V3" };
}

const UNIT: Data = mConStr0([]);

export type DaoInput = {
  provider: ChainIO;
  network: NetworkInput;
  wallet: TxWallet;
  dao: DaoDeployment;
  basko: BaskoContract;
  /** Basko's Settings (its `proposeScript` must be this DAO's governor). */
  baskoSettings: SettingsDeployment;
};

/** A stake position on chain with its datum (kept by the caller between steps). */
export type Position = { utxo: UTxO; datum: StakePositionDatum };

/** A proposal on chain with its datum and its two ballot options. */
export type Poll = {
  utxo: UTxO;
  datum: ProposalDatum;
  id: string;
  rules: BasketParams;
  yes: PlutusScript;
  no: PlutusScript;
};

export class BaskoDao {
  readonly settings: PlutusScript;
  readonly policy: string;
  readonly governor: PlutusScript;
  readonly stake: PlutusScript;
  readonly proposal: PlutusScript;
  readonly vote: PlutusScript;
  readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;

  constructor(private readonly input: DaoInput) {
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.settings = daoSettingsScript(input.dao);
    this.policy = hashOf(this.settings);
    this.governor = governorScript(this.policy);
    const params = {
      stakeTokenPolicy: input.basko.policyId,
      stakeTokenName: SHARE_TOKEN,
      settingsPolicy: this.policy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    this.stake = stakeScript(params);
    this.proposal = proposalScript(params);
    this.vote = voteScript(params);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  get governorHash() {
    return hashOf(this.governor);
  }
  get settingsAddress() {
    return settingsScriptAddress(this.settings, this.networkId);
  }
  get stakeAddress() {
    return stakeScriptAddress(this.stake, this.networkId);
  }
  get proposalAddress() {
    return proposalScriptAddress(this.proposal, this.networkId);
  }
  get voteAddress() {
    return voteScriptAddress(this.vote, this.networkId);
  }

  daoSettings(): DaoSettings {
    return {
      thresholds: big(this.input.dao.thresholds),
      timings: this.input.dao.timings,
      stakeValidator: hashOf(this.stake),
      proposalValidator: hashOf(this.proposal),
      voteValidator: hashOf(this.vote),
    };
  }

  private async payer() {
    return this.builder.readPayer(this.input.wallet);
  }

  private async ownerKey(): Promise<string> {
    const { changeAddress } = await this.payer();
    const { pubKeyHash } = deserializeAddress(changeAddress);
    return pubKeyHash;
  }

  private async build(parts: PartEntry[]): Promise<BuiltTx> {
    return this.builder.build(parts, { payer: this.input.wallet });
  }

  async daoSettingsUtxo(): Promise<UTxO> {
    const unit = this.policy + SETTINGS_TOKEN_NAME;
    const u = (await this.input.provider.fetchAddressUTxOs(this.settingsAddress, unit))[0];
    if (!u) throw new Error(`DAO Settings not found at ${this.settingsAddress}`);
    return u;
  }

  async baskoSettingsUtxo(): Promise<UTxO> {
    return this.input.basko.settingsUtxo();
  }

  /** Launch the DAO's frozen Settings, spending its reserved seed. */
  async launch(): Promise<BuiltTx> {
    const { utxos } = await this.payer();
    const s = this.input.dao.seedUtxo;
    const seed = utxos.find((u) => u.txHash === s.txHash && u.outputIndex === s.outputIndex);
    if (!seed) throw new Error("The DAO seed UTxO is not in the wallet");
    return this.build(
      launchParts({
        script: this.settings,
        seedUtxo: toMeshUtxo(seed),
        datum: { current: daoSettingsToData(this.daoSettings()), next: null, nextApply: null },
        applyAuth: { kind: "key", hash: this.input.dao.applyKeyHash },
        minUtxoLovelace: 5_000_000n,
        networkId: this.networkId,
      }),
    );
  }

  /** Register scripts' reward accounts so they can run as withdraw-0. */
  async register(scripts: PlutusScript[]): Promise<BuiltTx> {
    return this.build(
      scripts.map((script) =>
        certificate.stakeRegistration({
          stake: serializeRewardAddress(hashOf(script), true, this.networkId),
          witness: { plutus: script, redeemer: { data: UNIT } } as never,
        }),
      ),
    );
  }

  /** Lock `shares` BASKO in a new stake position owned by the wallet's key. */
  async openPosition(shares: bigint): Promise<{ built: BuiltTx; unit: string }> {
    const keyHash = await this.ownerKey();
    const { utxos } = await this.payer();
    const seed = utxos.find((u) => Object.keys(u.value).every((k) => k === "lovelace")) ?? utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const unit = hashOf(this.stake) + nftNameFromRef({ txHash: seed.txHash, outputIndex: seed.outputIndex });
    const built = await this.build(
      createStakePositionParts({
        script: this.stake,
        seedUtxo: toMeshUtxo(seed),
        owner: { keyHash },
        datum: { owner: { kind: "key", hash: keyHash }, delegatee: null, locks: [] },
        stakedTokens: [{ unit: this.input.basko.shareUnit, quantity: shares.toString() }],
        networkId: this.networkId,
      }),
    );
    return { built, unit };
  }

  /** The proposal NFT unit of a poll id. */
  pollUnit(id: string): string {
    return hashOf(this.proposal) + id;
  }

  /** The vote NFT unit minted when `position` votes. */
  voteUnit(position: UTxO): string {
    return hashOf(this.vote) + nftNameFromRef(position.input);
  }

  /** The wallet's stake positions (datums decoded by the caller's records). */
  async positionUtxos(): Promise<UTxO[]> {
    return this.input.provider.fetchAddressUTxOs(this.stakeAddress);
  }

  /** The ballot for changing the rules to `rules`. */
  options(rules: BasketParams): { yes: PlutusScript; no: PlutusScript } {
    const baskoPolicy = resolveScriptHash(
      settingsScriptFor(this.input.baskoSettings).code,
      "V3",
    );
    const proposalPolicy = hashOf(this.proposal);
    return {
      yes: voteOptionScript(proposalPolicy, baskoPolicy, rules),
      no: voteOptionScript(proposalPolicy, baskoPolicy, null),
    };
  }

  /**
   * Create a proposal to change the rules to `rules`, from `position`.
   * The proposal starts at the transaction's (slot-aligned) upper bound.
   */
  async propose(
    position: Position,
    rules: BasketParams,
    now: number,
    /** How far ahead the proposal starts (its create tx must land before). */
    startInMs = 60_000,
  ): Promise<{ built: BuiltTx; poll: Omit<Poll, "utxo">; position: StakePositionDatum }> {
    const { yes, no } = this.options(rules);
    const id = nftNameFromRef(position.utxo.input);
    const startTime = slotStart(this.builder, now + startInMs);
    const s = this.daoSettings();
    const staked = stakedOf(position.utxo, this.input.basko.shareUnit);
    const stakeDatum: StakePositionDatum = {
      ...position.datum,
      locks: [
        ...position.datum.locks.filter((l) => l.unlockTime > now),
        { proposalId: id, unlockTime: startTime + s.timings.draftLength, stake: staked },
      ],
    };
    const datum: ProposalDatum = {
      thresholds: s.thresholds,
      timingConfig: s.timings,
      startTime,
      // The creator's stake is the first backing (proposal/mint.ak).
      status: { kind: "Draft", cosigningStake: staked },
      results: [hashOf(yes), hashOf(no)],
    };
    const built = await this.build(
      createProposalParts({
        proposalScript: this.proposal,
        stakeScript: this.stake,
        stakeUtxo: position.utxo,
        stakeDatum,
        settingsUtxo: await this.daoSettingsUtxo(),
        proposalDatum: datum,
        validFrom: now,
        validUntil: startTime,
        networkId: this.networkId,
      }),
    );
    return { built, poll: { datum, id, rules, yes, no }, position: stakeDatum };
  }

  /** Advance the draft to voting (accept threshold met). */
  async accept(poll: Poll): Promise<{ built: BuiltTx; datum: ProposalDatum }> {
    const datum: ProposalDatum = { ...poll.datum, status: { kind: "Voting" } };
    const built = await this.build(
      acceptDraftParts({
        script: this.proposal,
        proposalUtxo: poll.utxo,
        datum: poll.datum,
        continuationDatum: datum,
      }),
    );
    return { built, datum };
  }

  /** Vote `yes` (option 0) or no (option 1) with all of `position`'s stake. */
  async castVote(
    poll: Poll,
    position: Position,
    yes: boolean,
    now: number,
  ): Promise<{ built: BuiltTx; position: StakePositionDatum; stake: bigint }> {
    const stake = stakedOf(position.utxo, this.input.basko.shareUnit);
    const t = poll.datum.timingConfig;
    const votingEnd = poll.datum.startTime + t.draftLength + t.votingLength;
    const stakeDatum: StakePositionDatum = {
      ...position.datum,
      locks: [
        ...position.datum.locks.filter((l) => l.unlockTime > now),
        { proposalId: poll.id, unlockTime: votingEnd, stake },
      ],
    };
    const built = await this.build(
      voteParts({
        voteScript: this.vote,
        stakeScript: this.stake,
        stakeUtxo: position.utxo,
        stakeDatum,
        proposalUtxo: poll.utxo,
        proposalDatum: poll.datum,
        settingsUtxo: await this.daoSettingsUtxo(),
        voteDatum: {
          stakeOwner: position.datum.owner,
          proposal: poll.id,
          votedOption: yes ? 0 : 1,
          stake,
        },
        validFrom: now,
        networkId: this.networkId,
      }),
    );
    return { built, position: stakeDatum, stake };
  }

  /** Close voting (after voting_end). */
  async endVoting(poll: Poll, now: number): Promise<{ built: BuiltTx; datum: ProposalDatum }> {
    const datum: ProposalDatum = {
      ...poll.datum,
      status: { kind: "Tally", votes: poll.datum.results.map(() => 0n) },
    };
    const built = await this.build(
      endVotingStageParts({
        script: this.proposal,
        proposalUtxo: poll.utxo,
        datum: poll.datum,
        continuationDatum: datum,
        validFrom: now,
      }),
    );
    return { built, datum };
  }

  /** Count the cast votes (`option` 0 = yes, 1 = no), refunding their ada. */
  async tally(
    poll: Poll,
    votes: { utxo: UTxO; option: number; stake: bigint }[],
  ): Promise<{ built: BuiltTx; datum: ProposalDatum }> {
    if (poll.datum.status.kind !== "Tally") throw new Error("End voting first");
    const totals = [...poll.datum.status.votes];
    for (const v of votes) totals[v.option] = (totals[v.option] ?? 0n) + v.stake;
    const datum: ProposalDatum = { ...poll.datum, status: { kind: "Tally", votes: totals } };
    const { changeAddress } = await this.payer();
    const built = await this.build(
      tallyParts({
        script: this.proposal,
        proposalUtxo: poll.utxo,
        datum: poll.datum,
        continuationDatum: datum,
        settingsUtxo: await this.daoSettingsUtxo(),
        voteScript: this.vote,
        votes: votes.map((v) => ({ voteUtxo: v.utxo, ownerAddress: changeAddress })),
      }),
    );
    return { built, datum };
  }

  /**
   * Close the poll. If "yes" won, the same transaction proposes the new rules
   * to Basko's Settings (authorized by the governor). Returns when they can
   * be applied, or null if "no" won (Settings untouched).
   */
  async close(
    poll: Poll,
    now: number,
  ): Promise<{ built: BuiltTx; applyAfter: number | null; winner: "yes" | "no" }> {
    if (poll.datum.status.kind !== "Tally") throw new Error("Tally first");
    const [y = 0n, n = 0n] = poll.datum.status.votes;
    const winner = y > n ? "yes" : "no";
    // The propose parts below carry the transaction's one validity interval
    // (from `now`, as EndProposal needs); drop EndProposal's own.
    const parts: PartEntry[] = [
      withoutValidity(endProposalParts({
        script: this.proposal,
        proposalUtxo: poll.utxo,
        // The governor reads the proposal validator from the DAO's Settings.
        settingsUtxo: await this.daoSettingsUtxo(),
        datum: poll.datum,
        validFrom: now,
        winnerEffect: { script: winner === "yes" ? poll.yes : poll.no },
      }), winner === "yes"),
    ];
    let applyAfter: number | null = null;
    if (winner === "yes") {
      const settingsUtxo = await this.baskoSettingsUtxo();
      const { datum } = decodeSettings(settingsUtxo.output.plutusData!);
      const timing = { validFrom: now, applyDelay: this.input.baskoSettings.applyDelay, ttlMs: PROPOSE_TTL_MS };
      parts.push(
        proposeParts({
          ...timing,
          script: settingsScriptFor(this.input.baskoSettings),
          settingsUtxo,
          datum,
          newValue: paramsData(poll.rules),
          proposeAuth: { kind: "script", hash: this.governorHash },
          authorizer: { scriptCbor: this.governor.code, redeemer: UNIT },
        }),
      );
      applyAfter = now + PROPOSE_TTL_MS + this.input.baskoSettings.applyDelay;
    }
    const built = await this.build(parts);
    return { built, applyAfter, winner };
  }
}

/** Flatten parts and, when `drop`, remove validity intervals. */
function withoutValidity(parts: PartEntry[], drop: boolean): PartEntry[] {
  const flat = (xs: unknown[]): unknown[] =>
    xs.flatMap((x) => (Array.isArray(x) ? flat(x) : x ? [x] : []));
  const all = flat(parts) as PartEntry[];
  return drop ? all.filter((p) => (p as { kind?: string }).kind !== "validity") : all;
}

/** BASKO held by a stake position. */
export function stakedOf(utxo: UTxO, shareUnit: string): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === shareUnit)?.quantity ?? "0");
}

/** The UTxO at `address` holding `unit`, once it exists. */
export async function findByUnit(provider: ChainIO, address: string, unit: string): Promise<UTxO | undefined> {
  return (await provider.fetchAddressUTxOs(address, unit)).find((u) =>
    u.output.amount.some((a) => a.unit === unit),
  );
}

/** Phase end times of a poll. */
export function phases(d: ProposalDatum) {
  const draftEnd = d.startTime + d.timingConfig.draftLength;
  const votingEnd = draftEnd + d.timingConfig.votingLength;
  return { draftEnd, votingEnd, tallyEnd: votingEnd + d.timingConfig.tallyLength };
}
