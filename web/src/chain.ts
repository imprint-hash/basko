// Everything that talks to Cardano. The app reads the public deployment
// (deployment.json, written by `just frontend` from off-chain/basko.json) and
// a chain API: Blockfrost if the visitor set VITE_BLOCKFROST_* in web/.env,
// otherwise the free public Koios API (no key needed).
import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import {
  type BasketParams,
  type BasketState,
  BaskoContract,
  decodeSettings,
  type SettingsDeployment,
  settingsRefFor,
} from "devx-defi-off-chain";

export type ProofTx = { label: string; tx: string };

export type Deployment = {
  network: "preprod" | "preview";
  settings: SettingsDeployment;
  seed: { txHash: string; outputIndex: number };
  testPolicy: string;
  /** A funded public address used as the payer for read-only builds (the attack lab). */
  labPayer: string;
  pool?: string;
  proof?: ProofTx[];
};

export type Cip30 = {
  getChangeAddress(): Promise<string>;
  getUtxos(): Promise<string[] | undefined>;
  getBalance(): Promise<string>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
  getNetworkId(): Promise<number>;
};

export function makeProvider(network: Deployment["network"]) {
  const env = import.meta.env;
  const url = (env.VITE_BLOCKFROST_URL as string | undefined)?.trim();
  const key = (env.VITE_BLOCKFROST_PROJECT_ID as string | undefined)?.trim();
  if (url) return new BlockfrostProvider(url);
  if (key) return new BlockfrostProvider(key);
  return new KoiosProvider(network, undefined as unknown as string);
}

export type Chain = ReturnType<typeof makeChain>;

export function makeChain(dep: Deployment, payer: Cip30 | string) {
  const provider = makeProvider(dep.network);
  const settings = settingsRefFor(dep.settings, 0);
  const basko = new BaskoContract({
    provider,
    network: dep.network,
    wallet: payer as never,
    settings,
    seed: dep.seed,
  });
  return { provider, basko, dep };
}

export async function readRules(chain: Chain): Promise<{
  params: BasketParams;
  pending: { params: BasketParams; applyAfter: number } | null;
}> {
  const utxo = await chain.basko.settingsUtxo();
  return decodeSettings(utxo.output.plutusData!).state;
}

export async function readBasket(chain: Chain): Promise<BasketState | null> {
  return chain.basko.state();
}

export const explorer = (network: string, kind: "transaction" | "address", id: string) =>
  `https://${network === "preprod" ? "preprod." : "preview."}cardanoscan.io/${kind}/${id}`;
