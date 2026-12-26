// An order in the storefront: one offer, one payment method, one eSIM.
//
//   awaiting_payment → delivered                        (the usual path)
//   awaiting_payment → refund_due                       (paid, but the wholesaler refused definitely)
//   awaiting_payment → procurement_pending → delivered  (paid, profile still allocating: reconcile asks again;
//                                          → refund_due  after a definite refusal or a day of waiting)
//   awaiting_payment → underpaid                        (a push payment below the asked amount)
//   awaiting_payment → expired                          (nothing paid within a day)
//
// The price is fixed when the order is made and the terms (amount, memo, address) when its payment
// intent is made. Signed payments (USDC on Base) allocate before settlement; uncertain outcomes are
// held for reconciliation; pushed payments (TON) and cards (Stripe) are delivered after they arrive — so
// the wholesale balance is checked before an order is accepted at all.
//
// The buyer's way back to the eSIM is the order token: only its hash is stored, and the activation
// code is fetched from the wholesaler when the order page asks, never kept here.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { fulfil, release, transactionIdFor, status as profileStatus } from "../../rails/src/order.js";
import { asSupplier } from "../../rails/src/supplier.js";

const HOLD_MS = 20 * 60_000;           // how long a price and its payment terms hold
const WATCH_MS = 24 * 3_600_000;       // how long a pushed payment is looked for
const CARD_RECHECK_MS = 5 * 60_000;
const DELIVERY_RETRY_MS = 24 * 3_600_000; // how long a paid order waits for its profile before refund_due
const sha = (s) => createHash("sha256").update(s).digest("hex");

/**
 * `supplier`: a rails supplier.js Supplier (an eSIM Access client is wrapped). `events`: a rails
 * webhooks.js emitter — every order that changes status is told to the operator's own systems.
 */
