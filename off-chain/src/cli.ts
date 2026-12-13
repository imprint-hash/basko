import {
  type BuiltTx,
  deserializeAddress,
  ForgeScript,
  mint,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
} from "@meshsdk/core";

import {
  type Auction,
  type AssetId,
  type BasketParams,
  type Mark,
  LOVELACE,
  markOf,
  mintTestCoinsParts,
  starterMarks,
  defaultBasketParams,
  TBTC,
  TEST_COIN_POLICY,
  TUSD,
  navLovelace,
  priceFor,
  unitOf,
} from "./basko.js";
import { hasBundledBlueprint } from "./contract.js";
import {
  type BaskoDeployment,
  type BaskoEnv,
  chainTimeOf,
  createBaskoFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { ATTACKS, type AttackName, runAttack } from "./lab.js";
import { launchSettings } from "./settings.js";
import { deployGoverned, type GovernedDeployment, runVote } from "./vote-flow.js";
import { output } from "@meshsdk/core";
import { writeFileSync } from "node:fs";

// Basko command line. Every command builds a real transaction, runs the
// scripts locally (Mesh's evaluator), signs with the MNEMONIC wallet and
// submits to the chain chosen by ../.env (a local devnet) or BLOCKFROST_URL.
//
//   npx tsx src/cli.ts status
//   npx tsx src/cli.ts setup [applyDelayMs]   # test tokens + Settings (rules)
//   npx tsx src/cli.ts create                 # "Basko Starter" 40/30/30 basket
//   npx tsx src/cli.ts join <shares> | leave <shares>
//   npx tsx src/cli.ts auction <tbtc|tusd|ada> <amount>  # rebalancer
//   npx tsx src/cli.ts take <amount>
//   npx tsx src/cli.ts compound | delegate <poolId>
//   npx tsx src/cli.ts pause-joins | resume-joins       # Settings propose + apply


const startMarks = starterMarks;
const defaultParams = defaultBasketParams;

type Deployment = BaskoDeployment & { testPolicy?: string };

function requireEnv(): BaskoEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  return env.env;
}

function requireDeployment(): Deployment {
  const d = loadDeployment() as Deployment | null;
  if (!d) throw new Error(`${DEPLOYMENT_FILE} missing. Run: npx tsx src/cli.ts setup`);
  return d;
}

async function connect() {
  const env = requireEnv();
  const deployment = requireDeployment();
  const c = await createBaskoFromEnv({ env, deployment });
  return { ...c, deployment };
}

async function send(
  label: string,
  built: BuiltTx,
  provider: Parameters<typeof waitForTx>[0],
  address: string,
): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  console.log(`${label}\n  tx: ${built.txHash}`);
  return built.txHash;
}

const fmt = (q: bigint, decimals: number) => {
  const s = q.toString().padStart(decimals + 1, "0");
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
};

function label(unit: string, testPolicy?: string): [string, number] {
  if (unit === "lovelace") return ["ADA", 6];
  if (testPolicy && unit === testPolicy + TBTC) return ["tBTC", 8];
  if (testPolicy && unit === testPolicy + TUSD) return ["tUSD", 6];
  return [unit.slice(0, 12) + "…", 0];
}

