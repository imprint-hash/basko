use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{
  AssetName, PolicyId, from_asset, from_lovelace, has_any_nft, merge,
  quantity_of,
}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, ScriptPurpose, Spend,
  Transaction, placeholder,
}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{
  DaoSettings, EndProposal, ProposalRedeemer, ProposalThresholds,
  ProposalTimingConfig, TallyVotes,
}
use contracts_library/dao/utils.{spend_redeemer}
use contracts_library/settings/types as settings_types
use contracts_library/settings/utils as settings_utils

// BASKO holders vote on basket rule changes with the contracts-library DAO.
//
// Two scripts join the DAO to Basko's Settings:
//
// - `basko_governor` is Basko Settings' `propose_auth`. It approves a
//   proposal only inside the transaction that closes a DAO poll with a winner,
//   and only if that winner's effect script runs in the same transaction.
//   It finds the DAO's proposal validator in the DAO's own Settings, which
//   nobody can change (its `propose_auth` is a script nobody can run).
//
// - `basko_vote_option` is one option on the ballot (one effect script per
//   option). The "yes" option is built with `Some(new_rules)`: it runs only
//   if it won and Basko Settings receives exactly `new_rules` as pending. The
//   "no" option is built with `None`: it runs only if it won and Basko
//   Settings is not touched at all.
//
// So the only way to change the rules is a winning "yes" vote, and the rules
// it proposes are fixed when the ballot is printed. The change then waits the
// Settings apply delay, during which holders can still leave.

validator basko_governor(
  dao_settings_policy: PolicyId,
  dao_settings_token_name: AssetName,
) {
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    let dao = settings_utils.get_settings_datum(
      tx,
      dao_settings_policy,
      dao_settings_token_name,
    )
    expect dao_settings: DaoSettings = dao.current
    when closing_winner(tx, dao_settings.proposal_validator) is {
      Some(winner) -> pairs.has_key(tx.withdrawals, Script(winner))
      None -> False
    }
  }

  // Registering the reward account (needed for withdraw-0) only.
  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

