import { existsSync } from "node:fs";

import { type BuiltTx, MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { config as loadDotenv } from "dotenv";
import { describe, expect, it } from "vitest";

import {
  type Auction,
  BaskoContract,
  defaultBasketParams,
  LOVELACE,
  markOf,
  mintTestCoinsParts,
  starterMarks,
  TBTC,
  TEST_COIN_POLICY,
  TUSD,
} from "./basko.js";
import { hasBundledBlueprint } from "./contract.js";
import { ATTACKS, type AttackName, runAttack } from "./lab.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end Basko on a real local devnet (Yaci DevKit): mint test coins,
// launch the rules in contracts-library Settings, create a 40/30/30 basket,
// join and leave in kind, try every attack in the lab (all must fail, the fair
// control must pass), run a capped Dutch auction, then pause joins through
// Settings (after its waiting period) and check that joining is refused while
// leaving still works.
//
// Runs only when a devnet is up (INDEXER_URL, from `just -f devnet/Justfile
// dev` or the devnet component's `just test`) and the blueprint is built;
// otherwise it skips so `just test` stays green.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Basko on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(canRun ? describe : describe.skip)("Basko on a Yaci devnet", () => {
  it(
    "runs the whole basket lifecycle and refuses every robbery",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      await provider.addressTopup(address, "10");
      await provider.addressTopup(address, "10000");
      for (let i = 0; i < 60 && (await provider.fetchAddressUTxOs(address)).length < 2; i++) await wait(1000);

      const network = await resolveNetwork(
        { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
        provider,
      );
      const send = async (built: BuiltTx) => {
        await built.sign();
        await built.submit();
        await waitForTx(provider, built.txHash, address);
        return built.txHash;
      };

      // 1. Test coins and the rules (Settings, 20 s waiting period).
      const builder = new TxBuilder({ network, provider });
      await send(await builder.build(mintTestCoinsParts(100_000_000n, 1_000_000_000_000n), { payer: wallet }));
      const rebalancer = (await import("@meshsdk/core")).deserializeAddress(address).pubKeyHash;
      const params = defaultBasketParams(rebalancer, TEST_COIN_POLICY);
      const { built: launch, deployment } = await launchSettings({ provider, wallet, network, params, applyDelay: 20_000 });
      await send(launch);
      const settings = new ProtocolSettings({ provider, wallet, network, deployment });
      expect((await settings.read()).params.joinPaused).toBe(false);

      // 2. Create "Basko Starter": 400 ADA, ~300 ADA of tBTC, ~300 ADA of tUSD.
      const utxos = await wallet.getUtxos();
      const seedUtxo = utxos.find((u) => u.output.amount.length === 1) ?? utxos[0]!;
      const seed = { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex };
      const basko = new BaskoContract({ provider, network, wallet, settings: settings.ref, seed });
      const P = TEST_COIN_POLICY;
      await send(
        await basko.create(
          { lovelace: 400_000_000n, [P + TBTC]: 133_333n, [P + TUSD]: 120_000_000n },
          1_000_000_000n,
          starterMarks(P),
        ),
      );
      let s = await basko.mustState();
      expect(s.datum.supply).toBe(1_000_000_000n);
      expect(s.holdings.get("lovelace")).toBe(400_000_000n);

      // 3. Join and leave in kind.
      await send(await basko.join(100_000_000n));
      await send(await basko.leave(50_000_000n));
      s = await basko.mustState();
      expect(s.datum.supply).toBe(1_050_000_000n);
      expect(s.holdings.get("lovelace")).toBe(420_000_000n);

      // 4. The lab: every attack is refused by the validator, the fair move passes.
      const now = await chainTime(provider);
      for (const name of Object.keys(ATTACKS) as AttackName[]) {
        const r = await runAttack(basko, wallet, name, now);
        if (name === "control-honest-auction") expect(r.blocked, `${name}: ${r.reason}`).toBe(false);
        else expect(r.blocked, `${name} should be refused`).toBe(true);
      }

      // 5. A capped Dutch auction: sell 10% of tBTC for ADA, then fill it.
      const sell = { policy: P, name: TBTC };
      const m = markOf(s.datum.marks, sell)!;
      const t0 = await chainTime(provider);
      const auction: Auction = {
        sell,
        buy: LOVELACE,
        remaining: s.holdings.get(P + TBTC)! / 10n,
        startRate: { num: m.num * 105n, den: m.den * 100n },
        endRate: { num: m.num * 95n, den: m.den * 100n },
        startTime: t0,
        endTime: t0 + 240_000,
      };
      await send(await basko.openAuction(auction, t0, 60_000));
      const { built: fill, paid } = await basko.take(auction.remaining, await chainTime(provider), 60_000);
      await send(fill);
      s = await basko.mustState();
      expect(s.datum.auction).toBeNull();
      expect(paid).toBeGreaterThan(0n);

      // 6. Pause joins through Settings: it only applies after the waiting period.
      const { built: prop, applyAfter } = await settings.propose({ ...params, joinPaused: true });
      await send(prop);
      await expect(settings.apply(await chainTime(provider))).rejects.toThrow();
      await waitUntil(provider, applyAfter);
      await send(await settings.apply(applyAfter));
      expect((await settings.read()).params.joinPaused).toBe(true);

      // Joining is now refused; leaving still works (it never reads the rules).
      await expect(basko.join(10_000_000n)).rejects.toThrow();
      await send(await basko.leave(10_000_000n));
      expect((await basko.mustState()).datum.supply).toBe(1_040_000_000n);
    },
    20 * 60_000,
  );
});