async function status(): Promise<void> {
  const env = loadEnv();
  if (!hasBundledBlueprint()) return console.log("No blueprint bundled. Build on-chain first.");
  if (!env.ok) return console.log(`Set (see .env.example): ${env.missing.join(", ")}`);
  const deployment = loadDeployment() as Deployment | null;
  if (!deployment) return console.log("No deployment yet. Run: npx tsx src/cli.ts setup");
  const { basko, settings } = await createBaskoFromEnv({ env: env.env, deployment });
  const rules = await settings.read();
  console.log(
    `Rules (Settings): joins ${rules.params.joinPaused ? "PAUSED" : "open"}, ` +
      `tranche ≤ ${Number(rules.params.maxTrancheBps) / 100}%, ` +
      `price step ≤ ${Number(rules.params.maxStepBps) / 100}%`,
  );
  if (rules.pending) {
    console.log(`  pending change applies after ${new Date(rules.pending.applyAfter).toISOString()}`);
  }
  if (!basko) return console.log("No basket yet. Run: npx tsx src/cli.ts create");
  const s = await basko.state();
  if (!s) return console.log(`No basket at ${basko.address} yet.`);
  const nav = navLovelace(s.holdings, s.datum.marks);
  console.log(`Basket ${basko.policyId}`);
  console.log(`  address: ${basko.address}`);
  for (const [unit, q] of s.holdings) {
    const [name, dec] = label(unit, deployment.testPolicy);
    const m = markOf(s.datum.marks, unit === "lovelace" ? LOVELACE : { policy: unit.slice(0, 56), name: unit.slice(56) });
    const value = m ? (q * m.num) / m.den : 0n;
    const pct = nav > 0n ? Number((value * 10000n) / nav) / 100 : 0;
    console.log(`  ${name.padEnd(5)} ${fmt(q, dec).padStart(18)}  (${pct}% of value)`);
  }
  console.log(`  value: ${fmt(nav, 6)} ADA at last market prices`);
  console.log(`  shares: ${fmt(s.datum.supply, 6)} BASKO  (1 BASKO = ${(Number(nav) / Number(s.datum.supply)).toFixed(6)} ADA)`);
  console.log(`  staking rewards waiting: ${fmt(await basko.pendingRewards(), 6)} ADA`);
  const a = s.datum.auction;
  if (a) {
    const [sell] = label(unitOf(a.sell), deployment.testPolicy);
    const [buy] = label(unitOf(a.buy), deployment.testPolicy);
    console.log(
      `  auction: ${a.remaining} units of ${sell} for ${buy}, ` +
        `${new Date(a.startTime).toISOString()} → ${new Date(a.endTime).toISOString()}`,
    );
  }
}

async function setup(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "20000")) {
    console.log(`Funded ${address.slice(0, 24)}… from the devnet faucet.`);
    await new Promise((r) => setTimeout(r, 3000));
  }

  // 1. Test stand-in tokens (tBTC, tUSD). Their policy is an open test-coin
  //    faucet: anyone (e.g. a visitor of the web app) can mint some to join.
  const testPolicy = TEST_COIN_POLICY;
  const builder = new TxBuilder({ network, provider });
  const mintTx = await builder.build(mintTestCoinsParts(100_000_000n, 1_000_000_000_000n), {
    payer: wallet,
  });
  await send("Minted test stand-ins: 1 tBTC and 1,000,000 tUSD.", mintTx, provider, address);

  // 2. The basket's rules, in the contracts-library Settings contract.
  const rebalancer = deserializeAddress(address).pubKeyHash;
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network,
    applyDelay,
    params: defaultParams(rebalancer, testPolicy),
  });
  await send("Launched the basket rules (Settings).", built, provider, address);
  saveDeployment({ settings: deployment, testPolicy } as Deployment);
  console.log(`Saved ${DEPLOYMENT_FILE}. Rule changes wait ${applyDelay} ms before they apply.`);
}

async function create(): Promise<void> {
  const env = requireEnv();
  const deployment = requireDeployment();
  const { wallet, provider } = await createWalletFromEnv(env);
  const utxos = await wallet.getUtxos();
  const seedUtxo = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0];
  if (!seedUtxo) throw new Error("Wallet is empty");
  const seed = { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex };
  const { basko } = await createBaskoFromEnv({ env, deployment, seed });
  const p = deployment.testPolicy!;
  // "Basko Starter": 400 ADA, 300 ADA of tBTC, 300 ADA of tUSD.
  const built = await basko!.create(
    { lovelace: 400_000_000n, [p + TBTC]: 133_333n, [p + TUSD]: 120_000_000n },
    1_000_000_000n,
    startMarks(p),
  );
  await send('Created "Basko Starter" (40% ADA / 30% tBTC / 30% tUSD), 1,000 BASKO.', built, provider, await wallet.getChangeAddress());
  saveDeployment({ ...deployment, seed });
  console.log(`  basket address: ${basko!.address}`);
}

