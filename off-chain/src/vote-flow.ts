import { type BuiltTx, deserializeAddress, type MeshWallet, type NetworkInput, TxBuilder } from "@meshsdk/core";

import { BaskoContract, type BasketParams, type Mark, type SeedRef } from "./basko.js";
import {
  BaskoDao,
  type DaoDeployment,
  daoSettingsPolicy,
  findByUnit,
  governorScript,
  phases,
  type Poll,
  type Position,
} from "./governance.js";
import { type ChainProvider, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Node-side orchestration of a governed basket: deploy it, then run a whole
// BASKO holder vote that changes its rules. Shared by the CLI (Preprod) and
// the devnet integration test.

export type Ctx = {
  provider: ChainProvider;
  wallet: MeshWallet;
  network: NetworkInput;
  /** Logs each submitted step (label, tx hash). */
  log?: (label: string, txHash: string) => void;
};

async function send(ctx: Ctx, label: string, built: BuiltTx): Promise<string> {
  await built.sign({ signers: ctx.wallet as never });
  await built.submit();
  const address = await ctx.wallet.getChangeAddress();
  await waitForTx(ctx.provider, built.txHash, address);
  ctx.log?.(label, built.txHash);
  return built.txHash;
}

const lovelaceOnly = (u: { output: { amount: { unit: string }[] } }) =>
  u.output.amount.every((a) => a.unit === "lovelace");

export type GovernedDeployment = {
  settings: SettingsDeployment;
  seed: SeedRef;
  dao: DaoDeployment;
};

/**
 * Deploy a governed basket: Basko Settings whose only proposer is the
 * governor, the basket, and the DAO's frozen Settings. The DAO seed is kept
 * aside first, because the governor (and so Basko Settings and the basket)
 * depends on the DAO Settings policy, while the DAO Settings datum depends on
 * the basket's BASKO policy.
 */
export async function deployGoverned(
  ctx: Ctx,
  o: {
    params: BasketParams;
    applyDelay: number;
    deposit: Record<string, bigint>;
    shares: bigint;
    marks: Mark[];
    thresholds: DaoDeployment["thresholds"];
    timings: DaoDeployment["timings"];
  },
): Promise<{ deployment: GovernedDeployment; txs: Record<string, string> }> {
  const { provider, wallet, network } = ctx;
  const txs: Record<string, string> = {};
  const address = await wallet.getChangeAddress();
  const keyHash = deserializeAddress(address).pubKeyHash;

  const utxos = (await wallet.getUtxos()).filter(lovelaceOnly);
  const [daoSeedU, basketSeedU] = utxos;
  if (!daoSeedU || !basketSeedU) throw new Error("Need two ada-only UTxOs (split the wallet first)");
  const daoSeed = { txHash: daoSeedU.input.txHash, outputIndex: daoSeedU.input.outputIndex };
  const seed = { txHash: basketSeedU.input.txHash, outputIndex: basketSeedU.input.outputIndex };

  const dao: DaoDeployment = { seedUtxo: daoSeed, applyKeyHash: keyHash, thresholds: o.thresholds, timings: o.timings };
  const governor = governorScript(daoSettingsPolicy(dao));
  const { resolveScriptHash } = await import("@meshsdk/core");
  const governorHash = resolveScriptHash(governor.code, "V3");

  // 1. Basko Settings: only the governor may propose.
  const { built: launch, deployment: settingsDep } = await launchSettings({
    provider,
    wallet,
    network,
    params: o.params,
    applyDelay: o.applyDelay,
    proposeScript: governorHash,
    keep: [daoSeed, seed],
  });
  txs.settings = await send(ctx, "Basko Settings (proposer: the vote governor)", launch);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment: settingsDep });

  // 2. The basket, built without touching the DAO seed.
  const all = await new TxBuilder({ network, provider }).readPayer(wallet);
  const payer = {
    changeAddress: all.changeAddress,
    utxos: all.utxos.filter((u) => !(u.txHash === daoSeed.txHash && u.outputIndex === daoSeed.outputIndex)),
  };
  const basketPayer = new BaskoContract({ provider, network, wallet: payer, settings: settings.ref, seed });
  txs.create = await send(ctx, "Basket created", await basketPayer.create(o.deposit, o.shares, o.marks));

  // 3. The DAO's frozen Settings, and the governor's reward account.
  const basko = new BaskoContract({ provider, network, wallet, settings: settings.ref, seed });
  const d = new BaskoDao({ provider, network, wallet, dao, basko, baskoSettings: settingsDep });
  txs.daoSettings = await send(ctx, "DAO Settings (frozen)", await d.launch());
  txs.registerGovernor = await send(ctx, "Governor registered", await d.register([d.governor]));

  return { deployment: { settings: settingsDep, seed, dao }, txs };
}

export function connectGoverned(ctx: Ctx, dep: GovernedDeployment) {
  const { provider, wallet, network } = ctx;
  const settings = new ProtocolSettings({ provider, wallet, network, deployment: dep.settings });
  const basko = new BaskoContract({ provider, network, wallet, settings: settings.ref, seed: dep.seed });
  const dao = new BaskoDao({ provider, network, wallet, dao: dep.dao, basko, baskoSettings: dep.settings });
  return { settings, basko, dao };
}

