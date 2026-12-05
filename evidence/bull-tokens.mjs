// Bull project-token blocks for the SDK. ONE module for every chain: it wraps a Bull instance from /sdk/bull.mjs (EVM chains) or /sdk/bull-solana.mjs (Solana), which expose the same methods.
//   import { Bull } from "./bull.mjs";  import { projectTokens } from "./bull-tokens.mjs";
//   const pt = projectTokens({ bulls: { base: bullBase, robinhood: bullRh }, clients: { base: { walletClient, publicClient } }, entries: [PINNED_ENTRY] });
// PINNED ENTRIES: `entries` are the token registry entries YOU verified (GET /api/v1/project-tokens shows them). The SDK never takes an adapter address, token address, destination id or price source from a server answer:
// every bridge transaction in a plan is decoded and compared with your pinned adapter, and anything else is refused (BullTokenError). Bull holds no funds; the bridge itself is the project's adapter (third party).
// No imports: pure ES module (BigInt). Same checks as lib/projecttokens*.ts (tests/project-tokens.cjs runs both against each other).
export class BullTokenError extends Error { constructor(code, message, extra) { super(message); this.name = "BullTokenError"; this.code = code; if (extra) this.extra = extra; } }
const bad = (code, m, x) => { throw new BullTokenError(code, "Bull SDK safety check failed: " + m, x); };
const low = (x) => String(x ?? "").toLowerCase();
const E18 = 10n ** 18n;

// ---- mini ABI decoder (same shapes as lib/abimini.ts) ----
const isDyn = (t) => t === "bytes" || (typeof t === "object" && ("array" in t || t.tuple.some(isDyn)));
const hsize = (t) => (typeof t === "object" && "tuple" in t && !isDyn(t) ? t.tuple.reduce((n, x) => n + hsize(x), 0) : 32);
export function decodeArgs(types, data) {
  const h = String(data).replace(/^0x/, ""); if (h.length % 2 || !/^[0-9a-fA-F]*$/.test(h)) bad("bad_calldata", "a bridge step has invalid calldata.");
  const word = (o) => { if (o < 0 || o * 2 + 64 > h.length) bad("bad_calldata", "a bridge step has truncated calldata."); return h.slice(o * 2, o * 2 + 64); };
  const num = (o) => BigInt("0x" + word(o));
  const dec = (t, o) => {
    if (typeof t === "string") {
      if (t.startsWith("uint")) return num(o);
      if (t === "bool") return num(o) !== 0n;
      if (t === "address") { const w = word(o); if (!/^0{24}/.test(w)) bad("bad_calldata", "bad address word."); return "0x" + w.slice(24).toLowerCase(); }
      if (t === "bytes32") return "0x" + word(o).toLowerCase();
      const len = Number(num(o)); const s = h.slice((o + 32) * 2, (o + 32 + len) * 2); if (len > h.length / 2 || s.length !== len * 2) bad("bad_calldata", "truncated bytes."); return "0x" + s.toLowerCase();
    }
    if ("array" in t) { const n = Number(num(o)); if (n > 64) bad("bad_calldata", "array too long."); return tup(Array.from({ length: n }, () => t.array), o + 32); }
    return tup(t.tuple, o);
  };
  const tup = (ts, base) => { let slot = base; return ts.map((t) => { const at = slot; slot += hsize(t); return isDyn(t) ? dec(t, base + Number(num(at))) : dec(t, at); }); };
  return tup(types, 0);
}
const T_OFT = { tuple: ["uint32", "bytes32", "uint256", "uint256", "bytes", "bytes", "bytes"] };
const ABI = {
  approve: ["address", "uint256"], oft: [T_OFT, { tuple: ["uint256", "uint256"] }, "address"], warp: ["uint32", "bytes32", "uint256"],
  ccip: ["uint64", { tuple: ["bytes", "bytes", { array: { tuple: ["address", "uint256"] } }, "address", "bytes"] }], canonical: ["address", "address", "address", "uint256", "uint32", "bytes"],
};
const SEL = { approve: "0x095ea7b3", oft: "0xc7c7f5b3", warp: "0x81b4e8b4", ccip: "0x96f4e9f9", canonical: "0x540abf73" };