validator basko_vote_option(
  proposal_policy: PolicyId,
  basko_settings_policy: PolicyId,
  basko_settings_token_name: AssetName,
  new_rules: Option<Data>,
) {
  withdraw(_redeemer: Data, account: Credential, tx: Transaction) {
    expect Script(own) = account
    and {
      am_i_the_winner(proposal_policy, own, tx),
      when new_rules is {
        Some(rules) ->
          proposes(tx, basko_settings_policy, basko_settings_token_name, rules)
        None -> !touches(tx, basko_settings_policy, basko_settings_token_name)
      },
    }
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

/// The winner declared by the one proposal of `proposal_policy` this
/// transaction closes, if it closes exactly one with a winner.
fn closing_winner(
  tx: Transaction,
  proposal_policy: PolicyId,
) -> Option<ScriptHash> {
  let is_proposal = fn(input: Input) {
    has_any_nft(input.output.value, proposal_policy) && input.output.address.payment_credential == Script(
      proposal_policy,
    )
  }
  when list.filter(tx.inputs, is_proposal) is {
    [input] -> {
      expect r: ProposalRedeemer = spend_redeemer(tx, input.output_reference)
      when r is {
        EndProposal { winner } -> winner
        _ -> None
      }
    }
    _ -> None
  }
}

/// Every output holding the Settings NFT carries `rules` as the pending value.
fn proposes(
  tx: Transaction,
  policy: PolicyId,
  name: AssetName,
  rules: Data,
) -> Bool {
  let outs = list.filter(
    tx.outputs,
    fn(o) { quantity_of(o.value, policy, name) == 1 },
  )
  when outs is {
    [out] -> {
      expect InlineDatum(raw) = out.datum
      expect d: settings_types.SettingsDatum = raw
      d.next == Some(rules)
    }
    _ -> False
  }
}

/// Whether the transaction spends the Settings UTxO.
fn touches(tx: Transaction, policy: PolicyId, name: AssetName) -> Bool {
  list.any(tx.inputs, fn(i) { quantity_of(i.output.value, policy, name) == 1 })
}

// --------------------------------- TESTS --------------------------------------

const proposal_pol: PolicyId = #"0101"

const basko_pol: PolicyId = #"0202"

const dao_pol: PolicyId = #"0303"

const settings_name: AssetName = "settings"

const yes_hash: ScriptHash = #"0a0a"

fn rules() -> Data {
  let d: Data = 42
  d
}

fn seven() -> Data {
  let d: Data = 7
  d
}

fn proposal_in(r: ProposalRedeemer) -> (Input, Pair<ScriptPurpose, Data>) {
  let ref = OutputReference { transaction_id: #"aa", output_index: 0 }
  let input = Input {
    output_reference: ref,
    output: Output {
      address: Address(Script(proposal_pol), None),
      value: merge(from_lovelace(2), from_asset(proposal_pol, "p", 1)),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let rd: Data = r
  (input, Pair(Spend(ref), rd))
}

fn dao_ref() -> Input {
  let s: Data = DaoSettings {
    thresholds: ProposalThresholds {
      create: 1,
      cosign: 1,
      accept: 1,
      vote: 1,
      execute: 1,
    },
    timings: ProposalTimingConfig {
      draft_length: 1,
      voting_length: 1,
      tally_length: 1,
    },
    stake_validator: #"0909",
    proposal_validator: proposal_pol,
    vote_validator: #"0808",
  }
  let d: Data = settings_types.SettingsDatum {
    current: s,
    next: None,
    next_apply: None,
  }
  Input {
    output_reference: OutputReference { transaction_id: #"bb", output_index: 0 },
    output: Output {
      address: Address(Script(dao_pol), None),
      value: merge(from_lovelace(2), from_asset(dao_pol, settings_name, 1)),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn settings_out(next: Option<Data>) -> Output {
  let one: Data = 1
  let d: Data = settings_types.SettingsDatum {
    current: one,
    next,
    next_apply: Some(9),
  }
  Output {
    address: Address(Script(basko_pol), None),
    value: merge(from_lovelace(2), from_asset(basko_pol, settings_name, 1)),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn settings_in() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"cc", output_index: 0 },
    output: settings_out(None),
  }
}

fn closing_tx(r: ProposalRedeemer, withdrawn: List<ScriptHash>) -> Transaction {
  let (input, redeemer) = proposal_in(r)
  Transaction {
    ..placeholder,
    inputs: [input],
    reference_inputs: [dao_ref()],
    redeemers: [redeemer],
    withdrawals: list.map(withdrawn, fn(h) { Pair(Script(h), 0) }),
    validity_range: interval.everything,
  }
}

fn governor_ok(tx: Transaction) -> Bool {
  basko_governor.withdraw(dao_pol, settings_name, Void, Script(#"ffff"), tx)
}

fn option_ok(own: ScriptHash, choice: Option<Data>, tx: Transaction) -> Bool {
  basko_vote_option.withdraw(
    proposal_pol,
    basko_pol,
    settings_name,
    choice,
    Void,
    Script(own),
    tx,
  )
}

test governor_approves_a_closing_poll_whose_winner_runs() {
  governor_ok(closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash]))
}

test governor_refuses_without_a_poll() {
  !governor_ok(Transaction { ..placeholder, reference_inputs: [dao_ref()] })
}

test governor_refuses_when_the_winner_does_not_run() {
  !governor_ok(closing_tx(EndProposal { winner: Some(yes_hash) }, []))
}

test governor_refuses_a_poll_without_a_winner() {
  !governor_ok(closing_tx(EndProposal { winner: None }, []))
}

test governor_refuses_a_poll_that_is_not_closing() {
  !governor_ok(closing_tx(TallyVotes, [yes_hash]))
}

test governor_refuses_a_poll_from_another_dao() fail {
  let tx = closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash])
  governor_ok(Transaction { ..tx, reference_inputs: [] })
}

test yes_runs_when_it_won_and_proposes_its_rules() {
  let tx = closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash])
  option_ok(
    yes_hash,
    Some(rules()),
    Transaction {
      ..tx,
      inputs: [settings_in(), ..tx.inputs],
      outputs: [settings_out(Some(rules()))],
    },
  )
}

test yes_refuses_other_rules() {
  let tx = closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash])
  !option_ok(
    yes_hash,
    Some(rules()),
    Transaction {
      ..tx,
      inputs: [settings_in(), ..tx.inputs],
      outputs: [settings_out(Some(seven()))],
    },
  )
}

test yes_refuses_when_it_lost() {
  let tx = closing_tx(EndProposal { winner: Some(#"0b0b") }, [yes_hash])
  !option_ok(
    yes_hash,
    Some(rules()),
    Transaction {
      ..tx,
      inputs: [settings_in(), ..tx.inputs],
      outputs: [settings_out(Some(rules()))],
    },
  )
}

test no_refuses_to_touch_settings() {
  let tx = closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash])
  !option_ok(
    yes_hash,
    None,
    Transaction {
      ..tx,
      inputs: [settings_in(), ..tx.inputs],
      outputs: [settings_out(Some(rules()))],
    },
  )
}

test no_runs_when_it_won_and_settings_untouched() {
  option_ok(
    yes_hash,
    None,
    closing_tx(EndProposal { winner: Some(yes_hash) }, [yes_hash]),
  )
}

test options_cannot_deregister() {
  let cert = UnregisterCredential {
    credential: VerificationKey(#"00"),
    refund: Never,
  }
  !basko_vote_option.publish(
    proposal_pol,
    basko_pol,
    settings_name,
    None,
    Void,
    cert,
    placeholder,
  )
}
