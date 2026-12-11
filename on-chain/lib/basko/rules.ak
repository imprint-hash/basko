//// Pure Basko rules: value accounting, proportional join / leave checks and
//// auction pricing. Kept free of transaction plumbing so they are easy to test.

use aiken/collection/list
use basko/types.{AssetId, Auction, Mark, Rate, reserve_lovelace}
use cardano/assets.{AssetName, Assets, PolicyId, flatten, quantity_of}

/// Amount of `asset` that belongs to shareholders in `value`: everything except
/// the lovelace reserve. `extra_lovelace` adds staking rewards being withdrawn
/// in the same transaction (they belong to the basket).
pub fn held(value: Assets, asset: AssetId, extra_lovelace: Int) -> Int {
  let q = quantity_of(value, asset.policy, asset.name)
  if asset.policy == "" {
    q + extra_lovelace - reserve_lovelace
  } else {
    q
  }
}

/// Every asset in the basket value except the basket's own tokens. Lovelace is
/// always included.
pub fn basket_assets(value: Assets, own: PolicyId) -> List<AssetId> {
  let tokens: List<AssetId> =
    value
      |> flatten
      |> list.filter_map(
          fn(t: (PolicyId, AssetName, Int)) {
            let (p, a, _) = t
            if p == own || p == "" {
              None
            } else {
              Some(AssetId { policy: p, name: a })
            }
          },
        )
  [AssetId { policy: "", name: "" }, ..tokens]
}

/// The output holds no asset the input did not hold (stops dust spam that
/// would make the basket UTxO too big to spend), apart from `allowed`.
pub fn no_new_assets(
  in_assets: List<AssetId>,
  out_value: Assets,
  own: PolicyId,
  allowed: Option<AssetId>,
) -> Bool {
  basket_assets(out_value, own)
    |> list.all(fn(a) { list.has(in_assets, a) || Some(a) == allowed })
}

fn ceil_div(a: Int, b: Int) -> Int {
  ( a + b - 1 ) / b
}

/// Joining: for every asset, the deposit is at least the asset's holding times
/// `minted / supply`, rounded up. New shares are never cheaper than old ones.
pub fn join_ok(
  in_value: Assets,
  reward: Int,
  out_value: Assets,
  own: PolicyId,
  supply: Int,
  minted: Int,
) -> Bool {
  let assets = basket_assets(in_value, own)
  and {
    supply > 0,
    minted > 0,
    list.all(
      assets,
      fn(a) {
        let before = held(in_value, a, reward)
        let after = held(out_value, a, 0)
        after - before >= ceil_div(before * minted, supply)
      },
    ),
    no_new_assets(assets, out_value, own, None),
  }
}

/// Leaving: for every asset, at most the holding times `burned / supply`,
/// rounded down, leaves the basket.
pub fn leave_ok(
  in_value: Assets,
  reward: Int,
  out_value: Assets,
  own: PolicyId,
  supply: Int,
  burned: Int,
) -> Bool {
  let assets = basket_assets(in_value, own)
  and {
    burned > 0,
    burned <= supply,
    list.all(
      assets,
      fn(a) {
        let before = held(in_value, a, reward)
        let after = held(out_value, a, 0)
        before - after <= before * burned / supply
      },
    ),
    no_new_assets(assets, out_value, own, None),
  }
}

/// No asset decreases and nothing new is added (Compound, OpenAuction).
pub fn nothing_leaves(
  in_value: Assets,
  reward: Int,
  out_value: Assets,
  own: PolicyId,
) -> Bool {
  let assets = basket_assets(in_value, own)
  and {
    list.all(assets, fn(a) { held(out_value, a, 0) >= held(in_value, a, reward) }),
    no_new_assets(assets, out_value, own, None),
  }
}

/// Last market price of an asset in lovelace per unit. Lovelace is 1/1.
pub fn mark_of(marks: List<Mark>, asset: AssetId) -> Option<Rate> {
  if asset.policy == "" {
    Some(Rate { num: 1, den: 1 })
  } else {
    when list.find(marks, fn(m: Mark) { m.asset == asset }) is {
      Some(m) -> Some(Rate { num: m.lovelace, den: m.units })
      None -> None
    }
  }
}

/// Fair rate from the last market prices: units of `buy` per unit of `sell`.
pub fn fair_rate(marks: List<Mark>, sell: AssetId, buy: AssetId) -> Option<Rate> {
  when (mark_of(marks, sell), mark_of(marks, buy)) is {
    (Some(s), Some(b)) -> Some(Rate { num: s.num * b.den, den: s.den * b.num })
    _ -> None
  }
}

/// `a >= b` for positive rationals.
pub fn rate_gte(a: Rate, b: Rate) -> Bool {
  a.num * b.den >= b.num * a.den
}

/// The auction rate at time `now`, as a rational, moving in a straight line
/// from the start rate to the end rate.
pub fn rate_at(auction: Auction, now: Int) -> Rate {
  let Auction { start_rate: s, end_rate: e, start_time, end_time, .. } = auction
  let dur = end_time - start_time
  let el =
    if now <= start_time {
      0
    } else if now >= end_time {
      dur
    } else {
      now - start_time
    }
  Rate {
    num: s.num * e.den * ( dur - el ) + e.num * s.den * el,
    den: s.den * e.den * dur,
  }
}

/// What a taker must pay for `amount` units of the sell asset at `now`,
/// rounded up in the basket's favour.
pub fn price_for(auction: Auction, now: Int, amount: Int) -> Int {
  let r = rate_at(auction, now)
  ceil_div(amount * r.num, r.den)
}

/// A new auction respects the rebalancer's limits: one side is lovelace, both
/// sides are known assets, the tranche is capped, the end rate is at most
/// `max_step_bps` below the last market price, and it runs long enough.
pub fn auction_ok(
  auction: Auction,
  marks: List<Mark>,
  sell_held: Int,
  max_tranche_bps: Int,
  max_step_bps: Int,
  min_duration_ms: Int,
) -> Bool {
  let Auction { sell, buy, remaining, start_rate, end_rate, start_time, end_time } =
    auction
  expect Some(fair) = fair_rate(marks, sell, buy)
  let floor = Rate { num: fair.num * ( 10000 - max_step_bps ), den: fair.den * 10000 }
  and {
    sell != buy,
    sell.policy == "" || buy.policy == "",
    remaining > 0,
    remaining * 10000 <= sell_held * max_tranche_bps,
    start_rate.num > 0,
    start_rate.den > 0,
    end_rate.num > 0,
    end_rate.den > 0,
    rate_gte(start_rate, end_rate),
    rate_gte(end_rate, floor),
    end_time - start_time >= min_duration_ms,
  }
}

/// After a fill of `amount` for `paid`, the non-ADA asset's mark becomes the
/// price the market just paid, in lovelace per unit.
pub fn update_marks(
  marks: List<Mark>,
  auction: Auction,
  amount: Int,
  paid: Int,
) -> List<Mark> {
  let (asset, lovelace, units) =
    if auction.buy.policy == "" {
      (auction.sell, paid, amount)
    } else {
      (auction.buy, amount, paid)
    }
  let others = list.filter(marks, fn(m: Mark) { m.asset != asset })
  [Mark { asset, lovelace, units }, ..others]
}