// ---- addresses ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(s) {
  const bytes = []; let zeros = 0; while (zeros < s.length && s[zeros] === "1") zeros++;
  for (let i = zeros; i < s.length; i++) { const v = B58.indexOf(s[i]); if (v < 0) return null; let c = v; for (let j = 0; j < bytes.length; j++) { c += bytes[j] * 58; bytes[j] = c & 255; c >>= 8; } while (c > 0) { bytes.push(c & 255); c >>= 8; } }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes.reverse()]);
}
/** 32-byte recipient word: EVM left-padded, Solana the raw key. */
export function recipientWord(address, solana = false) {
  if (solana) { const d = typeof address === "string" && address.length >= 32 && address.length <= 44 ? b58(address) : null; if (!d || d.length !== 32) bad("bad_address", "the recipient is not a Solana address."); return "0x" + Array.from(d, (b) => b.toString(16).padStart(2, "0")).join(""); }
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(address))) bad("bad_address", "the recipient is not an EVM address."); return "0x" + low(address).slice(2).padStart(64, "0");
}

/** Verifies the bridge transactions of a token-family plan against YOUR pinned entry. Throws BullTokenError on anything unexpected; returns the plan when every step is exactly the pinned adapter moving your token to your own address.
 *  ctx: { entry, from, to, user (your wallet on `from`), recipient (your wallet on `to`), originChainId, toSolana } */
export function checkProjectBridge(plan, ctx) {
  const { entry: t, from, to, user, recipient } = ctx;
  const a = (t.bridges || []).find((b) => b.from === from && b.to === to);
  if (!a) bad("unsupported_route", `no adapter is pinned for ${t.symbol} from ${from} to ${to}.`);
  if (plan?.bridge && (plan.bridge.kind !== a.kind || low(plan.bridge.adapter) !== low(a.address) || plan.bridge.from !== from || plan.bridge.to !== to)) bad("adapter_mismatch", "the plan names another adapter than the one you pinned.");
  const steps = plan?.steps; if (!Array.isArray(steps) || !steps.length || steps.length > 2) bad("bad_steps", "the plan has no usable bridge steps.");
  const cap = BigInt(plan.bridge?.amountRaw ?? "0"), maxFee = BigInt(a.maxNativeFeeWei ?? "0"), loss = BigInt(a.maxLossBps ?? 0), tokenFrom = low(t.addresses[from]), tokenTo = low(t.addresses[to]);
  if (cap <= 0n) bad("bad_steps", "the plan states no bridge amount.");
  if (ctx.expectMaxRaw !== undefined && cap > BigInt(ctx.expectMaxRaw)) bad("amount_too_high", "the bridge amount is above what you allowed.");
  const word = recipientWord(recipient, !!ctx.toSolana); let sawBridge = false;
  for (const [i, s] of steps.entries()) {
    const tx = s?.transaction; if (!tx) bad("bad_steps", "a step has no transaction.");
    if (Number(tx.chainId) !== Number(ctx.originChainId)) bad("wrong_chain", "a step is not for the origin chain.");
    if (tx.from && low(tx.from) !== low(user)) bad("wrong_sender", "a step is sent from another address than yours.");
    const data = low(tx.data), val = BigInt(tx.value || "0"), sel = data.slice(0, 10);
    if (sel === SEL.approve) {
      if (i !== 0 || sawBridge) bad("bad_steps", "an approval must come first.");
      if (low(tx.to) !== tokenFrom) bad("bad_approval", "an approval is on another token than yours.");
      if (val !== 0n) bad("bad_approval", "an approval carries value.");
      const [sp, amt] = decodeArgs(ABI.approve, "0x" + data.slice(10));
      if (sp !== low(a.address)) bad("bad_approval", "an approval names a spender other than the pinned adapter.");
      if (amt > cap) bad("bad_approval", "an approval is for more than the bridge amount.");
      continue;
    }
    if (sawBridge) bad("bad_steps", "more than one bridge call.");
    if (low(tx.to) !== low(a.address)) bad("wrong_target", "a bridge step calls another contract than the pinned adapter.");
    if (val > maxFee) bad("fee_above_pin", "a bridge step carries more native value than the pinned maximum fee.");
    sawBridge = true;
    if (sel !== SEL[a.kind]) bad("wrong_function", `a bridge step calls a function other than the ${a.kind} transfer.`);
    const args = decodeArgs(ABI[a.kind], "0x" + data.slice(10)), minOk = (amt, min) => min * 10000n >= amt * (10000n - loss);
    if (a.kind === "oft") {
      const [p, fee, refund] = args; const [dst, to32, amt, min, extra, comp, cmd] = p;
      if (String(dst) !== String(a.dst)) bad("wrong_destination", "the OFT destination id is not the pinned one.");
      if (to32 !== word) bad("wrong_recipient", "the OFT recipient is not your own address on the destination.");
      if (amt > cap) bad("amount_too_high", "the OFT amount is above the bridge amount.");
      if (!minOk(amt, min)) bad("min_out_too_low", "the OFT minimum output is below your pinned loss bound.");
      if (extra !== "0x" || comp !== "0x" || cmd !== "0x") bad("extra_payload", "the OFT call carries options, a compose message or a command.");
      if (fee[0] !== val || fee[1] !== 0n) bad("bad_fee", "the OFT fee does not match the step value, or asks for a second fee token.");
      if (refund !== low(user)) bad("wrong_refund", "the OFT refund address is not yours.");
    } else if (a.kind === "warp") {
      const [dom, to32, amt] = args;
      if (String(dom) !== String(a.dst)) bad("wrong_destination", "the warp domain is not the pinned one.");
      if (to32 !== word) bad("wrong_recipient", "the warp recipient is not your own address on the destination.");
      if (amt > cap) bad("amount_too_high", "the warp amount is above the bridge amount.");
    } else if (a.kind === "ccip") {
      const [sel64, m] = args; const [recv, d, ta, feeTok, extra] = m;
      if (String(sel64) !== String(a.dst)) bad("wrong_destination", "the CCIP chain selector is not the pinned one.");
      if (recv !== word) bad("wrong_recipient", "the CCIP receiver is not your own address on the destination.");
      if (d !== "0x" || extra !== "0x") bad("extra_payload", "the CCIP message carries data or extra args.");
      if (feeTok !== "0x" + "0".repeat(40)) bad("bad_fee", "the CCIP fee must be paid in the native coin.");
      if (ta.length !== 1 || ta[0][0] !== tokenFrom || ta[0][1] > cap) bad("bad_token_amounts", "the CCIP token amounts are not exactly your token up to the bridge amount.");
    } else {
      const [loc, rem, rcp, amt, , extra] = args;
      if (loc !== tokenFrom || rem !== tokenTo) bad("wrong_token", "the canonical bridge names other tokens than your pinned pair.");
      if (rcp !== low(recipient)) bad("wrong_recipient", "the canonical bridge recipient is not your own address.");
      if (amt > cap) bad("amount_too_high", "the canonical amount is above the bridge amount.");
      if (extra !== "0x") bad("extra_payload", "the canonical call carries extra data.");
    }
  }
  if (!sawBridge) bad("bad_steps", "the plan has no bridge call.");
  return plan;
}