/**
 * Run one vote end to end: two stake positions (yes and no), a proposal to
 * change the rules to `rules`, accept, both votes, end voting, tally, close
 * (which proposes the rules if "yes" won), then apply after the wait.
 */
export async function runVote(
  ctx: Ctx,
  dep: GovernedDeployment,
  o: { rules: BasketParams; yesShares: bigint; noShares: bigint; creatorShares?: bigint; applyNow?: boolean; startInMs?: number },
): Promise<{ txs: Record<string, string>; winner: "yes" | "no"; tally: bigint[] }> {
  const { provider } = ctx;
  const { settings, dao } = connectGoverned(ctx, dep);
  const txs: Record<string, string> = {};
  const now = () => chainTime(provider);
  const must = async <T>(p: Promise<T | undefined>, what: string): Promise<T> => {
    const v = await p;
    if (!v) throw new Error(`${what} not found on chain`);
    return v;
  };

  // Stake positions: lock BASKO to get a say. The proposer cannot vote on its
  // own proposal (its draft lock names it), so it is a third holder.
  const creatorShares = o.creatorShares ?? 10_000_000n;
  const posC = await dao.openPosition(creatorShares);
  txs.stakeProposer = await send(ctx, `Staked ${creatorShares} BASKO (proposer)`, posC.built);
  const posYes = await dao.openPosition(o.yesShares);
  txs.stakeYes = await send(ctx, `Staked ${o.yesShares} BASKO (voter A)`, posYes.built);
  const posNo = await dao.openPosition(o.noShares);
  txs.stakeNo = await send(ctx, `Staked ${o.noShares} BASKO (voter B)`, posNo.built);
  const owner = { kind: "key" as const, hash: deserializeAddress(await ctx.wallet.getChangeAddress()).pubKeyHash };
  const c: Position = { utxo: await must(findByUnit(provider, dao.stakeAddress, posC.unit), "proposer"), datum: { owner, delegatee: null, locks: [] } };
  const a: Position = { utxo: await must(findByUnit(provider, dao.stakeAddress, posYes.unit), "position A"), datum: { owner, delegatee: null, locks: [] } };
  const b: Position = { utxo: await must(findByUnit(provider, dao.stakeAddress, posNo.unit), "position B"), datum: { owner, delegatee: null, locks: [] } };

  // The ballot's two options need reward accounts to run as withdraw-0.
  const { yes, no } = dao.options(o.rules);
  txs.registerOptions = await send(ctx, "Ballot options registered", await dao.register([yes, no]));

  // Propose.
  const created = await dao.propose(c, o.rules, await now(), o.startInMs);
  txs.propose = await send(ctx, "Proposal created", created.built);
  const pollUnit = dao.pollUnit(created.poll.id);
  let poll: Poll = { ...created.poll, utxo: await must(findByUnit(provider, dao.proposalAddress, pollUnit), "proposal") };
  const ph = phases(poll.datum);

  // Accept the draft (no cosigners needed: accept threshold 0).
  const accepted = await dao.accept(poll);
  txs.accept = await send(ctx, "Draft accepted, voting open", accepted.built);
  poll = { ...poll, datum: accepted.datum, utxo: await must(findByUnit(provider, dao.proposalAddress, pollUnit), "proposal") };

  // Vote.
  const voteA = await dao.castVote(poll, a, true, await now());
  const voteAUnit = dao.voteUnit(a.utxo);
  txs.voteYes = await send(ctx, `Voter A: yes (${voteA.stake})`, voteA.built);
  const voteB = await dao.castVote(poll, b, false, await now());
  const voteBUnit = dao.voteUnit(b.utxo);
  txs.voteNo = await send(ctx, `Voter B: no (${voteB.stake})`, voteB.built);

  // End voting, tally, close.
  await waitUntil(provider, ph.votingEnd + 1000);
  const ended = await dao.endVoting(poll, await now());
  txs.endVoting = await send(ctx, "Voting closed", ended.built);
  poll = { ...poll, datum: ended.datum, utxo: await must(findByUnit(provider, dao.proposalAddress, pollUnit), "proposal") };

  const votes = [
    { utxo: await must(findByUnit(provider, dao.voteAddress, voteAUnit), "vote A"), option: 0, stake: voteA.stake },
    { utxo: await must(findByUnit(provider, dao.voteAddress, voteBUnit), "vote B"), option: 1, stake: voteB.stake },
  ];
  const tallied = await dao.tally(poll, votes);
  txs.tally = await send(ctx, "Votes counted", tallied.built);
  poll = { ...poll, datum: tallied.datum, utxo: await must(findByUnit(provider, dao.proposalAddress, pollUnit), "proposal") };
  const tally = tallied.datum.status.kind === "Tally" ? tallied.datum.status.votes : [];

  await waitUntil(provider, ph.tallyEnd + 1000);
  const closed = await dao.close(poll, await now());
  txs.close = await send(ctx, `Poll closed: ${closed.winner} won${closed.winner === "yes" ? ", new rules proposed" : ""}`, closed.built);

  if (closed.applyAfter !== null && o.applyNow !== false) {
    await waitUntil(provider, closed.applyAfter + 1000);
    txs.apply = await send(ctx, "New rules applied", await settings.apply(await now()));
  }
  return { txs, winner: closed.winner, tally };
}
