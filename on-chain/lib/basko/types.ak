//// Basko types: the basket state datum, redeemers and the protocol settings
//// stored in the contracts-library Settings UTxO.

use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}

/// Lovelace kept in the basket UTxO at all times so it stays a valid output.
/// It is not part of anyone's share.
pub const reserve_lovelace = 2_000_000

/// Token name of the one-off state NFT that marks the real basket UTxO.
pub const state_token = "state"

/// Token name of the fungible basket share.
pub const share_token = "BASKO"

/// A Cardano asset. Lovelace is `AssetId { policy: "", name: "" }`.
pub type AssetId {
  policy: PolicyId,
  name: AssetName,
}

/// A positive rational number `num / den`.
pub type Rate {
  num: Int,
  den: Int,
}

/// The last price the market paid for an asset, in lovelace per unit
/// (`lovelace / units`). Marks are only ever set by real auction fills, never
/// by a price feed.
pub type Mark {
  asset: AssetId,
  lovelace: Int,
  units: Int,
}

/// A falling-price (Dutch) auction. The basket offers `remaining` units of
/// `sell` and asks for `buy` in return. The rate is how many units of `buy`
/// the taker must pay per unit of `sell`; it moves in a straight line from
/// `start_rate` at `start_time` to `end_rate` at `end_time`. One side is
/// always lovelace.
pub type Auction {
  sell: AssetId,
  buy: AssetId,
  remaining: Int,
  start_rate: Rate,
  end_rate: Rate,
  start_time: Int,
  end_time: Int,
}

/// Inline datum of the basket state UTxO.
pub type BasketDatum {
  /// Shares in circulation.
  supply: Int,
  /// Last clearing price of each non-ADA asset in the recipe.
  marks: List<Mark>,
  /// The open auction, if any.
  auction: Option<Auction>,
  /// End time of the last auction that was opened (for the cooldown).
  last_auction_at: Int,
}

/// Spend redeemer for the basket state UTxO. `out_ix` is the index of the
/// continuing basket output.
pub type BasketAction {
  /// Deposit every asset in proportion and mint `n` new shares.
  Join { out_ix: Int }
  /// Burn shares and take out the same fraction of every asset.
  Leave { out_ix: Int }
  /// Rebalancer opens a capped auction.
  OpenAuction { out_ix: Int, auction: Auction }
  /// Anyone fills `amount` units of the open auction.
  Take { out_ix: Int, amount: Int }
  /// Anyone folds the basket's staking rewards back into the basket.
  Compound { out_ix: Int }
}

/// Mint redeemer.
pub type MintAction {
  /// One-shot: create the basket (state NFT + first shares).
  Create { out_ix: Int }
  /// Mint or burn shares alongside a Join or Leave.
  Shares
}

/// Rules for one basket, held in the contracts-library Settings UTxO.
/// Changing them goes through Settings' propose / apply flow, which enforces a
/// waiting period (`apply_delay`) before a change takes effect.
pub type Params {
  /// Stops new deposits. Leaving is never paused.
  join_paused: Bool,
  /// The key allowed to open auctions and delegate the basket's stake.
  rebalancer: VerificationKeyHash,
  /// Max share of one asset's holding an auction may offer, in basis points.
  max_tranche_bps: Int,
  /// Max distance of an auction's end rate below the last market price, in
  /// basis points.
  max_step_bps: Int,
  /// Minimum time between the end of one auction and the next, in ms.
  cooldown_ms: Int,
  /// Minimum auction length, in ms.
  min_duration_ms: Int,
  /// Target mix in basis points (read by the off-chain rebalancer agent;
  /// public so anyone can check what the rebalancer is aiming for).
  target: Pairs<AssetId, Int>,
}

/// Settings value. The library's `settings_typed` validator only admits a
/// single-field constructor, so the params are wrapped.
pub type ProtocolSettings {
  params: Params,
}
