import {
  ATTACKS,
  type AttackName,
  type BasketParams,
  type BasketState,
  chainTime,
  type Holdings,
  joinCost,
  leavePayout,
  mintTestCoinsParts,
  navLovelace,
  runAttack,
  SHARE_TOKEN,
  TBTC,
  TUSD,
} from "devx-defi-off-chain";

import { type Chain, type Cip30, type Deployment, explorer, makeChain, readBasket, readRules } from "./chain";

// ---------------------------------------------------------------- helpers
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const SHARE_DECIMALS = 6;

type CoinInfo = { name: string; decimals: number; color: string };
let dep: Deployment;
let reader: Chain;
let wallet: { api: Cip30; chain: Chain; address: string } | null = null;
let basket: BasketState | null = null;
let rules: { params: BasketParams; pending: { params: BasketParams; applyAfter: number } | null } | null = null;

function coin(unit: string): CoinInfo {
  if (unit === "lovelace") return { name: "ADA", decimals: 6, color: "var(--ada)" };
  if (unit === dep.testPolicy + TBTC) return { name: "tBTC", decimals: 8, color: "var(--btc)" };
  if (unit === dep.testPolicy + TUSD) return { name: "tUSD", decimals: 6, color: "var(--usd)" };
  return { name: unit.slice(0, 8) + "…", decimals: 0, color: "var(--text-3)" };
}

