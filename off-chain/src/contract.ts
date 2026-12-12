import type { IFetcher, ISubmitter, UTxO } from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Shared, framework-agnostic plumbing: the bundled on-chain blueprint, the
// provider type, and the Settings reference the basket validator reads. No
// Node-only dependencies, so it is safe in a browser bundle. The blueprint is
// inlined at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs).

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** The CIP-57 blueprint fields this library reads. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Find a validator by its "<validator>.<purpose>" title suffix. */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The bundled blueprint; throws if the on-chain component was not built. */
export function getBundledBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then rebuild off-chain.",
    );
  }
  return bundledBlueprint;
}

/**
 * Where the contracts read the chain and send transactions. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type ChainIO = IFetcher & ISubmitter;

/** The Settings instance a basket reads: its NFT and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