export function createOrders({ db, supplier: configured, railsStore, statusSecret, methods, offersById, now = () => Date.now(), log = console,
                               qr = null, events = { emit() {} }, allocationWaitMs = 45_000 }) {
  const supplier = asSupplier(configured);
  const method = (id) => methods.find((m) => m.id === id && m.enabled());

  async function load(id, token) {
    // Public order APIs always require the buyer's secret, including when the
    // HTTP header was omitted. Trusted webhook lookup is separate below.
    if (typeof token !== "string" || !token) return null;
    const o = await db.get(id);
    if (!o) return null;
    const a = Buffer.from(sha(token));
    const b = Buffer.from(o.token_sha256);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    return o;
  }
  // What the operator's systems hear about an order: never its token, never the activation code.
  const event = (o) => ({
    order_id: o.id, status: o.status, offer_id: o.offer?.offer_id, offer_name: o.offer?.name, price_usd: (o.price_cents / 100).toFixed(2),
    cost_usd: o.cost_usd ?? null, method: o.method, payment: o.payment ?? null, esim_tran_no: o.delivery?.esim_tran_no ?? null,
    error: o.error ?? null, created_at: o.created_at,
  });
  async function save(o) {
    const before = await db.get(o.id);
    await db.put(o.id, o);
    if (!before) events.emit("order.created", event(o));
    else if (before.status !== o.status) events.emit(`order.${o.status}`, event(o));
    else if (before.payment?.stripe_status !== o.payment?.stripe_status
      || before.payment?.refunded_cents !== o.payment?.refunded_cents)
      events.emit("order.payment_changed", event(o));
  }

  /** What the buyer's page shows; never the token, never the wholesale cost. */
  function view(o) {
    return {
      id: o.id, status: o.status, method: o.method, created_at: o.created_at, expires_at: o.expires_at,
      price_usd: (o.price_cents / 100).toFixed(2), offer: o.offer, intent: o.intent ?? null,
      payment: o.payment ? { ref: o.payment.ref, tx: o.payment.tx ?? null,
        ...(o.payment.stripe_status && { status: o.payment.stripe_status, refunded_cents: o.payment.refunded_cents }),
      } : null,
      claim: o.claim ? { hash: o.claim.hash, confirming: Boolean(o.claim.confirming) } : null,
      error: o.error ?? null,
    };
  }

  // A payment that is final (card, claimed or pushed transfer) whose profile the wholesaler has
  // bought but not finished allocating — or a supplier that is down for a moment — waits in
  // procurement_pending and reconcile() asks again with the SAME payment (fulfil() is idempotent
  // on it, so nothing is bought twice). Until 2026-11-11 it became a terminal refund_due after
  // the 45 s allocation wait, with the eSIM already bought and no loop retrying the delivery
  // (audit desks-stripe-1). Only a definite refusal still means refund_due.
  async function deliverOrHold(o, ref, maxWaitMs = allocationWaitMs) {
    try { await deliver(o, ref, maxWaitMs); delete o.error; delete o.delivery_retry; }
    catch (err) {
      if (err?.code === "allocation_pending" || err?.retryable) {
        o.status = "procurement_pending";
        o.error = err.code || "allocation_pending";
        o.delivery_retry = o.delivery_retry || { since_ms: now(), ref };
      } else {
        o.status = "refund_due";
        o.error = err?.code || "delivery_failed";
      }
    }
  }

  async function deliver(o, ref, maxWaitMs = allocationWaitMs) {
    // The cost the order was quoted at: a plan whose price moved since is refused, not charged.
    const cost = o.cost_usd ?? (o.wholesale_units ? o.wholesale_units / 10_000 : undefined);
    const { delivery } = await fulfil({ supplier, store: railsStore, secret: statusSecret,
                                        offer: { ...o.offer, _cost_usd: cost }, paymentRef: ref,
                                        maxWaitMs, now });
    o.delivery = { esim_tran_no: delivery.esim_tran_no, status_token: delivery.status_token };
    o.status = "delivered";
    o.delivered_at = new Date(now()).toISOString();
    return delivery;
  }

  async function applyCardPayment(o, paid, reconciledStatus = "paid") {
    if (o.checkout?.session !== paid.session || (o.payment && o.payment.ref !== paid.ref))
      return { error: "payment_order_mismatch" };
    if ((await db.all()).some(x => x.id !== o.id && x.payment?.ref === paid.ref)) return { error: "used" };
    o.payment = { ref: paid.ref, amount_cents: paid.amountCents };
    if (reconciledStatus !== "paid") {
      o.status = reconciledStatus;
      await save(o);
      return { order: view(o) };
    }
    await save(o);
    if (paid.amountCents < o.price_cents) {
      o.status = "underpaid";
    } else {
      await deliverOrHold(o, paid.ref);
    }
    await save(o);
    return { order: view(o) };
  }

  // One writer for this store: payment reservation and delivery must not race a watcher or webhook.
  // The JSON backend supports one server process per data directory (no replicas sharing files).
  const api = {
    view,

    /** A new order for an offer and a method; the price holds for 20 minutes. */
    async create({ offerId, methodId, asset }) {
      const offer = offersById(offerId);
      if (!offer) return { error: "unknown_offer" };
      const m = method(methodId);
      if (!m) return { error: "unknown_method" };
      // A pushed payment cannot be refused once sent, so the wholesaler must be able to deliver first.
      let bal;
      try { bal = await supplier.balance(); } catch { return { error: "temporarily_unavailable" }; }
      if (bal && !(bal.usd >= offer._cost_usd)) return { error: "temporarily_unavailable" };   // null: no balance to watch
      const id = randomBytes(12).toString("base64url");
      const token = randomBytes(24).toString("base64url");
      const { _cost_usd, ...publicOffer } = offer;
      const o = {
        id, token_sha256: sha(token), status: "awaiting_payment", method: m.id,
        memo: `ESIM-${id.slice(0, 10).toUpperCase().replace(/[^A-Z0-9]/g, "X")}`,
        offer: publicOffer, price_cents: Math.round(Number(offer.price.usd) * 100), cost_usd: _cost_usd,
        created_at: new Date(now()).toISOString(), created_ms: now(), expires_at: now() + HOLD_MS,
        checkout_binding_required: true,
      };
      o.intent = m.kind === "redirect" ? null : await m.intent(o, { asset });
      // An exact-amount method (Tron) tells orders apart by amount: no two open orders may ask the same.
      if (o.intent?.exact) {
        const open = (await db.all()).filter((x) => x.method === m.id
          && (x.status === "awaiting_payment" || now() - x.created_ms <= WATCH_MS + 60_000));
        for (let i = 0; i < 8 && open.some((x) => x.intent?.units === o.intent.units); i++) o.intent = await m.intent(o, { asset });
        if (open.some((x) => x.intent?.units === o.intent.units)) return { error: "temporarily_unavailable" };
      }
      if (o.intent?.typed_data?.message?.validBefore) {
        o.expires_at = Math.min(o.expires_at, Number(o.intent.typed_data.message.validBefore) * 1000);
      }
      // A QR code of the payment link for wallets on another device.
      if (o.intent?.uri && qr) o.intent.qr = await qr(o.intent.uri).catch(() => null);
      await save(o);
      return { order: view(o), token };
    },

    async get(id, token) {
      const o = await load(id, token);
      if (!o) return null;
      const out = view(o);
      if (o.status === "delivered" && o.delivery) {
        try {
          out.esim = await profileStatus({ supplier, secret: statusSecret, esimTranNo: o.delivery.esim_tran_no,
                                           token: o.delivery.status_token });
        } catch (err) {
          out.esim = null;
          out.esim_error = err.code === "not_found" ? "not_found" : "supplier_unavailable";
        }
      }
      return out;
    },

    /** Signed methods: verify, deliver, then settle; an uncertain settlement is held for reconciliation. */
    async authorize(id, token, submission) {
      const o = await load(id, token);
      if (!o) return { error: "not_found" };
      if (o.status !== "awaiting_payment") return { error: "not_awaiting_payment", order: view(o) };
      if (now() > o.expires_at) { o.status = "expired"; await save(o); return { error: "expired", order: view(o) }; }
      const m = method(o.method);
      if (!m || m.kind !== "authorize") return { error: "wrong_method" };
      const v = await m.verify(o, submission);
      if (!v.ok) return { error: v.reason };
      if (m.prepare) {
        try { o.reconciliation = await m.prepare(o, v); }
        catch { return { error: "reconciliation_unavailable", order: view(o) }; }
      }
      // Own the supplier purchase before calling it. A timeout or process exit
      // must remain visible to the worker even when the buyer never comes back.
      o.status = "procurement_pending";
      o.payment = { ref: v.ref, payer: v.payer, tx: null };
      await save(o);
      try {
        await deliver(o, v.ref);
      } catch (err) {
        o.error = err.code || "delivery_failed";
        await save(o);
        return { error: o.error, order: view(o) };          // nothing settled: the buyer pays nothing
      }
      // Durable before money moves. A crash/timeout must never turn into an automatic second charge.
      o.status = "settlement_pending";
      o.payment = { ref: v.ref, payer: v.payer, tx: null };
      await save(o);
      let s;
      try { s = await m.settle(o, v); }
      catch { s = { ok: false, reason: "settlement_unknown" }; }
      if (!s.ok) {
        // A failure response can mean "already settled", or a lost response after a transfer.
        // Keep the profile and reservation for reconciliation; do not cancel or ask the buyer to pay twice.
        o.error = `settlement_pending:${s.reason}`;
        await save(o);
        return { error: "settlement_pending", order: view(o) };
      }
      o.status = "delivered";
      delete o.error;
      o.payment = { ref: v.ref, payer: v.payer, tx: s.tx };
      await save(o);
      return { order: view(o) };
    },

    /**
     * Hash-proved methods (EVM tokens): the buyer's wallet — or the buyer, pasting it — names the
     * transaction that paid. One transaction pays one order; the watcher keeps checking a claim
     * that is not confirmed yet.
     */
    async claim(id, token, hash, proof) {
      const o = await load(id, token);
      if (!o) return { error: "not_found" };
      const m = method(o.method);
      // A transfer sent in time can be named late: the page was closed, the wallet was slow. An expired
      // order opens again for its claim; a claim that proves wrong lets the watcher expire it once more.
      if (o.status !== "awaiting_payment" && !(o.status === "expired" && m?.kind === "claim")) return { order: view(o) };
      if (!m || m.kind !== "claim") return { error: "wrong_method" };
      const h = String(hash || "").trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(h)) return { error: "not_a_hash" };
      const taken = (await db.all()).some((x) => x.id !== o.id && String(x.payment?.ref || "").endsWith(`:${h}`));
      if (taken) return { error: "used" };
      const owner = await m.claimOwner(o.intent, h, proof);
      if (!owner) return { error: "payer_signature_required" };
      o.status = "awaiting_payment";
      o.claim = { hash: h, at: now(), payer: owner };
      await save(o);
      return this.checkClaim(o);
    },

    async checkClaim(o) {
      if (!o.claim?.payer) { delete o.claim; await save(o); return { error: "payer_signature_required", order: view(o) }; }
      let r;
      try { r = await method(o.method).verify(o.intent, o.claim.hash, { since: o.created_ms - 10 * 60_000, payer: o.claim.payer }); }
      catch { return { order: view(o) }; }                       // the network did not answer: try again later
      if (r.status === "pending") { o.claim.confirming = Boolean(r.confirming); await save(o); return { order: view(o) }; }
      if (r.status !== "paid") {
        const reason = r.status === "failed" ? "failed" : r.reason || "wrong";
        delete o.claim;
        await save(o);
        return { error: reason, order: view(o) };
      }
      if (r.payer?.toLowerCase() !== o.claim.payer.toLowerCase()) {
        delete o.claim; await save(o); return { error: "wrong_payer", order: view(o) };
      }
      if ((await db.all()).some(x => x.id !== o.id && x.payment?.ref === r.ref)) return { error: "used" };
      o.payment = { ref: r.ref, payer: r.payer, units: r.units };
      await save(o);
      delete o.claim;
      await deliverOrHold(o, r.ref);
      await save(o);
      return { order: view(o) };
    },

    /** TON Connect needs the buyer's address for a USD₮ transfer: the message for this order. */
    async tonMessage(id, token, buyer) {
      const o = await load(id, token);
      if (!o || o.method !== "ton" || o.intent?.asset !== "USDT") return { error: "not_found" };
      return { message: await method("ton").jettonMessage(o.intent, buyer, o.expires_at) };
    },

    /** Resume uncertain signed payments after a lost response or process restart. No second charge. */
    async reconcile() {
      // Final payments still waiting for their profile (deliverOrHold): ask again, give up after a day.
      for (const o of (await db.all()).filter(x => x.status === "procurement_pending" && x.delivery_retry)) {
        await deliverOrHold(o, o.delivery_retry.ref, 0);   // no waiting here: every other order is behind this one
        if (o.status === "procurement_pending" && now() - o.delivery_retry.since_ms > DELIVERY_RETRY_MS) {
          o.status = "refund_due";
          o.error = "allocation_timeout";
        }
        await save(o);
      }
      for (const o of (await db.all()).filter(x => ["procurement_pending", "settlement_pending"].includes(x.status)
                                                  && !x.delivery_retry)) {
        const m = methods.find(m => m.id === o.method); // Read-only recovery also works when new sales are disabled.
        if (!m?.reconcile || !o.reconciliation) continue;
        const r = o.reconciliation.outcome || await m.reconcile(o.reconciliation);
        if (r.nextBlock) o.reconciliation.nextBlock = r.nextBlock;
        o.reconciliation.last_check = new Date(now()).toISOString();
        o.reconciliation.reason = r.reason ?? null;
        if (r.status === "paid") {
          if (!o.delivery) {
            try { await deliver(o, o.payment.ref, 0); }
            catch (err) {
              o.status = "procurement_pending";
              o.error = err.code || "allocation_pending";
              await save(o);
              continue;
            }
          }
          o.payment.tx = r.transaction;
          o.status = "delivered";
          o.reconciliation.outcome = r;
          delete o.error;
          await save(o);
        } else if (r.status === "unpaid") {
          // Durable before cancelling. A crash resumes cancellation, not another payment.
          o.reconciliation.outcome = r;
          await save(o);
          try {
            const transactionId = transactionIdFor(o.payment.ref);
            const intent = await railsStore.get(transactionId);
            // A crash before the durable supplier intent issued no purchase.
            const released = !intent && o.status === "procurement_pending"
              ? true : await release({ supplier, store: railsStore, transactionId });
            if (!released) { o.error = "cancellation_pending"; await save(o); continue; }
            delete o.delivery;
            o.status = "payment_failed";
            o.error = r.reason;
          } catch { o.error = "cancellation_pending"; }
          await save(o);
        } else { await save(o); }
      }
    },

    /** Pushed methods: look for each open order's payment and deliver the paid ones. */
    async watch() {
      const all = await db.all();
      // Bound card orders expire only after Stripe confirms expiry and nonpayment.
      // Include orders previously expired by the storefront before this check existed.
      const cards = methods.find(m => m.id === "stripe");
      const cardOrders = all.filter(x => x.method === "stripe" && x.checkout?.session
        && ["awaiting_payment", "expired"].includes(x.status) && !x.checkout.confirmed_expired
        && now() >= x.expires_at && now() - (x.checkout.last_checked_ms || 0) >= CARD_RECHECK_MS);
      cardOrders.sort((a, b) => (a.checkout.last_checked_ms || 0) - (b.checkout.last_checked_ms || 0));
      for (const o of cardOrders.slice(0, 1)) {
        if (!cards?.checkoutStatus) break;
        o.checkout.last_checked_ms = now();
        await save(o);
        let result;
        try { result = await cards.checkoutStatus(o); } catch { continue; }
        if (result.paid) {
          await applyCardPayment(o, result.paid, result.status);
        } else if (result.status === "expired" && !o.payment) {
          o.status = "expired";
          o.checkout.confirmed_expired = true;
          await save(o);
        }
      }
      // Pending chain claims and bound card sessions keep their own lifecycle; a pushed payment gets a last look below.
      for (const o of all.filter((x) => x.status === "awaiting_payment" && !x.claim && method(x.method)?.kind !== "push"
        && !(x.method === "stripe" && x.checkout?.session) && now() - x.created_ms > WATCH_MS)) {
        o.status = "expired";
        await save(o);
      }
      // Claimed EVM transfers: confirm them, or drop a claim that turned out wrong.
      for (const o of all.filter((x) => x.status === "awaiting_payment" && x.claim && method(x.method)?.kind === "claim")) {
        await this.checkClaim(o);
      }
      const open = all.filter((o) => o.status === "awaiting_payment" && method(o.method)?.kind === "push");
      for (const o of open) {
        // Its day is over only when the network, asked after that day, shows no payment: one sent in the last
        // minutes, or while the store or the network's API was down, is still this order's payment.
        const over = now() - o.created_ms > WATCH_MS;
        const expire = async () => { if (over) { o.status = "expired"; await save(o); } };
        if (!o.intent) { await expire(); continue; }
        let found;
        try { found = await method(o.method).find(o.intent, { since: o.created_ms - 60_000 }); } catch { continue; }
        if (found.status === "pending" || !found.ref
          || (await db.all()).some(x => x.id !== o.id && x.payment?.ref === found.ref)) { await expire(); continue; }
        o.payment = { ref: found.ref, payer: found.payer, units: found.units };
        await save(o);
        if (found.status === "underpaid") { o.status = "underpaid"; await save(o); continue; }
        await deliverOrHold(o, found.ref);
        await save(o);
      }
    },

    /** Stripe's webhook: a paid checkout delivers its order. */
    async cardPaid(rawBody, signature) {
      const m = method("stripe");
      if (!m) return { error: "unknown_method" };
      const paid = m.paidFromWebhook(rawBody, signature);
      if (!paid) return { ignored: true };
      if (paid.error) return { error: paid.error };
      if (paid.reversal) {
        const o = (await db.all()).find(row => row.method === "stripe" && row.payment?.ref === paid.ref);
        if (!o) return { ignored: true };
        if (!o.checkout?.session) return { error: "payment_reconciliation_pending" };
        let current;
        try { current = await m.checkoutStatus(o); }
        catch { return { error: "payment_reconciliation_pending" }; }
        if (!current.paid || current.paid.ref !== paid.ref
          || (o.payment.amount_cents != null && current.paid.amountCents !== o.payment.amount_cents))
          return { error: "payment_reconciliation_pending" };
        // Preserve the eSIM delivery record. The charge lifecycle is independent.
        o.payment = { ...o.payment, stripe_status: current.status, refunded_cents: current.refundedCents };
        if (!o.delivery && current.status !== "paid") o.status = current.status;
        await save(o);
        return { order: view(o) };
      }
      const o = await db.get(paid.orderId);
      if (!o || !["awaiting_payment", "expired"].includes(o.status)) return { ignored: true };
      // An event from another payment link/session in the same Stripe account
      // must never fulfil an order merely by naming its public order ID.
      if (o.method !== "stripe") return { error: "payment_order_mismatch" };
      if (!o.checkout?.session && !o.checkout_binding_required) {
        // Old versions returned the checkout URL without storing its session.
        // Reconcile only those legacy records; new orders always require the
        // exact binding saved before the URL is handed to the buyer.
        let recovered;
        try { recovered = await m.recoverCheckout(o, paid); }
        catch { return { error: "payment_reconciliation_pending" }; }
        if (!recovered) return { error: "payment_order_mismatch" };
        o.checkout = { session: paid.session };
        o.checkout_binding_required = true;
        await save(o);
      }
      if (o.status === "expired" && o.checkout?.session === paid.session) {
        // A late event is a snapshot. Stripe may have since refunded the payment.
        let current;
        try { current = await m.checkoutStatus(o); }
        catch { return { error: "payment_reconciliation_pending" }; }
        if (!current.paid) return { error: "payment_reconciliation_pending" };
        if (current.paid.ref !== paid.ref || current.paid.amountCents !== paid.amountCents)
          return { error: "payment_order_mismatch" };
        return applyCardPayment(o, current.paid, current.status);
      }
      return applyCardPayment(o, paid);
    },

    /** Cards: the Checkout Session to send the buyer to. */
    async cardCheckout(id, token, orderUrl) {
      const o = await load(id, token);
      if (!o || o.method !== "stripe" || o.status !== "awaiting_payment") return { error: "not_found" };
      const m = method("stripe");
      if (!m) return { error: "unknown_method" };
      if (o.checkout?.session) {
        const existing = await m.checkoutStatus(o);
        return existing.redirect ? { redirect: existing.redirect } : { error: "checkout_unavailable" };
      }
      const checkout = await m.intent(o, { orderUrl });
      if (typeof checkout.session !== "string" || !checkout.session) return { error: "checkout_unavailable" };
      o.checkout = { session: checkout.session };
      await save(o);
      return { redirect: checkout.redirect };
    },
  };
  let queue = Promise.resolve();
  const exposed = { view: api.view, get: api.get.bind(api) };
  for (const name of ["create", "authorize", "claim", "tonMessage", "watch", "reconcile", "cardPaid", "cardCheckout"]) {
    exposed[name] = (...args) => {
      const run = queue.then(() => api[name](...args));
      queue = run.catch(() => {});
      return run;
    };
  }
  return exposed;
}

/** Orders in one JSON file, written whole and atomically. Enough for a shop's first thousands of orders. */
export function jsonDb(path, fs) {
  let chain = Promise.resolve();
  const read = async () => { try {
    const data = JSON.parse(await fs.readFile(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("order store must be a JSON object");
    return data;
  } catch (err) { if (err.code === "ENOENT") return {}; throw err; } };
  return {
    get: async (id) => (await read())[id] ?? null,
    all: async () => Object.values(await read()),
    put: (id, value) => {
      chain = chain.catch(() => {}).then(async () => {
        const all = await read();
        all[id] = value;
        await fs.writeFile(`${path}.tmp`, JSON.stringify(all), { mode: 0o600 });
        await fs.rename(`${path}.tmp`, path);
      });
      return chain;
    },
  };
}
