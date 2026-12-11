//// Test fixtures for Basko.

use aiken/interval
use basko/types.{
  AssetId, BasketDatum, Mark, Params, ProtocolSettings, reserve_lovelace,
  share_token, state_token,
}
use cardano/address.{Address, Inline, Script}
use cardano/assets.{Assets, add, from_asset, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types

pub const own =
  #"00000000000000000000000000000000000000000000000000000000"

pub const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_token_name = "settings"

/// A stand-in Bitcoin token.
pub const btc_policy =
  #"22222222222222222222222222222222222222222222222222222222"

/// A stand-in dollar token.
pub const usd_policy =
  #"33333333333333333333333333333333333333333333333333333333"

pub const rebalancer =
  #"44444444444444444444444444444444444444444444444444444444"

pub const thief =
  #"55555555555555555555555555555555555555555555555555555555"

pub const ada = AssetId { policy: "", name: "" }

pub const btc = AssetId { policy: btc_policy, name: "tBTC" }

pub const usd = AssetId { policy: usd_policy, name: "tUSD" }

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn basket_address() -> Address {
  Address {
    payment_credential: Script(own),
    stake_credential: Some(Inline(Script(own))),
  }
}

pub fn params(join_paused: Bool) -> Params {
  Params {
    join_paused,
    rebalancer,
    max_tranche_bps: 1000,
    max_step_bps: 1000,
    cooldown_ms: 3_600_000,
    min_duration_ms: 600_000,
    target: [Pair(ada, 4000), Pair(btc, 3000), Pair(usd, 3000)],
  }
}

/// Marks: 1 tBTC unit = 2 lovelace, 1 tUSD unit = 3 lovelace.
pub fn marks() -> List<Mark> {
  [
    Mark { asset: btc, lovelace: 2, units: 1 },
    Mark { asset: usd, lovelace: 3, units: 1 },
  ]
}

pub fn datum(supply: Int) -> BasketDatum {
  BasketDatum { supply, marks: marks(), auction: None, last_auction_at: 0 }
}

/// Basket value: shareholder lovelace + reserve, tBTC, tUSD and the state NFT.
pub fn basket_value(lovelace: Int, btc_q: Int, usd_q: Int) -> Assets {
  from_lovelace(lovelace + reserve_lovelace)
    |> add(btc_policy, "tBTC", btc_q)
    |> add(usd_policy, "tUSD", usd_q)
    |> add(own, state_token, 1)
}

pub fn basket_output(value: Assets, d: BasketDatum) -> Output {
  Output {
    address: basket_address(),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

pub fn basket_input(value: Assets, d: BasketDatum) -> Input {
  Input { output_reference: out_ref(0), output: basket_output(value, d) }
}

pub fn wallet_input(index: Int) -> Input {
  Input {
    output_reference: out_ref(index),
    output: Output {
      address: address.from_verification_key(thief),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// The Settings UTxO as a reference input.
pub fn settings_input(p: Params) -> Input {
  let current: Data = ProtocolSettings { params: p }
  Input {
    output_reference: out_ref(9),
    output: Output {
      address: address.from_script(settings_policy),
      value: from_lovelace(2_000_000)
        |> add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

/// A transaction spending the basket into `out`, minting `shares`, at `now`.
pub fn basket_tx(
  input: Input,
  out: Output,
  shares: Int,
  now: Int,
  p: Params,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input],
    reference_inputs: [settings_input(p)],
    outputs: [out],
    mint: if shares == 0 {
      zero
    } else {
      from_asset(own, share_token, shares)
    },
    validity_range: interval.after(now),
    extra_signatories: signers,
  }
}