// ---- amounts, quote terms and price checks (same formulas as lib/projecttokens.ts) ----
export const toRaw = (s, d, f = "amount") => { const v = String(s ?? "").trim(); if (!/^\d+(\.\d+)?$/.test(v)) bad("bad_amount", `${f} must be a decimal string.`); const [i, fr = ""] = v.split("."); if (fr.length > d) bad("bad_amount", `${f} has more than ${d} decimals.`); return BigInt(i) * 10n ** BigInt(d) + BigInt(fr.padEnd(d, "0") || "0"); };
export const fmtRaw = (v, d) => { const x = BigInt(v).toString().padStart(d + 1, "0"); const f = d ? x.slice(-d).replace(/0+$/, "") : ""; return (d ? x.slice(0, -d) : x) + (f ? "." + f : ""); };
export const tokenForUsd = (usdMicro, d, priceE18) => (usdMicro * 10n ** BigInt(d) * 10n ** 12n + priceE18 - 1n) / priceE18;
const p18 = (s) => { const [i, f = ""] = String(s).split("."); return BigInt(i) * E18 + BigInt(f.padEnd(18, "0").slice(0, 18)); };
export function quoteTerms(q) {
  return ["bull-project-token/1", `token: ${q.token} on ${q.chain}`, `invoice: ${q.usd} USD`, `reference price: ${q.priceUsd} USD per token (${q.source}, observed ${q.observedAt})`,
    ...(q.discountBps ? [`discount: ${q.discountBps} bps below the reference price`] : []), `token amount: ${q.amount}`, `accepted range at pay time: ${q.minAmount} to ${q.maxAmount} (max slippage ${q.maxSlippageBps} bps)`,
    ...(q.lock ? [`delivery: locked in the vesting contract, cliff ${q.lock.cliffDays} d, duration ${q.lock.durationDays} d, step ${q.lock.stepDays} d`] : [])].join("\n");
}
function fresh(entry, r, now) {
  const max = (entry.price?.maxAgeSec ?? (entry.price?.kind === "oracle" ? 3600 : 300)) * 1000;
  if (!entry.price || entry.price.kind === "none") bad("price_source_none", `${entry.symbol} has no pinned price source: only token-denominated amounts are possible.`);
  if (!(r?.priceE18 > 0n)) bad("price_unavailable", "no price."); if (!(r.observedAtMs <= now + 30000 && now - r.observedAtMs <= max)) bad("price_stale", "the price is stale.");
}
/** Rebuilds a usd quote from its own numbers and refuses a server answer that does not add up (terms text, amount, range). `lockedPlan` adds discount and lock. */
export function verifyQuote(entry, quote, { discountBps = 0, lock, now = Date.now() } = {}) {
  const usdMicro = toRaw(quote.usd, 6, "usd"), eff = (p18(quote.priceUsd) * BigInt(10000 - discountBps)) / 10000n, raw = tokenForUsd(usdMicro, entry.decimals, eff), slip = BigInt(quote.maxSlippageBps);
  if (!(slip >= 1n && slip <= 1000n)) bad("bad_quote", "the slippage bound is out of range.");
  if (BigInt(quote.amountRaw) !== raw) bad("bad_quote", "the token amount does not follow from the invoice and the price.");
  if (BigInt(quote.maxAmountRaw) !== (raw * (10000n + slip) + 9999n) / 10000n || BigInt(quote.minAmountRaw) !== (raw * (10000n - slip)) / 10000n) bad("bad_quote", "the accepted range does not follow from the slippage bound.");
  const q = { token: entry.id, chain: quote.chain, usd: quote.usd, priceUsd: quote.priceUsd, observedAt: quote.observedAt, source: quote.source, amount: fmtRaw(raw, entry.decimals), maxSlippageBps: Number(slip), minAmount: fmtRaw(BigInt(quote.minAmountRaw), entry.decimals), maxAmount: fmtRaw(BigInt(quote.maxAmountRaw), entry.decimals), discountBps, lock };
  if (quote.terms !== quoteTerms(q)) bad("bad_terms", "the terms text is not the canonical text of the quote.");
  if (!(Date.parse(quote.expiresAt) > now)) bad("quote_expired", "the quote has expired.");
  return quote;
}
/** Right before you open: the fresh price must imply an amount inside the quoted range. reading: { priceE18, observedAtMs } read by YOU from the pinned source (readPrice). */
export function checkQuoteAtPayTime(entry, quote, reading, { discountBps = 0, now = Date.now() } = {}) {
  fresh(entry, reading, now);
  const need = tokenForUsd(toRaw(quote.usd, 6, "usd"), entry.decimals, (reading.priceE18 * BigInt(10000 - discountBps)) / 10000n);
  if (need > BigInt(quote.maxAmountRaw) || need < BigInt(quote.minAmountRaw)) bad("slippage_exceeded", `at the current price the invoice is ${fmtRaw(need, entry.decimals)} ${entry.symbol}, outside the agreed range. Nothing was opened.`);
  return need;
}
export function checkBand(entry, band, reading, now = Date.now()) {
  fresh(entry, reading, now);
  if (reading.priceE18 < p18(band.minPriceUsd) || reading.priceE18 > p18(band.maxPriceUsd)) bad("outside_price_band", `the price is outside the agreed band ${band.minPriceUsd} to ${band.maxPriceUsd} USD. Nothing was opened or funded.`);
}

