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
  /** The rebalancer's wallet address (its key is the one named in the rules). */
  rebalancerAddress?: string;
  pool?: string;
  proof?: ProofTx[];
  /** The last BASKO holder vote, for the rules card. */
  vote?: { question: string; yes: string; no: string; closeTx: string };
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
  const koios = new KoiosProvider(network, undefined as unknown as string);
  // Mesh's Koios provider turns every failure into "no UTxOs". Retry busy
  // responses and surface real errors so the page can say what went wrong.
  const k = koios as unknown as {
    _axiosInstance: {
      post(p: string, b: unknown): Promise<{ data: unknown; status: number }>;
      defaults: { baseURL?: string };
    };
    toUTxO(u: unknown, a: string): unknown;
  };
  // Same-origin path, forwarded to Koios by the dev/preview server or vercel.json.
  k._axiosInstance.defaults.baseURL = `${location.origin}/koios/${network}/api/v1`;
  koios.fetchAddressUTxOs = (async (address: string, asset?: string) => {
    let last: unknown;
    for (let i = 0; i < 4; i++) {
      try {
        const { data, status } = await k._axiosInstance.post("address_info", { _addresses: [address] });
        if (status !== 200) throw new Error(`Koios answered ${status}`);
        const utxos = (data as { utxo_set: unknown[] }[]).flatMap((x) => x.utxo_set).map((u) => k.toUTxO(u, address)) as never[];
        return asset === undefined
          ? utxos
          : utxos.filter((u: { output: { amount: { unit: string }[] } }) => u.output.amount.some((a) => a.unit === asset));
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
    }
    const err = last as { message?: string; response?: { status?: number } };
    throw new Error(`Chain lookup failed (${err?.response?.status ?? "network"}): ${err?.message ?? String(last)}`);
  }) as typeof koios.fetchAddressUTxOs;
  return koios;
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
