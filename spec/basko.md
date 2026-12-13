# Basko protocol

## Overview

Basko is a basket of Cardano assets held in **one script UTxO**, with a share
token (**BASKO**) that represents a proportional claim on everything inside.

- Holders **join** and **leave in kind**: they deposit, or withdraw, a slice of
  every asset in proportion to the shares minted or burned. No price is needed.
- A **rebalancer** moves the basket toward its target mix only through capped
  **Dutch auctions**. Anyone may fill an auction at its current price.
- The basket's ADA is **staked**: the basket address has the script as its
  stake credential, and rewards may only be withdrawn back into the basket.
- The basket's **rules** are the value of a contracts-library **Settings**
  instance (beta). Changing them takes a proposal and a waiting period
  (`apply_delay`), so holders can leave before a change applies.

The validator never reads a price feed.

## Actors

| Actor | Role |
|---|---|
| Holder | Joins (mints BASKO by depositing in kind) and leaves (burns BASKO and withdraws in kind). |
| Rebalancer | The key named in the rules. Opens auctions and chooses the stake pool. Cannot move value out. |
| Filler | Anyone. Fills part of an open auction at the current rate. |
| BASKO holders | Stake BASKO in contracts-library DAO positions and vote. A winning "yes" is the only way to propose a rule change. |
| Apply key | Applies a voted change after `apply_delay`. Cannot propose, so cannot choose what changes. |

## Assets

- **State NFT**: `policy = basko script hash`, name `"state"`, quantity 1. Minted
  once at creation and always kept in the basket UTxO. It identifies the
  basket.
- **BASKO**: `policy = basko script hash`, name `"BASKO"`. Minted on join and at
  creation, burned on leave. Six decimals by convention.
- **Basket assets**: lovelace plus any native tokens the basket was created
  with. On Preprod: tBTC and tUSD, test stand-ins under an open native policy
  (`all []`, so anyone may mint them; test networks only).
- **Settings NFT**: from contracts-library, held at the Settings address next to
  the rules datum.

## Validator `basko`

One multi-purpose Plutus V3 validator (`on-chain/validators/basko.ak`).

**Parameters:** `seed: OutputReference` (a one-shot UTxO, so each basket has its
own script hash), `settings_policy: PolicyId`, `settings_token_name: AssetName`.

**Basket address:** `Script(own)` payment credential and `Inline(Script(own))`
stake credential.

**Reserve:** 2 ADA (`reserve_lovelace`) stays in the basket and is not counted
as a holding.

### Datum `BasketDatum`

| Field | Meaning |
|---|---|
| `supply: Int` | BASKO in circulation. |
| `marks: List<Mark>` | Last traded price per non-ADA asset, as `lovelace / units`. Updated only by auction fills. |
| `auction: Option<Auction>` | The open auction, if any. |
| `last_auction_at: Int` | End time (POSIX ms) of the last auction opened. |

`Auction { sell, buy, remaining, start_rate, end_rate, start_time, end_time }`:
one side is lovelace. The rate (units of `buy` per unit of `sell`) falls
linearly from `start_rate` to `end_rate` over the window.

### Rules (the Settings value) `ProtocolSettings { params: Params }`

| Field | Meaning |
|---|---|
| `join_paused: Bool` | Joins refused while `True`. Leaves are never affected. |
| `rebalancer: VerificationKeyHash` | The only key that may open auctions and delegate. |
| `max_tranche_bps: Int` | Most of one asset an auction may sell (1000 = 10%). |
| `max_step_bps: Int` | Lowest end price, below the last traded price (1000 = 10%). |
| `cooldown_ms: Int` | Minimum time between one auction's end and the next opening. |
| `min_duration_ms: Int` | Shortest auction. |
| `target: Pairs<AssetId, Int>` | The target mix in basis points (display and rebalancer guidance). |

### Mint purpose (`MintAction`)

- `Create { out_ix }`: the seed is spent. Mints exactly `{state: 1, BASKO: n > 0}`.
  Output `out_ix` is at the basket address with the state NFT, an inline datum
  with `supply == n`, `auction == None`, and at least the reserve.
- `Shares`: allowed only when the basket UTxO (holding the state NFT) is spent
  in the same transaction. The spend rules below decide the amount.

### Spend purpose (`BasketAction`)

The spent input must hold the state NFT. `reward` = this script's withdrawal in
the transaction (0 if none). `minted` = BASKO minted (negative when burned); no
other token of this policy may be minted. The continuing output must be at the
same address, hold the state NFT, carry an inline datum, and have no reference
script.

| Redeemer | Rules |
|---|---|
| `Join { out_ix }` | Reads the rules: `!join_paused`. `minted > 0`. For every basket asset, deposit ≥ ⌈held × minted / supply⌉. No new assets. New `supply = supply + minted`, other fields unchanged. |
| `Leave { out_ix }` | **Never reads the rules.** `minted < 0`. For every asset, withdrawal ≤ ⌊held × burned / supply⌋. New `supply = supply + minted`. |
| `OpenAuction { out_ix, auction }` | Reads the rules. `minted == 0`. Signed by `rebalancer`. No live auction. `now ≥ last_auction_at + cooldown_ms`. `start_time ≥ now`. `sell ≠ buy`, one side lovelace, `0 < remaining`, `remaining × 10000 ≤ held(sell) × max_tranche_bps`, positive rates, `start_rate ≥ end_rate ≥ fair × (10000 − max_step_bps) / 10000` where `fair` comes from `marks`, duration ≥ `min_duration_ms`. Nothing leaves. Datum gains the auction, `last_auction_at = end_time`. |
| `Take { out_ix, amount }` | `start_time ≤ now ≤ end_time`, `0 < amount ≤ remaining`. Sell side decreases by at most `amount`, buy side increases by at least `⌈amount × rate(now)⌉`. Every other asset is kept, and no new assets except `buy`. Datum: `remaining −= amount` (auction cleared at 0), the non-ADA mark becomes the price paid. |
| `Compound { out_ix }` | Nothing leaves, counting the reward: the basket gains at least `reward` lovelace. Datum unchanged. |