/** Reads the pinned price source (oracle or Uniswap v4 slot0) with a viem-style publicClient of the price chain. Returns { priceE18, observedAtMs, source }. ETH-quoted pools need `ethUsdE18`. */
export async function readPinnedPrice(entry, publicClient, { ethUsdE18, now = Date.now(), stateView } = {}) {
  const ps = entry.price; if (!ps || ps.kind === "none") bad("price_source_none", `${entry.symbol} has no pinned price source.`);
  if (ps.kind === "oracle") {
    const r = await publicClient.call({ to: ps.address, data: "0xfeaf968c" }); const w = decodeArgs(["uint256", "uint256", "uint256", "uint256", "uint256"], r.data);
    const ans = BigInt.asIntN(256, w[1]); if (ans <= 0n) bad("price_unavailable", "the oracle answer is not positive.");
    return { priceE18: ps.decimals <= 18 ? ans * 10n ** BigInt(18 - ps.decimals) : ans / 10n ** BigInt(ps.decimals - 18), observedAtMs: Number(w[3]) * 1000, source: `oracle ${ps.address} on ${ps.chain}` };
  }
  const sv = ps.stateView || stateView; if (!sv) bad("price_unavailable", "pin price.stateView in the entry.");
  const poolWord = String(ps.poolId).replace(/^0x/, ""), r = await publicClient.call({ to: sv, data: "0xc815641c" + poolWord }), s = decodeArgs(["uint256"], r.data)[0]; if (s <= 0n) bad("price_unavailable", "the pool has no price.");
  const s2 = s * s, Q = 1n << 192n, td = 10n ** BigInt(entry.decimals), qd = 10n ** BigInt(ps.quoteDecimals);
  let p = ps.tokenIsCurrency1 ? (Q * td * E18) / (s2 * qd) : (s2 * td * E18) / (Q * qd);
  if (ps.quote === "eth") { if (!(ethUsdE18 > 0n)) bad("price_unavailable", "an ETH/USD price is needed for this pool."); p = (p * ethUsdE18) / E18; }
  return { priceE18: p, observedAtMs: now, source: `uniswap-v4 pool ${ps.poolId} on ${ps.chain}` };
}

