import { existsSync } from "node:fs";

import { deserializeAddress, MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";
import { describe, expect, it } from "vitest";

import {
  defaultBasketParams,
  mintTestCoinsParts,
  starterMarks,
  TBTC,
  TEST_COIN_POLICY,
  TUSD,
} from "./basko.js";
import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { connectGoverned, deployGoverned, runVote } from "./vote-flow.js";

// End-to-end BASKO holder vote on a local devnet (Yaci DevKit): deploy a basket
// whose Settings only the vote governor may change, check the old key can no
// longer propose, then run a full contracts-library DAO poll (stake, propose,
// accept, vote yes and no, end voting, tally, close) that pauses joins, apply
// it after the waiting period, and check joins are refused while leaving works.
//
// Runs only when a devnet is up (INDEXER_URL) and the blueprint is built.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(canRun ? describe : describe.skip)("BASKO holder vote on a Yaci devnet", () => {
  it(
    "changes the rules only through a winning vote",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      // The devnet faucet can refuse while its last topup is still pending.
      for (const ada of ["10000", "50", "50"]) {
        for (let i = 0; ; i++) {
          try {
            await provider.addressTopup(address, ada);
            break;
          } catch (e) {
            if (i >= 5) throw e;
            await wait(5000);
          }
        }
      }
      for (let i = 0; i < 60 && (await provider.fetchAddressUTxOs(address)).length < 3; i++) await wait(1000);

      const network = await resolveNetwork(
        { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
        provider,
      );
      const ctx = { provider, wallet, network, log: (l: string, h: string) => console.log(`${l}: ${h}`) };

      // Test coins.
      const builder = new TxBuilder({ network, provider });
      const coins = await builder.build(mintTestCoinsParts(100_000_000n, 1_000_000_000_000n), { payer: wallet });
      await coins.sign();
      await coins.submit();
      await waitForTx(provider, coins.txHash, address);

      // Deploy: 1000 BASKO; a vote needs 300 BASKO behind the winner.
      const key = deserializeAddress(address).pubKeyHash;
      const params = defaultBasketParams(key, TEST_COIN_POLICY);
      const P = TEST_COIN_POLICY;
      const { deployment } = await deployGoverned(ctx, {
        params,
        applyDelay: 20_000,
        deposit: { lovelace: 400_000_000n, [P + TBTC]: 133_333n, [P + TUSD]: 120_000_000n },
        shares: 1_000_000_000n,
        marks: starterMarks(P),
        thresholds: { create: "1", cosign: "1", accept: "0", vote: "1", execute: "300000000" },
        timings: { draftLength: 60_000, votingLength: 60_000, tallyLength: 40_000 },
      });
      const { settings, basko } = connectGoverned(ctx, deployment);

      // The old way (the key proposes) is gone.
      await expect(settings.propose({ ...params, joinPaused: true })).rejects.toThrow(/vote/);

      // A vote to pause joins: 600 yes, 200 no.
      const { winner, tally } = await runVote(ctx, deployment, {
        rules: { ...params, joinPaused: true },
        yesShares: 600_000_000n,
        noShares: 200_000_000n,
      });
      expect(winner).toBe("yes");
      expect(tally).toEqual([600_000_000n, 200_000_000n]);
      expect((await settings.read()).params.joinPaused).toBe(true);

      // Joins are refused now; leaving still works.
      await expect(basko.join(1_000_000n)).rejects.toThrow();
      const left = await basko.leave(50_000_000n);
      await left.sign();
      await left.submit();
      await waitForTx(provider, left.txHash, address);
      expect((await basko.mustState()).datum.supply).toBe(950_000_000n);
    },
    900_000,
  );
});
