# Basko

**A crypto index fund on Cardano that nobody can freeze, lose or trick.**

One BASKO token holds a fair slice of a basket of coins (ADA, Bitcoin and dollars on Preprod, as test stand-ins). The ADA inside earns staking rewards. No company holds the coins: one Aiken validator does, and its rules live in IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) **Settings** contract, where every change waits in public before it applies.

**Try it live: https://basko-theta.vercel.app** (Preprod, works with Lace, Eternl or any CIP-30 wallet).

Built for the alwaystrue × IOG **Cardano DevX Hackathon 2026** (DeFi track), from a [cardano-init](https://github.com/input-output-hk/cardano-init) scaffold (`--contracts-library`, Aiken + MeshJS + Yaci DevKit).

## Team

- **imprint-hash**: product, on-chain, off-chain and front end

## The problem

Saving in crypto today means choosing between trusting a company and doing everything yourself.

- **Trust a company.** It's easy, but your coins can be frozen or lost. Celsius froze about $12B of customer money in June 2022. FTX left a hole of roughly $8B.
- **Do it yourself.** You buy several coins in several places and rebalance by hand. Most people never do, and they sell in panics or chase pumps.
- **On-chain index funds** remove the company, but they trust a price feed to rebalance. Indexed Finance lost $16M in October 2021 when an attacker pushed the prices its rebalancing read.

## What Basko does

| Promise | How the contract enforces it |
|---|---|
| **Nobody can freeze it** | You join or leave **in kind**: you put in, or take back, your exact share of every coin. Leaving never reads the rules, so not even a pause can trap you. |
| **Nobody can trick it** | There is **no price feed**. The basket rebalances through slow Dutch auctions, each capped at 10% of a coin and floored at 10% below the last real trade. Traders compete to fill them. |
| **No surprise rule changes** | The rules (target mix, auction caps, rebalancer key, joins paused) are a Settings value. A change is proposed in public and can apply only after its waiting period, so holders can leave first. |
| **The ADA earns** | The basket address uses the script as both payment and **stake** credential. Its ADA is delegated to a pool, and rewards can only be withdrawn back into the basket. |

### Try to rob it

The web app's **"Try to rob Basko"** lab builds real transactions against the live basket and runs the validator on them in your browser, with no wallet needed. Every attack is refused, and a fair control move passes, which shows the refusals are real.

| Attack | Refused because |
|---|---|
| Leave with 10 BASKO, take a double share | withdrawals are capped at your share of the supply |
| A stranger opens an auction | only the rebalancer key in the rules may |
| **Indexed Finance replay**: sell tBTC at half its price | auction floors can't go below 10% under the last trade |
| Auction half the basket's tBTC at once | one auction may sell at most 10% of a coin |
| "Compound rewards" while taking 10 tUSD out | compounding may only add rewards |
| Fill an auction paying 1 lovelace | fills pay the current auction price |
| *Control: an honest 1% auction* | *allowed* |

## Business model

- A yearly fee of about **0.5%**, shared with the **wallets and apps** that add a "Baskets" tab (the main channel: they offer index funds without holding customer money) and with **recipe creators** who design baskets.
- With 40% in ADA earning roughly 2.5% a year, staking adds about 1% a year to the whole basket, which is more than the fee. The basket roughly pays for itself.
- Further users: DAO and project treasuries that want to diversify without trusting one signer, and people paid in crypto who drop part of each payment into a balanced basket.

## Deployed on Preprod

| What | Value |
|---|---|
| Basko validator (mint + spend + withdraw + publish), policy ID / script hash | `7d3d61746eabdc4d26445e2550233692aa670ad8fb71eea7c30e1b9b` |
| Basket address (script payment + script stake) | `addr_test1xp7n6ct5d64acnfxg30z25prx6f25ec2mrahrm48cv8phxma84shgm4tm3xjv3z7y4gzxd5j4fns4k8mw8h20scwrwdsec8t8t` |
| Basket reward address | `stake_test17p7n6ct5d64acnfxg30z25prx6f25ec2mrahrm48cv8phxckqrxq4` |
| Share token | `7d3d61746eabdc4d26445e2550233692aa670ad8fb71eea7c30e1b9b` + `BASKO` |
| Settings (contracts-library) policy ID | `5a15e29fd4c81ac39a987c431e6085397d517bf1b60e40ae0f16257e` |
| Settings address | `addr_test1wpdptc5l6nyp4su6np7yx8nqs5uh65tm7xmqus9wputz2lsc33skm` |
| Test coins tBTC / tUSD (open test policy) | `d441227553a0f1a965fee7d60a0f724b368dd1bddbc208730fccebcf` |
| Staking pool | `pool1wn6a6f23ctq06udwhw27ravdpd6zcr7jlut3yez0wzdackz3222` |

Transactions (Preprod):

| Step | Tx |
|---|---|
| Launch the rules in Settings | [`78ed7d33…`](https://preprod.cardanoscan.io/transaction/78ed7d338c33c61f085dfaae079e8fc6d98d94eb62653ea5ecec49a6b137ed9e) |
| Create Basko Starter (40/30/30, 1,000 BASKO) | [`a5900979…`](https://preprod.cardanoscan.io/transaction/a590097987236c0ab0dace1aa07330389cb116d916ba9cdca697918df0e64bba) |
| Join +100 BASKO, in kind | [`e3e856bb…`](https://preprod.cardanoscan.io/transaction/e3e856bbc0817a9bede243c5b894ec9d1adec397af7b4ca4f4206b90ede7b91e) |
| Leave −50 BASKO, fair slice back | [`1ad32f0c…`](https://preprod.cardanoscan.io/transaction/1ad32f0c1b7da1968edbe6851bab3c68c5bc313bf07d97ff0640907cfa4cd63e) |
| Stake the basket's ADA | [`7cad64e0…`](https://preprod.cardanoscan.io/transaction/7cad64e062df5b7ed21c9a95fef042b732a45bf644bcc9d8b9bab97c00121c70) |
| Rebalancer opens a capped auction | [`7d8c0a3a…`](https://preprod.cardanoscan.io/transaction/7d8c0a3a3efa906c53d69f8e67621ad93d3ae82e792e88c4d27d7f7c168da5aa) |
| A trader fills it | [`8e3cbab2…`](https://preprod.cardanoscan.io/transaction/8e3cbab25f07b5e173b84dfc753619ddacd3e6ec9f48547ca509718ec807798c) |

The full deployment is in [`off-chain/basko.json`](off-chain/basko.json) and [`web/public/deployment.json`](web/public/deployment.json).

## Run it

Needs Node 22+, [`just`](https://just.systems), [Aiken](https://aiken-lang.org) v1.1.24 and, for the devnet test, [Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`).

```bash
just build      # Aiken blueprint, then the MeshJS library
just test       # Aiken tests, off-chain unit tests, then a throwaway Yaci devnet
                # running the whole Basko lifecycle end to end
just frontend   # the web app on Preprod at http://localhost:5173
```

The front end reads Preprod through the free public **Koios** API, with no key needed. To use your own **Blockfrost** key instead, copy `web/.env.example` to `web/.env` and set `VITE_BLOCKFROST_PROJECT_ID` (or `VITE_BLOCKFROST_URL`). In the app, connect a Preprod wallet (Lace, Eternl), press **Get test tBTC + tUSD**, then **Join**.

Command line (off-chain, with a funded `MNEMONIC` in `off-chain/.env.local`; see `off-chain/.env.example`):

```bash
cd off-chain
npx tsx src/cli.ts setup 120000        # test coins + rules in Settings (2 min waiting period)
npx tsx src/cli.ts create              # Basko Starter
npx tsx src/cli.ts join 100000000      # 100 BASKO (6 decimals)
npx tsx src/cli.ts leave 50000000
npx tsx src/cli.ts delegate <poolId>
npx tsx src/cli.ts auction tbtc 12000  # rebalancer
npx tsx src/cli.ts take 12000
npx tsx src/cli.ts attack all          # the robbery lab
npx tsx src/cli.ts pause-joins         # Settings: propose, wait, apply
npx tsx src/cli.ts status
```

Set `USE_KOIOS=1 CARDANO_NETWORK=preprod` to use Koios, or `BLOCKFROST_URL` / `BLOCKFROST_PROJECT_ID` for Blockfrost.

## How it's built

```
devx-defi/
├── on-chain/      Aiken: validators/basko.ak (one multi-purpose validator), lib/basko/{types,rules}.ak,
│                  lib/protocol_settings.ak (reads the Settings value); 17 tests
├── off-chain/     MeshJS v2: basko.ts (transaction builders + pure mirrors of the contract maths),
│                  settings.ts (contracts-library Settings: launch, propose, apply), lab.ts (attacks),
│                  cli.ts; unit tests + a Yaci devnet end-to-end test
├── web/           Vite app: live basket, rules, wallet join/leave, test-coin faucet, attack lab
├── devnet/        Yaci DevKit: throwaway local chain for `just test`
├── blueprint/     CIP-57 blueprint (built from on-chain)
└── spec/          protocol specification (spec/basko.md)
```

Golden rules from cardano-init are kept: the blueprint is the only on-chain → off-chain contract, `.env` is the connection seam, and each component builds and tests on its own.

## Roadmap

- Holders vote on rule changes through the contracts-library **DAO** module, instead of one key proposing.
- An optional AI rebalancer that writes its reason on chain and can't loosen its own limits.
- Real assets on mainnet (wrapped BTC, a Cardano stablecoin), more baskets, partner fee splits.
- Optional, holder-approved lending of the dollar slice through an audited lender.

## Status

Test network only. **Unaudited.** contracts-library is pre-release.