/**
 * Deploy a basket whose rules only a BASKO holder vote can change: Basko
 * Settings (proposer: the vote governor), the basket, the DAO's frozen
 * Settings, and the governor's reward account. Replaces basko.json.
 */
async function governedSetup(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const address = await wallet.getChangeAddress();
  const log = (l: string, h: string) => console.log(`${l}\n  tx: ${h}`);

  // Two ada-only coins to use as one-shot seeds.
  const builder = new TxBuilder({ network, provider });
  const split = await builder.build(
    [output({ address, value: { lovelace: 20_000_000n } }), output({ address, value: { lovelace: 20_000_000n } })],
    { payer: wallet },
  );
  await send("Split two seed coins.", split, provider, address);

  const testPolicy = TEST_COIN_POLICY;
  const rebalancer = deserializeAddress(address).pubKeyHash;
  const { deployment, txs } = await deployGoverned(
    { provider, wallet, network, log },
    {
      params: defaultParams(rebalancer, testPolicy),
      applyDelay,
      deposit: { lovelace: 400_000_000n, [testPolicy + TBTC]: 133_333n, [testPolicy + TUSD]: 120_000_000n },
      shares: 1_000_000_000n,
      marks: startMarks(testPolicy),
      // BASKO has 6 decimals: create 1, vote 1, a winner needs 300 BASKO.
      thresholds: { create: "1000000", cosign: "1", accept: "0", vote: "1", execute: "300000000" },
      timings: { draftLength: 300_000, votingLength: 420_000, tallyLength: 420_000 },
    },
  );
  saveDeployment({ ...deployment, testPolicy } as Deployment);
  writeFileSync("governed-setup.txs.json", `${JSON.stringify(txs, null, 2)}\n`);
  console.log(`Saved ${DEPLOYMENT_FILE}. Rule changes need a BASKO holder vote, then wait ${applyDelay} ms.`);
}

