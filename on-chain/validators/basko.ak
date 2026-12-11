use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use basko/rules.{
  auction_ok, held, join_ok, leave_ok, no_new_assets, nothing_leaves, price_for,
  update_marks,
}
use basko/types.{
  Auction, BasketAction, BasketDatum, Compound, Create, Join, Leave,
  MintAction, OpenAuction, Shares, Take, reserve_lovelace, share_token,
  state_token,
}
use cardano/address.{Address, Credential, Inline, Script}
use cardano/assets.{AssetName, PolicyId, quantity_of, tokens}
use cardano/certificate.{
  Certificate, DelegateCredential, RegisterAndDelegateCredential,
  RegisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use helpers.{
  basket_input, basket_output, basket_tx, basket_value, btc, datum, out_ref,
  params, rebalancer, thief,
}
use protocol_settings

// Basko: a basket of Cardano assets held in one script UTxO.
//
// One multi-purpose validator plays four roles under the same script hash:
// - mint:     the state NFT (once, at creation) and the BASKO share token
// - spend:    the basket UTxO (join, leave, auctions, compounding)
// - withdraw: the basket's own staking rewards, which must flow back in
// - publish:  delegating the basket's stake to a pool (rebalancer only)
//
// The basket address is `Script(own)` for payment AND stake, so the ADA inside
// keeps earning staking rewards while it sits in the basket.
//
// The contract never reads a price feed. Joins and leaves are proportional, in
// kind. Rebalancing happens only through capped falling-price auctions whose
// floor is tied to the last price the market actually paid.

/// The basket's staking rewards withdrawn in this transaction (0 if none).
fn own_reward(tx: Transaction, own: PolicyId) -> Int {
  pairs.get_first(tx.withdrawals, Script(own)) |> fn(r) {
    when r is {
      Some(x) -> x
      None -> 0
    }
  }
}

fn now(tx: Transaction) -> Int {
  expect Finite(t) = tx.validity_range.lower_bound.bound_type
  t
}

/// The continuing basket output: same address, still holds the state NFT, no
/// reference script, inline datum.
fn continuing(
  tx: Transaction,
  out_ix: Int,
  own_address: Address,
  own: PolicyId,
) -> (Output, BasketDatum) {
  expect Some(out) = list.at(tx.outputs, out_ix)
  expect Output {
    address,
    value,
    datum: InlineDatum(raw),
    reference_script: None,
  } = out
  expect address == own_address
  expect quantity_of(value, own, state_token) == 1
  expect datum: BasketDatum = raw
  (out, datum)
}

/// Net shares minted (positive) or burned (negative) in this transaction.
/// Fails if anything other than the share token is minted under our policy.
fn shares_minted(tx: Transaction, own: PolicyId) -> Int {
  when tokens(tx.mint, own) |> dict.to_pairs is {
    [] -> 0
    [Pair(name, q)] -> {
      expect name == share_token
      q
    }
    _ -> fail @"only BASKO shares may be minted here"
  }
}

validator basko(
  seed: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: MintAction, own: PolicyId, tx: Transaction) {
    when redeemer is {
      // One-shot creation: spends `seed`, mints the state NFT and the first
      // shares, and sends the NFT to the basket address with a valid datum.
      Create { out_ix } -> {
        expect Some(_) = find_input(tx.inputs, seed)
        let minted = tokens(tx.mint, own)
        expect Some(1) = dict.get(minted, state_token)
        expect Some(supply) = dict.get(minted, share_token)
        expect dict.size(minted) == 2
        let own_address =
          Address {
            payment_credential: Script(own),
            stake_credential: Some(Inline(Script(own))),
          }
        let (out, datum) = continuing(tx, out_ix, own_address, own)
        and {
          supply > 0,
          datum.supply == supply,
          datum.auction == None,
          quantity_of(out.value, "", "") >= reserve_lovelace,
        }
      }
      // Share mint / burn: the basket state UTxO must be spent in the same
      // transaction; its spend rules check the amounts.
      Shares ->
        list.any(
          tx.inputs,
          fn(i) { quantity_of(i.output.value, own, state_token) == 1 },
        )
    }
  }

  spend(
    datum: Option<BasketDatum>,
    redeemer: BasketAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(Input { output: own_out, .. }) = find_input(tx.inputs, own_ref)
    expect Script(own) = own_out.address.payment_credential
    // Only the real basket UTxO (with the state NFT) can be spent.
    expect quantity_of(own_out.value, own, state_token) == 1
    expect Some(d) = datum
    let reward = own_reward(tx, own)
    let minted = shares_minted(tx, own)

    when redeemer is {
      Join { out_ix } -> {
        let params = protocol_settings.read(tx, settings_policy, settings_token_name)
        let (out, nd) = continuing(tx, out_ix, own_out.address, own)
        and {
          !params.join_paused,
          join_ok(own_out.value, reward, out.value, own, d.supply, minted),
          nd == BasketDatum { ..d, supply: d.supply + minted },
        }
      }

      // Leaving never reads settings: nobody can pause or block an exit.
      Leave { out_ix } -> {
        let (out, nd) = continuing(tx, out_ix, own_out.address, own)
        and {
          leave_ok(own_out.value, reward, out.value, own, d.supply, -minted),
          nd == BasketDatum { ..d, supply: d.supply + minted },
        }
      }

      OpenAuction { out_ix, auction } -> {
        let params = protocol_settings.read(tx, settings_policy, settings_token_name)
        let (out, nd) = continuing(tx, out_ix, own_out.address, own)
        let t = now(tx)
        let no_live_auction =
          when d.auction is {
            None -> True
            Some(a) -> t > a.end_time
          }
        and {
          minted == 0,
          list.has(tx.extra_signatories, params.rebalancer),
          no_live_auction,
          t >= d.last_auction_at + params.cooldown_ms,
          auction.start_time >= t,
          auction_ok(
            auction,
            d.marks,
            held(own_out.value, auction.sell, reward),
            params.max_tranche_bps,
            params.max_step_bps,
            params.min_duration_ms,
          ),
          nothing_leaves(own_out.value, reward, out.value, own),
          nd == BasketDatum {
            ..d,
            auction: Some(auction),
            last_auction_at: auction.end_time,
          },
        }
      }

      // Anyone fills part of the open auction at the current rate.
      Take { out_ix, amount } -> {
        expect Some(a) = d.auction
        let (out, nd) = continuing(tx, out_ix, own_out.address, own)
        let t = now(tx)
        let paid = price_for(a, t, amount)
        let in_assets = rules.basket_assets(own_out.value, own)
        let others_kept =
          list.all(
            in_assets,
            fn(x) {
              if x == a.sell || x == a.buy {
                True
              } else {
                held(out.value, x, 0) >= held(own_out.value, x, reward)
              }
            },
          )
        let remaining = a.remaining - amount
        let next_auction =
          if remaining == 0 {
            None
          } else {
            Some(Auction { ..a, remaining: remaining })
          }
        and {
          minted == 0,
          t >= a.start_time,
          t <= a.end_time,
          amount > 0,
          remaining >= 0,
          held(out.value, a.sell, 0) >= held(own_out.value, a.sell, reward) - amount,
          held(out.value, a.buy, 0) >= held(own_out.value, a.buy, reward) + paid,
          others_kept,
          no_new_assets(in_assets, out.value, own, Some(a.buy)),
          nd == BasketDatum {
            ..d,
            auction: next_auction,
            marks: update_marks(d.marks, a, amount, paid),
          },
        }
      }

      // Anyone may fold the basket's staking rewards back into the basket.
      Compound { out_ix } -> {
        let (out, nd) = continuing(tx, out_ix, own_out.address, own)
        and {
          minted == 0,
          nothing_leaves(own_out.value, reward, out.value, own),
          nd == d,
        }
      }
    }
  }

  // Rewards can only be withdrawn while the basket UTxO is spent, and every
  // spend path counts withdrawn rewards as basket value, so they always flow
  // back into the basket.
  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Script(own) = account
    list.any(tx.inputs, fn(i) { quantity_of(i.output.value, own, state_token) == 1 })
  }

  // Registering / delegating the basket's stake: only the rebalancer (from
  // Settings). Deregistering is not allowed.
  publish(_redeemer: Data, certificate: Certificate, tx: Transaction) {
    let params = protocol_settings.read(tx, settings_policy, settings_token_name)
    let signed = list.has(tx.extra_signatories, params.rebalancer)
    when certificate is {
      RegisterCredential { .. } -> True
      DelegateCredential { .. } -> signed
      RegisterAndDelegateCredential { .. } -> signed
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// Basket: 1000 lovelace, 500 tBTC, 300 tUSD for 100 shares.
// Marks: 1 tBTC = 2 lovelace, 1 tUSD = 3 lovelace.


fn run(d: BasketDatum, r: BasketAction, tx: Transaction) -> Bool {
  basko.spend(
    out_ref(7),
    helpers.settings_policy,
    helpers.settings_token_name,
    Some(d),
    r,
    out_ref(0),
    tx,
  )
}

fn start() -> Input {
  basket_input(basket_value(1000, 500, 300), datum(100))
}

// ---- join ----

test join_in_proportion() {
  let out = basket_output(basket_value(1100, 550, 330), datum(110))
  run(datum(100), Join(0), basket_tx(start(), out, 10, 0, params(False), []))
}

test join_underpaying_one_asset_fails() fail {
  let out = basket_output(basket_value(1100, 549, 330), datum(110))
  run(datum(100), Join(0), basket_tx(start(), out, 10, 0, params(False), []))
}

test join_when_paused_fails() fail {
  let out = basket_output(basket_value(1100, 550, 330), datum(110))
  run(datum(100), Join(0), basket_tx(start(), out, 10, 0, params(True), []))
}

test join_with_wrong_supply_in_datum_fails() fail {
  let out = basket_output(basket_value(1100, 550, 330), datum(120))
  run(datum(100), Join(0), basket_tx(start(), out, 10, 0, params(False), []))
}

// ---- leave ----

test leave_takes_fair_share() {
  let out = basket_output(basket_value(900, 450, 270), datum(90))
  run(datum(100), Leave(0), basket_tx(start(), out, -10, 0, params(False), []))
}

test leave_works_without_settings_even_if_paused() {
  let out = basket_output(basket_value(900, 450, 270), datum(90))
  let tx =
    Transaction { ..basket_tx(start(), out, -10, 0, params(True), []), reference_inputs: [] }
  run(datum(100), Leave(0), tx)
}

test leave_taking_too_much_fails() fail {
  let out = basket_output(basket_value(900, 449, 270), datum(90))
  run(datum(100), Leave(0), basket_tx(start(), out, -10, 0, params(False), []))
}

// ---- auctions ----

fn sell_btc(remaining: Int, end_num: Int) -> Auction {
  Auction {
    sell: btc,
    buy: helpers.ada,
    remaining,
    start_rate: types.Rate { num: 3, den: 1 },
    end_rate: types.Rate { num: end_num, den: 10 },
    start_time: 4_000_000,
    end_time: 4_600_000,
  }
}

fn open(a: Auction, signer: ByteArray) -> Bool {
  let out =
    basket_output(
      basket_value(1000, 500, 300),
      BasketDatum { ..datum(100), auction: Some(a), last_auction_at: a.end_time },
    )
  run(
    datum(100),
    OpenAuction(0, a),
    basket_tx(start(), out, 0, 4_000_000, params(False), [signer]),
  )
}

test rebalancer_opens_capped_auction() {
  open(sell_btc(50, 18), rebalancer)
}

test stranger_cannot_open_auction() fail {
  open(sell_btc(50, 18), thief)
}

test auction_floor_below_limit_fails() fail {
  open(sell_btc(50, 17), rebalancer)
}

test auction_tranche_too_big_fails() fail {
  open(sell_btc(51, 18), rebalancer)
}

fn take(paid: Int, now: Int) -> Bool {
  let a = sell_btc(50, 18)
  let d = BasketDatum { ..datum(100), auction: Some(a), last_auction_at: a.end_time }
  let input = basket_input(basket_value(1000, 500, 300), d)
  let out =
    basket_output(
      basket_value(1000 + paid, 450, 300),
      BasketDatum {
        ..d,
        auction: None,
        marks: rules.update_marks(d.marks, a, 50, paid),
      },
    )
  run(d, Take(0, 50), basket_tx(input, out, 0, now, params(False), []))
}

// Halfway through, the rate is (3 + 1.8) / 2 = 2.4 lovelace per tBTC.
test take_at_current_rate() {
  take(120, 4_300_000)
}

test take_underpaying_fails() fail {
  take(119, 4_300_000)
}

test take_before_start_fails() fail {
  take(150, 3_999_000)
}

// ---- staking rewards ----

fn compound(out_lovelace: Int) -> Bool {
  let out = basket_output(basket_value(out_lovelace, 500, 300), datum(100))
  let tx =
    Transaction {
      ..basket_tx(start(), out, 0, 0, params(False), []),
      withdrawals: [Pair(Script(helpers.own), 500)],
    }
  run(datum(100), Compound(0), tx)
}

test rewards_flow_into_basket() {
  compound(1500)
}

test rewards_cannot_be_skimmed() fail {
  compound(1499)
}

test withdraw_needs_basket_spent() fail {
  basko.withdraw(
    out_ref(7),
    helpers.settings_policy,
    helpers.settings_token_name,
    "",
    Script(helpers.own),
    placeholder,
  )
}