function fmt(q: bigint, decimals: number, maxFrac = decimals): string {
  const neg = q < 0n;
  const a = neg ? -q : q;
  const base = 10n ** BigInt(decimals);
  const whole = (a / base).toLocaleString("en-US");
  let frac = (a % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  if (decimals === 0) frac = "";
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}
const ada = (lovelace: bigint, maxFrac = 2) => fmt(lovelace, 6, maxFrac);
const pct = (bps: bigint) => `${Number(bps) / 100}%`;
const short = (s: string, n = 8) => `${s.slice(0, n)}…${s.slice(-6)}`;

function status(msg: string, kind: "" | "ok" | "bad" = "") {
  const el = $("tx-status");
  el.className = `status ${kind}`;
  el.innerHTML = msg;
}

// ---------------------------------------------------------------- basket
function valueOf(unit: string, q: bigint): bigint {
  if (!basket) return 0n;
  return navLovelace(new Map([[unit, q]]), basket.datum.marks);
}

async function refreshBasket() {
  try {
    [basket, rules] = await Promise.all([readBasket(reader), readRules(reader)]);
  } catch (e) {
    $("holdings").innerHTML = `<tr><td colspan="4" class="muted">Couldn't read the chain: ${esc(String((e as Error).message ?? e))}</td></tr>`;
    return;
  }
  if (!basket) {
    $("holdings").innerHTML = `<tr><td colspan="4" class="muted">The basket isn't on chain yet.</td></tr>`;
    return;
  }
  const nav = navLovelace(basket.holdings, basket.datum.marks);
  const supply = basket.datum.supply;
  $("nav").innerHTML = `${ada(nav)} <small>ADA</small>`;
  $("per-share").textContent = `${fmt(supply, SHARE_DECIMALS, 2)} BASKO in circulation · 1 BASKO ≈ ${ada((nav * 10n ** 6n) / supply, 4)} ADA`;

  const targets = new Map((rules?.params.target ?? []).map((t) => [t.asset.policy + t.asset.name || "lovelace", t.bps]));
  const rows = [...basket.holdings].map(([unit, q]) => {
    const c = coin(unit);
    const v = valueOf(unit, q);
    const share = nav > 0n ? Number((v * 10000n) / nav) / 100 : 0;
    return { unit, q, c, share, target: targets.get(unit) };
  });
  $("mix-bar").innerHTML = rows.map((r) => `<span style="width:${r.share}%;background:${r.c.color}" title="${r.c.name} ${r.share}%"></span>`).join("");
  $("mix-bar").setAttribute("aria-label", rows.map((r) => `${r.c.name} ${r.share}%`).join(", "));
  $("holdings").innerHTML = rows
    .map(
      (r) => `<tr><td><span class="dot" style="background:${r.c.color}"></span>${r.c.name}${r.c.name !== "ADA" ? ' <span class="pill">test stand-in</span>' : ""}</td>
      <td class="n">${fmt(r.q, r.c.decimals, r.c.name === "tBTC" ? 8 : 2)}</td><td class="n">${r.share.toFixed(1)}%</td><td class="n">${r.target !== undefined ? pct(r.target) : "–"}</td></tr>`,
    )
    .join("");

  const pills: string[] = [];
  pills.push(`<a class="pill" href="${explorer(dep.network, "address", reader.basko.address)}" target="_blank" rel="noopener">Contract ${short(reader.basko.address, 14)}</a>`);
  if (dep.pool) pills.push(`<span class="pill">ADA staked with ${short(dep.pool, 10)}</span>`);
  const a = basket.datum.auction;
  if (a && Date.now() < a.endTime) {
    pills.push(`<span class="pill">Auction open: ${fmt(a.remaining, coin(a.sell.policy + a.sell.name || "lovelace").decimals)} ${coin(a.sell.policy + a.sell.name || "lovelace").name} for sale</span>`);
  } else pills.push(`<span class="pill">No auction open</span>`);
  $("basket-pills").innerHTML = pills.join("");
  renderRules();
  updateQuote();
}

function renderRules() {
  if (!rules) return;
  const p = rules.params;
  const step = Number(p.maxStepBps) / 100;
  const tranche = Number(p.maxTrancheBps) / 100;
  const delayMs = dep.settings.applyDelay;
  const delay = delayMs >= 3_600_000 ? `${delayMs / 3_600_000} h` : `${delayMs / 60_000} min`;

  // 1. Joins / leaves
  const joins = `<div class="chips">
      <span class="chip ${p.joinPaused ? "off" : "on"}"><i></i>Joins ${p.joinPaused ? "paused" : "open"}</span>
      <span class="chip on"><i></i>Leaving always open</span></div>`;

  // 2. Target vs now
  const nav = basket ? navLovelace(basket.holdings, basket.datum.marks) : 0n;
  const bullets = p.target
    .map((t) => {
      const unit = t.asset.policy + t.asset.name || "lovelace";
      const c = coin(unit);
      const q = basket?.holdings.get(unit) ?? 0n;
      const now = nav > 0n ? Number((valueOf(unit, q) * 10000n) / nav) / 100 : 0;
      const target = Number(t.bps) / 100;
      return `<div class="bullet"><span>${c.name}</span>
        <div class="track" role="img" aria-label="${c.name}: ${now.toFixed(1)}% now, target ${target}%">
          <span class="fill" style="width:${Math.min(now, 100)}%;background:${c.color}"></span>
          <span class="tick" style="left:calc(${target}% - 1px)"></span></div>
        <span class="v">${now.toFixed(1)} / ${target}%</span></div>`;
    })
    .join("");

  // 3. Auction guardrails: a price scale from −(2×step)% to +step%, floor at −step%.
  const lo = -2 * step;
  const hi = step;
  const at = (x: number) => `${((x - lo) / (hi - lo)) * 100}%`;
  const scale = `<div class="scale" role="img" aria-label="Auction prices may not go more than ${step}% under the last real trade">
      <span class="band no" style="width:${at(-step)}"></span><span class="band ok" style="left:${at(-step)}"></span>
      <span class="pin" style="left:${at(-step)}"></span><span class="pin" style="left:${at(0)}"></span>
      <span class="lbl l" style="left:0">blocked</span>
      <span class="lbl" style="left:${at(-step)}">floor −${step}%</span>
      <span class="lbl" style="left:${at(0)}">last trade</span></div>`;
  const cells = Array.from({ length: 10 }, (_, i) => `<span class="${i < Math.round(tranche / 10) ? "f" : ""}"></span>`).join("");

  // 4. How a rule change happens
  const pend = rules.pending;
  const left = pend ? Math.max(0, pend.applyAfter - Date.now()) : 0;
  const v = dep.vote;
  const flow = `<div class="flow" aria-label="Rule change: holders vote, wait ${delay}, apply">
      <div class="step ${pend ? "" : ""}"><b>Holders vote</b><span>stake BASKO, yes or no</span></div><span class="arrow" aria-hidden="true">→</span>
      <div class="step wait ${pend && left > 0 ? "now" : ""}"><b>Wait ${delay}</b><span>${pend && left > 0 ? `${Math.ceil(left / 1000)}s left` : "everyone sees it"}</span></div><span class="arrow" aria-hidden="true">→</span>
      <div class="step ${pend && left === 0 ? "now" : ""}"><b>Apply</b><span>only after the wait</span></div></div>
    ${v ? `<p class="sub vote-last">Last vote: “${v.question}” · <b>Yes ${v.yes}</b> / No ${v.no} BASKO · <a href="${explorer(dep.network, "transaction", v.closeTx)}" target="_blank" rel="noopener">passed on chain ↗</a></p>` : ""}
    <div class="exit">↳ At any step, holders who disagree can leave with their full share.</div>`;

  $("rules-viz").innerHTML = `
    <div>${joins}</div>
    <div><h4>Target mix vs now</h4><div class="bullets">${bullets}</div><p class="sub">The line marks the target. Auctions nudge the basket back toward it.</p></div>
    <div><h4>Auction limits</h4>${scale}
      <div class="facts">
        <div class="fact"><b>${tranche}%</b><span>most of one coin sold per auction</span><div class="mini" aria-hidden="true">${cells}</div></div>
        <div class="fact"><b>${Number(p.cooldownMs) / 1000}s</b><span>pause between auctions</span></div>
      </div></div>
    <div><h4>Changing a rule</h4>${flow}</div>
    <p class="key">Who can rebalance: one named key that can only start capped auctions. It can't take any coins. <a href="${explorer(dep.network, "address", dep.rebalancerAddress ?? dep.labPayer)}" target="_blank" rel="noopener">View it on chain ↗</a></p>`;
}

// ---------------------------------------------------------------- join / leave
function sharesInput(): bigint | null {
  const v = Number(($("shares") as HTMLInputElement).value);
  if (!Number.isFinite(v) || v <= 0) return null;
  return BigInt(Math.round(v * 10 ** SHARE_DECIMALS));
}

function listCoins(h: Holdings) {
  return [...h].map(([u, q]) => {
    const c = coin(u);
    return `${fmt(q, c.decimals, c.name === "tBTC" ? 8 : 6)} ${c.name}`;
  });
}

function updateQuote() {
  const s = sharesInput();
  if (!basket || !s) {
    $("quote").textContent = basket ? "Enter how many BASKO." : "";
    return;
  }
  const cost = listCoins(joinCost(basket.holdings, basket.datum.supply, s));
  const back = listCoins(leavePayout(basket.holdings, basket.datum.supply, s));
  $("quote").innerHTML = `<span>Join puts in: ${cost.join(" + ")}</span><span>Leave gives back: ${back.join(" + ")}</span>`;
}

async function waitForTx(chain: Chain, hash: string) {
  for (let i = 0; i < 90; i++) {
    try {
      if ((await chain.provider.fetchUTxOs(hash)).length > 0) return true;
    } catch {
      /* not indexed yet */
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

async function sendTx(label: string, build: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) {
  if (!wallet) return;
  const buttons = ["join-btn", "leave-btn", "get-coins"].map((id) => $<HTMLButtonElement>(id));
  buttons.forEach((b) => (b.disabled = true));
  try {
    status(`Building the ${label} transaction and running the contract on it…`);
    const built = await build();
    status("Check your wallet to sign…");
    await built.sign();
    await built.submit();
    const link = `<a href="${explorer(dep.network, "transaction", built.txHash)}" target="_blank" rel="noopener">${short(built.txHash, 12)}</a>`;
    status(`Sent ${link}. Waiting for the next block…`);
    const ok = await waitForTx(wallet.chain, built.txHash);
    status(ok ? `${label[0]!.toUpperCase() + label.slice(1)} confirmed: ${link}` : `Sent ${link}, still waiting for a block. Refresh in a minute.`, "ok");
    await Promise.all([refreshBasket(), refreshWallet()]);
  } catch (e) {
    status(friendlyError(e), "bad");
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

function friendlyError(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  if (/declin|reject|cancel/i.test(m)) return "You cancelled in your wallet. Nothing was sent.";
  if (/insufficient|not enough|balance/i.test(m)) return "Your wallet doesn't have enough. Get test coins first, and test ADA from the faucet.";
  if (/script evaluation failed/i.test(m)) return `The contract said no: ${esc(m.split("\n")[0]!.slice(0, 200))}`;
  return esc(m.split("\n")[0]!.slice(0, 260));
}

// ---------------------------------------------------------------- wallet
type Injected = { name?: string; icon?: string; apiVersion?: string; enable(): Promise<Cip30> };
function installedWallets(): [string, Injected][] {
  const c = (window as unknown as { cardano?: Record<string, Injected> }).cardano ?? {};
  return Object.entries(c).filter(([, w]) => w && typeof w.enable === "function" && w.name);
}

async function connect() {
  const list = installedWallets();
  if (list.length === 0) {
    $("wallet-box").innerHTML = `<p class="muted">No Cardano wallet found. Install <a href="https://www.lace.io" target="_blank" rel="noopener">Lace</a> or <a href="https://eternl.io" target="_blank" rel="noopener">Eternl</a>, switch it to ${dep.network}, then reload.</p>`;
    location.hash = "join";
    return;
  }
  if (list.length > 1 && !wallet) {
    $("wallet-box").innerHTML = `<p class="muted">Pick a wallet:</p><div class="row">${list
      .map(([k, w]) => `<button class="btn" data-w="${esc(k)}" type="button">${esc(w.name!)}</button>`)
      .join("")}</div>`;
    $("wallet-box").querySelectorAll<HTMLButtonElement>("[data-w]").forEach((b) => b.addEventListener("click", () => enable(b.dataset.w!)));
    location.hash = "join";
    return;
  }
  await enable(list[0]![0]);
}

async function enable(key: string) {
  try {
    const c = (window as unknown as { cardano: Record<string, Injected> }).cardano;
    const api = await c[key]!.enable();
    if ((await api.getNetworkId()) !== 0) {
      $("wallet-box").innerHTML = `<p class="status bad">Your wallet is on mainnet. Switch it to ${dep.network} (a test network), then connect again.</p>`;
      return;
    }
    const chain = makeChain(dep, api);
    const { changeAddress } = await chain.basko.builder.readPayer(api as never);
    wallet = { api, chain, address: changeAddress };
    $("connect").textContent = short(changeAddress, 10);
    ["join-btn", "leave-btn", "get-coins"].forEach((id) => ($<HTMLButtonElement>(id).disabled = false));
    await refreshWallet();
  } catch (e) {
    $("wallet-box").innerHTML = `<p class="status bad">${friendlyError(e)}</p>`;
  }
}

async function refreshWallet() {
  if (!wallet) return;
  const utxos = await wallet.chain.provider.fetchAddressUTxOs(wallet.address);
  const tot = new Map<string, bigint>();
  for (const u of utxos) for (const a of u.output.amount) tot.set(a.unit, (tot.get(a.unit) ?? 0n) + BigInt(a.quantity));
  const shareUnit = reader.basko.policyId + SHARE_TOKEN;
  const mine = tot.get(shareUnit) ?? 0n;
  const lines = [
    ["BASKO", fmt(mine, SHARE_DECIMALS, 2)],
    ["ADA", ada(tot.get("lovelace") ?? 0n)],
    ["tBTC", fmt(tot.get(dep.testPolicy + TBTC) ?? 0n, 8)],
    ["tUSD", fmt(tot.get(dep.testPolicy + TUSD) ?? 0n, 6, 2)],
  ];
  let worth = "";
  if (basket && mine > 0n) {
    const nav = navLovelace(basket.holdings, basket.datum.marks);
    worth = `<p class="muted small">Your BASKO is worth about ${ada((nav * mine) / basket.datum.supply)} ADA, ${((Number(mine) / Number(basket.datum.supply)) * 100).toFixed(2)}% of the basket.</p>`;
  }
  $("wallet-box").innerHTML = `<p class="muted small" style="margin:0">${esc(short(wallet.address, 16))}</p>
    <ul class="rules">${lines.map(([k, v]) => `<li><span>${k}</span><b>${v}</b></li>`).join("")}</ul>${worth}`;
}

// ---------------------------------------------------------------- lab
const WHY: Record<AttackName, string> = {
  "overdraw-on-leave": "The contract checks every coin you take against your share of all BASKO.",
  "stranger-opens-auction": "Only the rebalancer key written in the rules can start an auction.",
  "fake-price-auction": "Auction prices can't drop more than 10% below the last real trade. A faked price is how Indexed Finance lost $16M.",
  "oversized-auction": "One auction may sell at most 5% of a coin (holders voted it down from 10%), so a bad call can only cost a little.",
  "drain-basket": "\"Compound\" may only add staking rewards. Nothing is allowed to leave.",
  "underpay-auction": "Whoever fills an auction must pay its current price, in full.",
  "control-honest-auction": "A fair auction by the real rebalancer, inside every limit. This one should go through.",
};

function renderLab() {
  const names = Object.keys(ATTACKS) as AttackName[];
  $("attacks").innerHTML =
    names
      .map(
        (n) => `<div class="attack" id="atk-${n}"><div><b>${esc(ATTACKS[n].replace(/^CONTROL: /, "Fair move: "))}</b><span class="why">${esc(WHY[n])}</span><span class="err"></span></div>
        <span class="stamp wait">not tried yet</span><button class="btn" type="button" data-a="${n}">Try it</button></div>`,
      )
      .join("") + `<div class="attack"><div class="muted small">Builds run in your browser with the public test wallet as payer. Nothing is signed or sent.</div><span></span><button class="btn gold" type="button" id="run-all">Try them all</button></div>`;
  $("attacks").querySelectorAll<HTMLButtonElement>("[data-a]").forEach((b) => b.addEventListener("click", () => tryAttack(b.dataset.a as AttackName)));
  $("run-all").addEventListener("click", async () => {
    for (const n of names) await tryAttack(n);
  });
}

async function tryAttack(n: AttackName) {
  const row = $(`atk-${n}`);
  const stamp = row.querySelector(".stamp")!;
  const err = row.querySelector(".err")!;
  stamp.className = "stamp run";
  stamp.textContent = "trying…";
  err.textContent = "";
  try {
    const now = await chainTime(reader.provider);
    const r = await runAttack(reader.basko, dep.labPayer, n, now);
    const isControl = n === "control-honest-auction";
    if (isControl && r.cooldownUntil) {
      stamp.className = "stamp wait";
      stamp.textContent = "COOLDOWN";
      err.textContent = `${r.reason} Try again after ${new Date(r.cooldownUntil).toLocaleTimeString()}.`;
      return;
    }
    if (isControl) {
      stamp.className = r.blocked ? "stamp oops" : "stamp allowed";
      stamp.textContent = r.blocked ? "BLOCKED (unexpected)" : "ALLOWED · fair";
    } else {
      stamp.className = r.blocked ? "stamp blocked" : "stamp oops";
      stamp.textContent = r.blocked ? "REJECTED BY CONTRACT" : "ALLOWED (bug!)";
    }
    err.textContent = r.blocked ? r.reason : "The transaction built and passed every check.";
  } catch (e) {
    stamp.className = "stamp wait";
    stamp.textContent = "couldn't run";
    err.textContent = String((e as Error).message ?? e).slice(0, 200);
  }
}

// ---------------------------------------------------------------- proof
function renderProof() {
  const items = dep.proof ?? [];
  $("proof-list").innerHTML =
    items
      .map((p) => `<li><span>${esc(p.label)}</span><a href="${explorer(dep.network, "transaction", p.tx)}" target="_blank" rel="noopener">${short(p.tx, 12)}</a></li>`)
      .join("") || `<li class="muted">No transactions recorded yet.</li>`;
}

// ---------------------------------------------------------------- boot
async function boot() {
  dep = await (await fetch("/deployment.json")).json();
  document.querySelectorAll("[data-net]").forEach((el) => (el.textContent = dep.network === "preprod" ? "Preprod" : "Preview"));
  $("net").textContent = `Cardano · ${dep.network === "preprod" ? "Preprod" : "Preview"}`;
  reader = makeChain(dep, dep.labPayer);
  renderLab();
  renderProof();
  $("connect").addEventListener("click", connect);
  $("shares").addEventListener("input", updateQuote);
  $("get-coins").addEventListener("click", () =>
    sendTx("test coin", () => wallet!.chain.basko.builder.build(mintTestCoinsParts(200_000n, 300_000_000n), { payer: wallet!.api as never }) as never),
  );
  $("join-btn").addEventListener("click", () => {
    const s = sharesInput();
    if (!s) return status("Enter how many BASKO first.", "bad");
    return sendTx("join", () => wallet!.chain.basko.join(s));
  });
  $("leave-btn").addEventListener("click", () => {
    const s = sharesInput();
    if (!s) return status("Enter how many BASKO first.", "bad");
    return sendTx("leave", () => wallet!.chain.basko.leave(s));
  });
  await refreshBasket();
  setInterval(refreshBasket, 60_000);
}

boot().catch((e) => {
  $("holdings").innerHTML = `<tr><td colspan="4" class="muted">${esc(String(e))}</td></tr>`;
});