export class ProjectTokens {
  /** opts: { bulls: {chainKey: Bull}, clients: {chainKey: {walletClient, publicClient}}, entries: [pinned entries], api (default https://www.bull.family), fetch, readPrice(entry) }. */
  constructor(opts = {}) {
    this.bulls = opts.bulls || {}; this.clients = opts.clients || {}; this.api = (opts.api || "https://www.bull.family").replace(/\/$/, ""); this.fetch = opts.fetch || globalThis.fetch;
    this.entries = new Map((opts.entries || []).map((e) => [e.id, e])); this.readPrice = opts.readPrice || null; this.now = opts.now || (() => Date.now());
  }
  entry(token) { const t = this.entries.get(String(token)) || [...this.entries.values()].find((e) => low(e.symbol) === low(token)); if (!t) bad("not_pinned", `${token} is not one of your pinned entries. Verify it at GET /api/v1/project-tokens and pass it in entries.`); return t; }
  async #post(body) {
    const r = await this.fetch(this.api + "/api/v1/project-tokens/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new BullTokenError(j?.error?.code || "plan_failed", j?.error?.message || "the plan request failed.", { status: r.status }); return j;
  }
  /** Plan + verify any block. Nothing is sent. */
  async plan(body) {
    const t = this.entry(body.token), p = await this.#post({ ...body, token: t.id });
    if (body.block === "token_family_settlement" && p.bridgeNeeded && p.steps?.length) {
      const sc = body.settlementChain, oc = body.originChain || sc;
      checkProjectBridge(p, { entry: t, from: oc, to: sc, user: p.buyerOrigin, recipient: p.buyer, originChainId: p.steps[0].transaction.chainId, toSolana: sc === "solana", expectMaxRaw: body.maxAmountRaw ?? ((toRaw(body.amount, t.decimals) * 10000n + (10000n - BigInt((t.bridges.find((b) => b.from === oc && b.to === sc) || {}).maxLossBps ?? 0)) - 1n) / (10000n - BigInt((t.bridges.find((b) => b.from === oc && b.to === sc) || {}).maxLossBps ?? 0))).toString() });
      if (p.then?.body?.asset !== t.addresses[sc] && low(p.then?.body?.asset) !== low(t.addresses[sc])) bad("wrong_token", "the plan's agreement asset is not your pinned token on the settlement chain.");
    }
    if (body.block === "usd_invoice_token_paid") { verifyQuote(t, p.quote, { now: this.now() }); if (p.then?.body?.terms !== undefined && !String(p.then.body.terms).startsWith(p.quote.terms)) bad("bad_terms", "the request does not carry the quote terms."); if (low(p.then.body.asset) !== low(t.addresses[body.settlementChain])) bad("wrong_token", "the plan's asset is not your pinned token."); }
    if (body.block === "locked_purchase_discount") verifyQuote(t, p.quote.quote, { discountBps: p.quote.discountBps, lock: p.quote.lock, now: this.now() });
    return p;
  }
  async #price(t) { if (!this.readPrice) bad("no_price_reader", "pass readPrice(entry) (readPinnedPrice with the price chain's publicClient) to run USD or banded blocks."); return this.readPrice(t); }
  /** Block 1. Verifies the plan, then (unless dryRun) sends the bridge steps from clients[originChain], waits for the token on the settlement chain and opens the agreement there with bulls[settlementChain].deal. */
  async settleToken(body, { dryRun = false, arrivalTimeoutMs = 1800000, everyMs = 10000 } = {}) {
    const p = await this.plan({ ...body, block: "token_family_settlement" });
    if (dryRun || !p.bridgeNeeded) { if (dryRun) return p; }
    else {
      if (!p.feasible) bad("not_feasible", "the plan is not feasible: " + p.missing.map((m) => m.message).join(" "), { plan: p });
      const oc = body.originChain, cl = this.clients[oc]; if (!cl?.walletClient || !cl?.publicClient) bad("no_client", `clients.${oc} needs a walletClient and a publicClient.`);
      for (const s of p.steps) { const h = await cl.walletClient.sendTransaction({ to: s.transaction.to, data: s.transaction.data, value: BigInt(s.transaction.value || "0") }); const rc = await cl.publicClient.waitForTransactionReceipt({ hash: h }); if (rc.status !== "success") bad("step_failed", `a ${s.name} step reverted (${h}). Nothing further was sent.`, { plan: p }); }
      const t = this.entry(body.token), sc = this.clients[body.settlementChain]?.publicClient, end = this.now() + arrivalTimeoutMs;
      if (!sc) bad("no_client", `clients.${body.settlementChain} needs a publicClient to confirm the arrival.`);
      const have = async () => BigInt(await sc.readContract({ address: t.addresses[body.settlementChain], abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [p.buyer] }));
      while ((await have()) < BigInt(p.amountRaw)) { if (this.now() > end) bad("arrival_timeout", "the token has not arrived yet. The bridge is not lost: it pays only to your own address. Call settleToken again once it has arrived.", { plan: p }); await new Promise((r) => setTimeout(r, everyMs)); }
    }
    const bull = this.bulls[body.settlementChain]; if (!bull) bad("no_bull", `bulls.${body.settlementChain} is missing.`);
    const { template, chain, ...params } = p.then.body; return bull.deal(template, params);
  }
  /** Block 2: quote, verify, re-read the price, open. */
  async payUsdInvoice(body, { dryRun = false } = {}) {
    const t = this.entry(body.token), p = await this.plan({ ...body, block: "usd_invoice_token_paid" });
    checkQuoteAtPayTime(t, p.quote, await this.#price(t), { now: this.now() });
    if (dryRun) return p; const bull = this.bulls[body.settlementChain]; if (!bull) bad("no_bull", `bulls.${body.settlementChain} is missing.`);
    const { template, chain, ...params } = p.then.body; return bull.deal(template, params);
  }
  /** Block 4: refuses outside the band right before opening. Both sides call assertInBand before they fund. */
  async assertInBand(token, band) { const t = this.entry(token); checkBand(t, band, await this.#price(t), this.now()); return true; }
  async bandedSwap(body, { dryRun = false } = {}) {
    const t = this.entry(body.token), p = await this.plan({ ...body, block: "price_banded_swap" });
    if (low(p.then.body.sellToken) !== low(t.addresses[body.settlementChain])) bad("wrong_token", "the swap sells another token than your pinned one.");
    checkBand(t, p.band, await this.#price(t), this.now()); if (dryRun) return p;
    const bull = this.bulls[body.settlementChain]; if (!bull) bad("no_bull", `bulls.${body.settlementChain} is missing.`);
    const { template, chain, ...params } = p.then.body; return bull.deal(template, params);
  }
  /** Block 3: the slice schedule. Run runSlice(slice) at each notBefore. */
  async accumulate(body) { const p = await this.plan({ ...body, block: "accumulate_in_slices" }); return { ...p, runSlice: (s, o) => this.bandedSwap(s.swap.body, o) }; }
  /** Block 5: quote + payment request + lock request; verified. */
  async lockedPurchase(body) { return this.plan({ ...body, block: "locked_purchase_discount" }); }
}
export const projectTokens = (opts) => new ProjectTokens(opts);