`now` is the lower bound of the transaction's validity range.

### Withdraw purpose

Allowed only when the basket UTxO is spent in the same transaction, so rewards
always land in the basket (through `Compound`, or any spend that keeps the
"nothing leaves" rule).

### Publish purpose

`RegisterCredential` is always allowed. `DelegateCredential` and
`RegisterAndDelegateCredential` require the rebalancer's signature. Everything
else (deregistration and so on) fails.

## Transactions

| Transaction | Inputs | Outputs | Mint | Other |
|---|---|---|---|---|
| Launch rules | wallet seed | Settings UTxO (NFT + rules) | Settings NFT | contracts-library `launchParts` |
| Create | basket seed (wallet) | basket UTxO | state + BASKO | |
| Join | basket UTxO, wallet | basket UTxO (+ deposit), wallet (+ BASKO) | +BASKO | Settings as reference input |
| Leave | basket UTxO, wallet (BASKO) | basket UTxO (− payout), wallet | −BASKO | no Settings needed |
| Open auction | basket UTxO | basket UTxO | | Settings reference, rebalancer signs, validity from `start_time` |
| Take | basket UTxO, filler | basket UTxO, filler | | validity inside the auction window |
| Compound | basket UTxO | basket UTxO (+ reward) | | withdrawal of `reward` |
| Delegate | | | | stake registration + delegation, rebalancer signs |
| Change rules | proposal UTxO, Settings UTxO | Settings UTxO (new rules pending) | −proposal NFT | DAO `EndProposal` + Settings `Propose` in one tx: withdraw-0 of the winning option and of `basko_governor`; DAO Settings as reference input. Apply after `apply_delay` |

## Invariants

1. **Exactly one basket UTxO** holds the state NFT; the NFT never leaves it.
2. **No dilution:** the value per share never falls on join or leave (rounding
   always favours the basket).
3. **No exit without burning:** value leaves the basket only on `Leave`
   (proportional to BASKO burned) or `Take` (paid for at the auction rate).
4. **Leaving can't be blocked** by the rules: `Leave` does not read Settings.
5. **Bounded rebalancing:** one auction sells at most `max_tranche_bps` of an
   asset, at no less than `max_step_bps` under the last traded price, and
   auctions are spaced by `cooldown_ms`.
6. **No price oracle:** prices come only from fills of the basket's own
   auctions.
7. **Rewards stay in:** the basket's staking rewards can only be withdrawn into
   the basket.
8. **Visible rule changes:** a new rules value applies only after
   `apply_delay` from its proposal.
9. **Holders decide:** a rules value can only be proposed in the transaction
   that closes a DAO poll whose winning option is that exact value. A "no"
   win (or no winner) leaves Settings untouched.

## Governance: validators `basko_governor` and `basko_vote_option`

Built on the contracts-library DAO (stake positions, proposals, votes) and
Settings. See `on-chain/validators/governance.ak`.

- **Basko Settings** is launched with `propose_auth = Script(basko_governor)`
  and `apply_auth = Key(apply key)`.
- **DAO Settings** (a second Settings instance) holds `DaoSettings`:
  thresholds, phase lengths and the DAO stake / proposal / vote validator
  hashes. Its `propose_auth` is the native script `any []`, which nobody can
  satisfy, so the DAO's config is frozen and no one can swap in a fake
  proposal validator.
- **`basko_governor(dao_settings_policy, name)`**, withdraw: reads `DaoSettings`
  from the DAO Settings reference input; requires exactly one input at the
  proposal validator holding its NFT, spent with `EndProposal { winner:
  Some(h) }`, and a withdrawal from `Script(h)` in the same transaction.
  Publish: registration only.
- **`basko_vote_option(proposal_policy, settings_policy, name, new_rules)`**,
  withdraw: `am_i_the_winner` (the library's check that this script is the
  declared winner of the one proposal being closed) and
  - `Some(rules)` ("yes"): the one output holding the Settings NFT has
    `next == Some(rules)`;
  - `None` ("no"): no input holds the Settings NFT.
  Publish: registration only.
- A poll's `results` are `[yes, no]` option hashes, so the rules on the ballot
  are fixed when the proposal is created.
- Lifecycle: open position → create proposal (the creator's stake backs the
  draft; the creator cannot vote on its own proposal) → accept → vote (before
  `voting_end`) → end voting → tally (before `tally_end`) → close + propose →
  apply after `apply_delay`.

## Known limits

- The first marks are set by the creator at creation; the first auctions'
  floors depend on them. A bad initial mark can only be corrected through
  auctions, one capped step at a time.
- One basket UTxO means one transaction per block touching it (contention).
  Batching is future work.
- The rebalancer key is trusted for timing and direction (not for value: it
  can't move funds out). Holders can replace it by vote.
- The apply key can delay applying a voted change, or close Settings (which
  stops joins and auctions but never leaving, see invariant 4). It cannot
  choose rules.
- Voters should check that each ballot option is a `basko_vote_option` for the
  rules described; the governor accepts any winning effect of this DAO.
- Unaudited.