/** Run a whole BASKO holder vote that caps auctions at `bps` of a coin. */
async function vote(bps: bigint): Promise<void> {
  const env = requireEnv();
  const deployment = requireDeployment() as Deployment & Partial<GovernedDeployment>;
  if (!deployment.dao || !deployment.seed) throw new Error("Not a governed basket. Run: governed-setup");
  const { wallet, provider, settings } = await connect();
  const network = await resolveNetwork(env, provider);
  const log = (l: string, h: string) => console.log(`${l}\n  tx: ${h}`);
  const current = (await settings.read()).params;
  console.log(`Vote: cap auctions at ${Number(bps) / 100}% of a coin (now ${Number(current.maxTrancheBps) / 100}%).`);
  const result = await runVote({ provider, wallet, network, log }, deployment as GovernedDeployment, {
    rules: { ...current, maxTrancheBps: bps },
    yesShares: 600_000_000n,
    noShares: 200_000_000n,
    // Public indexers trail the chain tip; give the proposal time to land.
    startInMs: 240_000,
  });
  writeFileSync("vote.txs.json", `${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
  console.log(`${result.winner} won (${result.tally.join(" / ")}). Auctions now capped at ${Number((await settings.read()).params.maxTrancheBps) / 100}%.`);
}

const assetArg = (name: string, testPolicy: string): AssetId => {
  switch (name.toLowerCase()) {
    case "ada":
      return LOVELACE;
    case "tbtc":
      return { policy: testPolicy, name: TBTC };
    case "tusd":
      return { policy: testPolicy, name: TUSD };
    default:
      throw new Error("asset must be ada | tbtc | tusd");
  }
};

async function openAuction(sellName: string, amount: bigint): Promise<void> {
  const { basko, provider, wallet, deployment } = await connect();
  const s = await basko!.state();
  const sell = assetArg(sellName, deployment.testPolicy!);
  const buy = sell.policy === "" ? assetArg("tusd", deployment.testPolicy!) : LOVELACE;
  // Fair rate from the last market prices: units of buy per unit of sell.
  const ms = markOf(s!.datum.marks, sell)!;
  const mb = markOf(s!.datum.marks, buy)!;
  const fair = { num: ms.num * mb.den, den: ms.den * mb.num };
  const params = await basko!.params();
  const now = await chainTimeOf(provider);
  const auction: Auction = {
    sell,
    buy,
    remaining: amount,
    startRate: { num: fair.num * 105n, den: fair.den * 100n },
    endRate: { num: fair.num * 95n, den: fair.den * 100n },
    startTime: now,
    endTime: now + Number(params.minDurationMs) * 2,
  };
  const built = await basko!.openAuction(auction, now);
  await send("Rebalancer opened an auction (start +5%, floor −5% of the last market price).", built, provider, await wallet.getChangeAddress());
}

async function take(amount: bigint): Promise<void> {
  const { basko, provider, wallet } = await connect();
  const now = await chainTimeOf(provider);
  const { built, paid } = await basko!.take(amount, now);
  await send(`Filled ${amount} units, paid ${paid}.`, built, provider, await wallet.getChangeAddress());
}

async function setJoinPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const next = { ...state.params, joinPaused: paused };
  let applyAfter: number;
  if (state.pending && state.pending.params.joinPaused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const p = await settings.propose(next);
    await send(`Proposed: joins ${paused ? "paused" : "open"}.`, p.built, provider, address);
    applyAfter = p.applyAfter;
  }
  console.log(`Waiting for the rule-change delay (until ${new Date(applyAfter).toISOString()})…`);
  await waitUntil(provider, applyAfter);
  await send("Applied the rule change.", await settings.apply(), provider, address);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const n = (i: number, what: string) => {
    if (args[i] === undefined) throw new Error(`missing <${what}>`);
    return BigInt(args[i]!);
  };
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "governed-setup":
      return governedSetup(Number(args[0] ?? 120_000));
    case "vote":
      return vote(BigInt(args[0] ?? 500));
    case "setup":
      return setup(Number(args[0] ?? "0"));
    case "create":
      return create();
    case "join": {
      const { basko, provider, wallet } = await connect();
      const built = await basko!.join(n(0, "shares"));
      await send(`Joined with ${args[0]} BASKO units.`, built, provider, await wallet.getChangeAddress());
      return;
    }
    case "leave": {
      const { basko, provider, wallet } = await connect();
      const built = await basko!.leave(n(0, "shares"));
      await send(`Left with ${args[0]} BASKO units: fair share of every coin returned.`, built, provider, await wallet.getChangeAddress());
      return;
    }
    case "auction":
      return openAuction(args[0] ?? "", n(1, "amount"));
    case "take":
      return take(n(0, "amount"));
    case "compound": {
      const { basko, provider, wallet } = await connect();
      await send("Staking rewards folded back into the basket.", await basko!.compound(), provider, await wallet.getChangeAddress());
      return;
    }
    case "delegate": {
      const { basko, provider, wallet } = await connect();
      if (!args[0]) throw new Error("missing <poolId>");
      await send(`Basket stake delegated to ${args[0]}.`, await basko!.delegate(args[0]), provider, await wallet.getChangeAddress());
      return;
    }
    case "attack": {
      const { basko, provider, wallet } = await connect();
      const names = (args[0] && args[0] !== "all" ? [args[0]] : Object.keys(ATTACKS)) as AttackName[];
      const now = await chainTimeOf(provider);
      for (const name of names) {
        const r = await runAttack(basko!, wallet, name, now);
        console.log(`${r.blocked ? "BLOCKED" : "ALLOWED!"}  ${ATTACKS[name]}`);
        console.log(`         ${r.reason}`);
      }
      return;
    }
    case "pause-joins":
      return setJoinPaused(true);
    case "resume-joins":
      return setJoinPaused(false);
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | setup | create | join | leave | auction | take | compound | delegate | pause-joins | resume-joins`,
      );
  }
}

void priceFor;

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
