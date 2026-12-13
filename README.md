# Basko

**A crypto index fund on Cardano that nobody can freeze, lose or trick.**

One BASKO token holds a fair slice of a basket of coins (ADA, Bitcoin and dollars on Preprod, as test stand-ins). The ADA inside earns staking rewards. No company holds the coins: one Aiken validator does, and its rules live in IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) **Settings** contract, where every change waits in public before it applies.

**Try it live: https://basko-theta.vercel.app** (Preprod, works with Lace, Eternl or any CIP-30 wallet).

Built for the alwaystrue × IOG **Cardano DevX Hackathon 2026** (DeFi track), from a [cardano-init](https://github.com/input-output-hk/cardano-init) scaffold (`--contracts-library`, Aiken + MeshJS + Yaci DevKit).

**Pitch deck:** [`pitch/Basko-pitch.pdf`](pitch/Basko-pitch.pdf) (source: `pitch/deck.html`).

## Team

- **IMPRINT** ([@imprint-hash](https://github.com/imprint-hash)): product, on-chain, off-chain and front end

## The problem

Saving in crypto today means choosing between trusting a company and doing everything yourself.

- **Trust a company.** It's easy, but your coins can be frozen or lost. Celsius froze about $12B of customer money in June 2022. FTX left a hole of roughly $8B.
- **Do it yourself.** You buy several coins in several places and rebalance by hand. Most people never do, and they sell in panics or chase pumps.
- **On-chain index funds** remove the company, but they trust a price feed to rebalance. Indexed Finance lost $16M in October 2021 when an attacker pushed the prices its rebalancing read.

## What Basko does

| Promise | How the contract enforces it |
|---|---|
| **Nobody can freeze it** | You join or leave **in kind**: you put in, or take back, your exact share of every coin. Leaving never reads the rules, so not even a pause can trap you. |
| **Nobody can trick it** | There is **no price feed**. The basket rebalances through slow Dutch auctions, each capped at 5% of a coin (holders voted it down from 10%) and floored at 10% below the last real trade. Traders compete to fill them. |
| **Holders decide the rules** | The rules (target mix, auction caps, rebalancer key, joins paused) are a Settings value, and **only a winning BASKO holder vote can propose a change**. Holders stake BASKO in IOG's **DAO** contracts and vote yes or no. Basko Settings' only proposer is a small `basko_governor` script that agrees only in the transaction that closes a winning poll, and each ballot option is a script locked to the exact new rules. The change then waits in public, so anyone who disagrees can leave first. |
| **The ADA earns** | The basket address uses the script as both payment and **stake** credential. Its ADA is delegated to a pool, and rewards can only be withdrawn back into the basket. |

### Try to rob it

The web app's **"Try to rob Basko"** lab builds real transactions against the live basket and runs the validator on them in your browser, with no wallet needed. Every attack is refused, and a fair control move passes, which shows the refusals are real.

| Attack | Refused because |
|---|---|
| Leave with 10 BASKO, take a double share | withdrawals are capped at your share of the supply |
| A stranger opens an auction | only the rebalancer key in the rules may |
| **Indexed Finance replay**: sell tBTC at half its price | auction floors can't go below 10% under the last trade |
| Auction half the basket's tBTC at once | one auction may sell at most 5% of a coin (set by holder vote) |
| "Compound rewards" while taking 10 tUSD out | compounding may only add rewards |
| Fill an auction paying 1 lovelace | fills pay the current auction price |
| *Control: an honest 1% auction* | *allowed* |

## Business model

- A yearly fee of about **0.5%**, shared with the **wallets and apps** that add a "Baskets" tab (the main channel: they offer index funds without holding customer money) and with **recipe creators** who design baskets.
- With 40% in ADA earning roughly 2.5% a year, staking adds about 1% a year to the whole basket, which is more than the fee. The basket roughly pays for itself.
- Further users: DAO and project treasuries that want to diversify without trusting one signer, and people paid in crypto who drop part of each payment into a balanced basket.

## Deployed on Preprod

The live basket is **governed**: its rules change only through a BASKO holder vote.

| What | Value |
|---|---|
| Basko validator (mint + spend + withdraw + publish), policy ID / script hash | `2ebfe848ec84d1e72e4b14db9a0cad8270c931607b0d5ef7063c9121` |
| Basket address (script payment + script stake) | `addr_test1xqhtl6zgajzdreewfv2dhxsv4kp8pjf3vpas6hhhqc7fzgfwhl5y3myy68njujc5mwdqetvzwrynzcrmp400wp3ujyss42v427` |
| Basket reward address | `stake_test17qhtl6zgajzdreewfv2dhxsv4kp8pjf3vpas6hhhqc7fzgg594t46` |
| Share token | `2ebfe848ec84d1e72e4b14db9a0cad8270c931607b0d5ef7063c9121` + `BASKO` |
| Basko Settings (contracts-library) policy ID | `47d31a2e456d315e8378d3d1a929e8c7a54dfb1c7caba0db4e544701` |
| Basko Settings address | `addr_test1wpraxx3wg4knzh5r0rfar2ffarr62n0mr372hgxmfe2ywqgh9wk3v` |
| `basko_governor` script hash (Basko Settings' only proposer) | `cd16f627a3e54c9208b5817479ec8a5881b9fc32d9c019427af164b3` |
| DAO Settings (frozen) policy ID / address | `091ef39d67d3ed454b5767885f7fc815bf3d1223714ae3d2ec97f8cb` / `addr_test1wqy3auuavlf7632t2ancshmleq2m70gjydc54c7jajtl3jc629cj2` |
| DAO stake validator / address | `9b4c3b5915df962f983bc69ef66074abab3683d6ea9fed113c7d7f99` / `addr_test1wzd5cw6ezh0evtuc80rfaanqwj46kd5r6m4flmg3837hlxggysa46` |
| DAO proposal validator / address | `fc2c8966be07778f081b2a0154eb7df81a69835c56f76a91942f72b5` / `addr_test1wr7zeztxhcrh0rcgrv4qz48t0hup56vrt3t0w653jshh9dgdcdfju` |
| DAO vote validator / address | `eb25ef4b5533f9ff4d5260428b918bf9f735900765e3f101a2be719a` / `addr_test1wr4jtm6t25elnl6d2fsy9zu330ulwdvsqaj78ugp52l8rxse9gu9k` |
| Test coins tBTC / tUSD (open test policy) | `d441227553a0f1a965fee7d60a0f724b368dd1bddbc208730fccebcf` |
| Staking pool | `pool1wn6a6f23ctq06udwhw27ravdpd6zcr7jlut3yez0wzdackz3222` |

Transactions (Preprod), including a real holder vote that cut the auction cap from 10% to 5% (600 yes, 200 no):

| Step | Tx |
|---|---|
| Launch the rules in IOG's Settings contract (only a holder vote may propose) | [`c86f7d62…`](https://preprod.cardanoscan.io/transaction/c86f7d62d5d2346a2d7c7352553050fee2a6f703568d3074b1bcdc658d878c2b) |
| Create Basko Starter (40/30/30, 1,000 BASKO) | [`0022cb25…`](https://preprod.cardanoscan.io/transaction/0022cb256f280a6267173b161ba9fca1853b343811fc5fd32e7c8556d779a8a2) |
| Launch the DAO's frozen config (IOG's DAO contracts) | [`954d9d71…`](https://preprod.cardanoscan.io/transaction/954d9d71708a930cf6552dd11fb88c7b5db663cb9ca6ccd8e05123c3d0bb0d6f) |
| Holders stake BASKO to vote: 600 and 200 | [`a5a7e600…`](https://preprod.cardanoscan.io/transaction/a5a7e60032425b58e314e78acc7134af598d8b6b4350cb6edfce41a01b9efce0) |
| Proposal: cap auctions at 5% of a coin | [`cdc61d3b…`](https://preprod.cardanoscan.io/transaction/cdc61d3bddf22b29e87e7870f9ef1614b05f91cc22775cf6fdd86abe0a3ae593) |
| Vote yes (600 BASKO) | [`e9cbf52f…`](https://preprod.cardanoscan.io/transaction/e9cbf52f207519096116e618ad00e1eb0c52339d6bd2a3439b0973f7655244fc) |
| Vote no (200 BASKO) | [`df17c509…`](https://preprod.cardanoscan.io/transaction/df17c5094e2adcf9031d7325b507e2b20b0de6be0d9a5dba7dde552b4f4023b7) |
| Votes counted | [`901494e1…`](https://preprod.cardanoscan.io/transaction/901494e18f605ce885cd515b8e08436bc4788e129d76ddfbdacb153df622ef4b) |
| Yes wins: the same tx proposes the new rule | [`feda7252…`](https://preprod.cardanoscan.io/transaction/feda725202e14b843ef33f52efe6d1fb18df5a4ca87d7a8de0b75f180ec6933b) |
| After the public wait, the rule applies | [`4616ef68…`](https://preprod.cardanoscan.io/transaction/4616ef68beff6de3fe9563a5dd84404293109f47e399af5a443fe7410df71308) |
| Stake the basket's ADA with a pool | [`2935b4ed…`](https://preprod.cardanoscan.io/transaction/2935b4edd291f4b9aa22324e8b17f2c6948d07a3e266f2eb684e37a8cb64e46a) |
| Join: +100 BASKO, paid in kind | [`2226c4ab…`](https://preprod.cardanoscan.io/transaction/2226c4ab2fe622c9e0eaa49a4c6821373e07ddd723d3eb11396d3842a12fccb6) |
| Leave: −50 BASKO, fair slice of every coin back | [`ee95b0b1…`](https://preprod.cardanoscan.io/transaction/ee95b0b1aec63af75bba81ff50ca44bfd8bf8a67f3754477c5332671bf4b4574) |
| Rebalancer opens a 5%-capped auction | [`8b1a2bc6…`](https://preprod.cardanoscan.io/transaction/8b1a2bc69c97d6e7365756f72ade7a0a80812395b41fb0027c001d5622e92f83) |
| Trader fills it | [`66cfccbe…`](https://preprod.cardanoscan.io/transaction/66cfccbed0d5487bb4e06ad686f3c2c795481fe51f6e57dd1f7881c02b0f7e17) |

An earlier, key-governed basket (policy `7d3d61746eabdc4d26445e2550233692aa670ad8fb71eea7c30e1b9b`) stays on chain as history; its deployment is in [`off-chain/basko.preprod-v2.json`](off-chain/basko.preprod-v2.json).

The full deployment is in [`off-chain/basko.json`](off-chain/basko.json) and [`web/public/deployment.json`](web/public/deployment.json).

## Run it

Needs Node 22+, [`just`](https://just.systems), [Aiken](https://aiken-lang.org) v1.1.24 and, for the devnet test, [Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`).

```bash
cp .env.example .env   # network settings (Preprod); `just dev` fills in devnet endpoints
just build      # Aiken blueprint, then the MeshJS library
just test       # Aiken tests, off-chain unit tests, then a throwaway Yaci devnet
                # running the whole Basko lifecycle and a whole holder vote end to end
just frontend   # the web app on Preprod at http://localhost:5173
```

The front end reads Preprod through the free public **Koios** API, with no key needed. To use your own **Blockfrost** key instead, copy `web/.env.example` to `web/.env` and set `VITE_BLOCKFROST_PROJECT_ID` (or `VITE_BLOCKFROST_URL`). In the app, connect a Preprod wallet (Lace, Eternl), press **Get test tBTC + tUSD**, then **Join**.

Command line (off-chain, with a funded `MNEMONIC` in `off-chain/.env.local`; see `off-chain/.env.example`):

```bash
cd off-chain
npx tsx src/cli.ts governed-setup 120000  # Settings (proposer: the vote governor), basket, DAO
npx tsx src/cli.ts vote 500            # a whole holder vote: cap auctions at 5% of a coin
npx tsx src/cli.ts join 100000000      # 100 BASKO (6 decimals)
npx tsx src/cli.ts leave 50000000
npx tsx src/cli.ts delegate <poolId>
npx tsx src/cli.ts auction tbtc 12000  # rebalancer
npx tsx src/cli.ts take 12000
npx tsx src/cli.ts attack all          # the robbery lab
npx tsx src/cli.ts status
```

Set `USE_KOIOS=1 CARDANO_NETWORK=preprod` to use Koios, or `BLOCKFROST_URL` / `BLOCKFROST_PROJECT_ID` for Blockfrost.

## How it's built

```
devx-defi/
├── on-chain/      Aiken: validators/basko.ak (one multi-purpose validator), lib/basko/{types,rules}.ak,
│                  lib/protocol_settings.ak (reads the Settings value),
│                  validators/governance.ak (basko_governor, basko_vote_option); 29 tests
├── off-chain/     MeshJS v2: basko.ts (transaction builders + pure mirrors of the contract maths),
│                  settings.ts (contracts-library Settings: launch, propose, apply), lab.ts (attacks),
│                  governance.ts + vote-flow.ts (contracts-library DAO: stake, propose, vote, tally,
│                  close), cli.ts; unit tests + two Yaci devnet end-to-end tests (basket, vote)
├── web/           Vite app: live basket, rules, wallet join/leave, test-coin faucet, attack lab
├── devnet/        Yaci DevKit: throwaway local chain for `just test`
├── blueprint/     CIP-57 blueprint (built from on-chain)
└── spec/          protocol specification (spec/basko.md)
```

Golden rules from cardano-init are kept: the blueprint is the only on-chain → off-chain contract, `.env` is the connection seam, and each component builds and tests on its own.

## Roadmap

- Voting from the web app (today the vote runs from the command line).
- An optional AI rebalancer that writes its reason on chain and can't loosen its own limits.
- Real assets on mainnet (wrapped BTC, a Cardano stablecoin), more baskets, partner fee splits.
- Optional, holder-approved lending of the dollar slice through an audited lender.

## Status

Test network only. **Unaudited.** contracts-library is pre-release.
