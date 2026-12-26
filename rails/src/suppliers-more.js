// Ready supplier adapters for two more wholesale platforms an existing operator may already buy
// from. Both were written against the platforms' published API references (read 2026-10-14) and
// tested against responses shaped like their documented examples; neither has run against a live
// account of the kit's authors yet — run `scripts/catalog.mjs` and one cancelled test order first.
//
//   Airalo Partner API   SUPPLIER=airalo   AIRALO_CLIENT_ID_FILE, AIRALO_CLIENT_SECRET_FILE[, AIRALO_BASE_URL]
//   eSIM Go API v2.5     SUPPLIER=esimgo   ESIMGO_API_KEY_FILE[, ESIMGO_BASE_URL]
//
// Neither platform takes an idempotency key on its orders, so each adapter remembers the orders it
// placed by transactionId. When an order's answer was lost (a timeout, a 5xx, a restart) it may have
// been placed and paid for, so it is never simply sent again: Airalo keeps the transactionId as the
// order's description and is asked for it first; eSIM Go keeps nothing of ours, so the order stays
// "order_unknown" for the operator to look up in its console. Each also refuses an order whose cost
// no longer matches its last catalogue.
import { SupplierError } from "./supplier.js";
import { stripTrailingSlashes } from "./trim.js";

const MIB = 1024 * 1024;
const iso2 = (c) => String(c || "").toUpperCase();
const isIso2 = (c) => /^[A-Z]{2}$/.test(c);

// An order that is not in the supplier's list yet may still be on its way there. Only after this long
// does its absence mean it was never placed.
const LOOKUP_SETTLE_MS = 2 * 60_000;

/**
 * `find(transactionId)` → the order the supplier has for it, or null; absent when the supplier cannot be asked.
 */
function guard({ now, find = null }) {
  const placed = new Map();          // transactionId → Promise<{orderRef}>
  const unanswered = new Map();      // transactionId → when an order was sent and no answer came
  const costs = new Map();           // planId → cost_usd from the last catalogue
  return {
    remember(plans) { costs.clear(); for (const p of plans) costs.set(p.id, p.cost_usd); return plans; },
    async checkCost(planId, costUsd, catalog) {
      // After a restart the first order may come before the first quote. Nothing is ordered if this fails.
      if (!costs.size) await catalog().catch((err) => { throw Object.assign(err, { notPlaced: true }); });
      if (!costs.has(planId)) throw new SupplierError("unknown_plan", "the plan is not in the catalogue");
      if (Number.isFinite(costUsd) && Math.abs(costs.get(planId) - costUsd) > 1e-9) {
        throw new SupplierError("price_changed", "the plan's cost changed since the quote");
      }
    },
    /** The order for `transactionId`: the one already placed, the one the supplier has, or a new one. */
    once(transactionId, { attemptedAt, resolveOnly = false }, place) {
      if (!placed.has(transactionId)) {
        const p = (async () => {
          const since = Math.max(Number(attemptedAt) || 0, unanswered.get(transactionId) || 0);
          if (since) {
            const known = find ? await find(transactionId) : null;
            if (known) return known;
            if (!find || now() - since < LOOKUP_SETTLE_MS) {
              throw new SupplierError("order_unknown", "an earlier order for this payment got no answer; it is not sent again until its outcome is known", { retryable: true });
            }
          }
          if (resolveOnly) return { orderRef: null, notPlaced: true };
          try { return await place(); } catch (err) {
            if (err instanceof SupplierError && err.retryable && !err.notPlaced) unanswered.set(transactionId, now());
            else unanswered.delete(transactionId);
            throw err;
          }
        })();
        placed.set(transactionId, p);
        // Only an order that exists is remembered; a failure, or "never placed", is asked about again.
        p.then((o) => { if (!o.orderRef) placed.delete(transactionId); }, () => placed.delete(transactionId));
      }
      return placed.get(transactionId);
    },
  };
}

async function readJson(res) { try { return await res.json(); } catch { return null; } }
function failure(res, doc, what) {
  const msg = typeof doc?.meta?.message === "string" ? doc.meta.message : typeof doc?.message === "string" ? doc.message : `HTTP ${res.status}`;
  return new SupplierError(`${what}_${res.status}`, msg.slice(0, 200), { status: res.status, retryable: res.status === 429 || res.status >= 500, notPlaced: res.status === 429 });
}

// ── Airalo ───────────────────────────────────────────────────────────────────────────────────────
// POST /v2/token (form: client_id, client_secret, grant_type=client_credentials) → data.access_token
// GET  /v2/packages → data[] (country) → operators[] → packages[] {id, type, net_price, amount (MB), day, is_unlimited}
// POST /v2/orders (multipart: quantity, package_id, type=sim, description) → data {id, code, sims[] {iccid, lpa, matching_id, qrcode, qrcode_url, direct_apple_installation_url, apn_value}}
// GET  /v2/orders?filter[description]=… (a LIKE search) &include=sims → data[] {id, description, sims[]}; GET /v2/orders/{id}?include=sims → data {…}
// GET  /v2/sims/{iccid} → data {…the sim, simable: the order}; GET /v2/sims/{iccid}/usage → data {remaining, total (MB), expired_at, status}
// POST /v2/refund (multipart: iccids[], reason, notes) → 202; reviewed by Airalo, credited as Airalo credit
export function airaloSupplier({ clientId, clientSecret, base = "https://partners-api.airalo.com", fetchImpl = globalThis.fetch,
                                 now = () => Date.now(), timeoutMs = 30_000 }) {
  if (!clientId || !clientSecret) throw new Error("Airalo needs a client id and a client secret");
  const root = stripTrailingSlashes(base);
  const g = guard({ now, find: findOrder });
  const byOrder = new Map();         // order id → sims from the order answer
  let token = null;

  async function auth() {
    if (token && token.until > now() + 60_000) return token.value;
    const res = await fetchImpl(`${root}/v2/token`, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => { throw new SupplierError("unreachable", "Airalo did not answer", { retryable: true, notPlaced: true }); });
    const doc = await readJson(res);
    // Without a token no order is sent.
    if (!res.ok || !doc?.data?.access_token) throw Object.assign(failure(res, doc, "airalo_token"), { notPlaced: true });
    // Airalo allows 3 token requests a minute: the token is kept until shortly before it expires.
    token = { value: doc.data.access_token, until: now() + Math.min(Number(doc.data.expires_in) || 86_400, 86_400) * 1000 };
    return token.value;
  }
  async function call(method, path, form) {
    const headers = { accept: "application/json", authorization: `Bearer ${await auth()}` };
    let body;
    if (form) { body = new FormData(); for (const [k, v] of Object.entries(form)) [].concat(v).forEach((x) => body.append(k, String(x))); }
    const res = await fetchImpl(`${root}${path}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) })
      .catch(() => { throw new SupplierError("unreachable", "Airalo did not answer", { retryable: true }); });
    const doc = await readJson(res);
    if (!res.ok) throw failure(res, doc, "airalo");
    return doc?.data;
  }
  const profileOf = (sim, extra = {}) => ({
    profileId: String(sim.iccid), orderRef: extra.orderRef ?? (sim.simable?.id != null ? String(sim.simable.id) : null),
    activationCode: sim.qrcode || (sim.lpa && sim.matching_id ? `LPA:1$${sim.lpa}$${sim.matching_id}` : null),
    iccid: String(sim.iccid), qrCodeUrl: sim.qrcode_url || null, installUrl: sim.direct_apple_installation_url || null,
    apn: sim.apn_value || null, ...extra.usage,
  });
  const remembered = (d, orderRef) => {
    const list = (Array.isArray(d?.sims) ? d.sims : []).filter((s) => s?.iccid).map((s) => profileOf(s, { orderRef }));
    if (list.length) byOrder.set(orderRef, list);
    return list;
  };
  async function findOrder(transactionId) {
    const list = await call("GET", `/v2/orders?${new URLSearchParams({ "filter[description]": transactionId, include: "sims", limit: "10" })}`);
    if (!Array.isArray(list)) throw new SupplierError("bad_answer", "Airalo's order list is unreadable", { retryable: true });
    const d = list.find((o) => o?.id != null && String(o.description ?? "").includes(transactionId));
    if (!d) return null;
    remembered(d, String(d.id));
    return { orderRef: String(d.id) };
  }

  const self = {
    kind: "airalo",
    async catalog() {
      const data = await call("GET", "/v2/packages");
      const plans = [];
      for (const place of Array.isArray(data) ? data : []) {
        for (const op of place.operators || []) {
          const countries = (op.countries?.length ? op.countries.map((c) => iso2(c.country_code)) : [iso2(place.country_code)]).filter(isIso2);
          if (!countries.length) continue;
          const networks = (op.coverages || []).map((c) => ({ country: String(c.name || c.code || ""),
            operators: (c.networks || []).map((n) => ({ name: String(n.name || ""), type: [].concat(n.types || []).join("/") })) }));
          for (const pkg of op.packages || []) {
            if (pkg.type !== "sim" || pkg.is_unlimited || !(pkg.amount > 0) || !(pkg.day > 0)) continue;
            const cost = Number(pkg.prices?.net_price?.USD ?? pkg.net_price);
            if (!(cost > 0)) continue;
            plans.push({ id: String(pkg.id), name: `${place.title || op.title} ${pkg.title || ""}`.trim().slice(0, 120), countries,
              kind: countries.length > 60 ? "global" : countries.length > 1 ? "region" : "country",
              data_bytes: Math.round(Number(pkg.amount) * MIB), days: Number(pkg.day), speed: "", networks,
              top_up: Boolean(op.rechargeability), unused_valid_days: Number(op.install_window_days) || null, cost_usd: cost });
          }
        }
      }
      return g.remember(plans);
    },
    async order({ transactionId, planId, costUsd, attemptedAt, resolveOnly }) {
      return g.once(transactionId, { attemptedAt, resolveOnly }, async () => {
        await g.checkCost(planId, costUsd, self.catalog);
        const d = await call("POST", "/v2/orders", { quantity: 1, package_id: planId, type: "sim", description: transactionId });
        const orderRef = String(d?.id ?? d?.code ?? "");
        if (!orderRef) throw new SupplierError("bad_answer", "Airalo's order answer has no id", { retryable: true });
        remembered(d, orderRef);
        return { orderRef };
      });
    },
    async profiles({ orderRef, profileId }) {
      if (orderRef) {
        // The order's answer had the sims; after a restart they are read from the order again.
        return byOrder.get(String(orderRef))
          ?? remembered(await call("GET", `/v2/orders/${encodeURIComponent(orderRef)}?include=sims`), String(orderRef));
      }
      const sim = await call("GET", `/v2/sims/${encodeURIComponent(profileId)}?include=order`);
      if (!sim?.iccid) return [];
      let usage = {};
      try {
        const u = await call("GET", `/v2/sims/${encodeURIComponent(profileId)}/usage`);
        usage = { state: u.status ?? null, installed: u.status && u.status !== "NOT_ACTIVE", expires: u.expired_at ?? null,
                  dataTotalBytes: u.is_unlimited ? null : Math.round(Number(u.total) * MIB),
                  dataUsedBytes: u.is_unlimited ? 0 : Math.max(0, Math.round((Number(u.total) - Number(u.remaining)) * MIB)) };
      } catch { /* usage is rate limited: the profile still answers */ }
      return [profileOf(sim, { usage })];
    },
    async cancel({ profileId }) {
      await call("POST", "/v2/refund", { "iccids[]": [profileId], reason: "OTHERS", notes: "Unused: the buyer's payment did not settle." });
      return true;
    },
    async balance() { return null; },   // not checked: keep the Airalo account funded
  };
  return self;
}

// ── eSIM Go ──────────────────────────────────────────────────────────────────────────────────────
// X-API-Key header. GET /catalogue?page&perPage → bundles {name, description, countries[{iso}], dataAmount (MB), duration, speed[], unlimited, price}
// POST /orders {type: "transaction", assign: true, order: [{type: "bundle", quantity: 1, item, allowReassign: false}]}
//   → {orderReference, order[{esims[{iccid, matchingId, smdpAddress}]}]}
// GET /orders/{orderReference} → the same shape, order[].esims[] included
// GET /esims/{iccid} → {iccid, matchingId, smdpAddress, appleInstallUrl, firstInstalledDateTime, state}
// GET /esims/{iccid}/bundles → bundles[{name, assignments[{id, initialQuantity, remainingQuantity (bytes), bundleState, startTime, endTime}]}]
// DELETE /esims/{iccid}/bundles/{name}?refundToBalance=true&offerId=…  (refunds must be enabled by eSIM Go)
export function esimGoSupplier({ apiKey, base = "https://api.esim-go.com/v2.5", fetchImpl = globalThis.fetch, timeoutMs = 30_000, perPage = 200, now = () => Date.now() }) {
  if (!apiKey) throw new Error("eSIM Go needs an API key");
  const root = stripTrailingSlashes(base);
  const g = guard({ now });
  const byOrder = new Map();
  async function call(method, path, json) {
    const res = await fetchImpl(`${root}${path}`, {
      method, headers: { "X-API-Key": apiKey, accept: "application/json", ...(json ? { "content-type": "application/json" } : {}) },
      body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => { throw new SupplierError("unreachable", "eSIM Go did not answer", { retryable: true }); });
    const doc = await readJson(res);
    if (!res.ok) throw failure(res, doc, "esimgo");
    return doc;
  }
  const code = (smdp, matching) => (smdp && matching ? `LPA:1$${smdp}$${matching}` : null);
  const remembered = (d, orderRef) => {
    const list = (Array.isArray(d?.order) ? d.order : []).flatMap((o) => o?.esims || []).filter((e) => e?.iccid)
      .map((e) => ({ profileId: String(e.iccid), orderRef, iccid: String(e.iccid), activationCode: code(e.smdpAddress, e.matchingId) }));
    if (list.length) byOrder.set(orderRef, list);
    return list;
  };

  const self = {
    kind: "esimgo",
    async catalog() {
      const plans = [];
      for (let page = 1; page <= 100; page++) {
        const d = await call("GET", `/catalogue?page=${page}&perPage=${perPage}`);
        const bundles = Array.isArray(d) ? d : Array.isArray(d?.bundles) ? d.bundles : [];
        for (const b of bundles) {
          const countries = (b.countries || []).map((c) => iso2(c.iso)).filter(isIso2);
          if (b.unlimited || !countries.length || !(b.dataAmount > 0) || !(b.duration > 0) || !(Number(b.price) > 0)) continue;
          plans.push({ id: String(b.name), name: String(b.description || b.name).slice(0, 120), countries,
            kind: countries.length > 60 ? "global" : countries.length > 1 ? "region" : "country",
            data_bytes: Math.round(Number(b.dataAmount) * MIB), days: Number(b.duration),
            speed: [].concat(b.speed || []).join("/"), networks: [], top_up: true, unused_valid_days: null, cost_usd: Number(b.price) });
        }
        const pages = Number(d?.pageCount);
        if (bundles.length < perPage || (pages && page >= pages)) break;
      }
      return g.remember(plans);
    },
    async order({ transactionId, planId, costUsd, attemptedAt, resolveOnly }) {
      return g.once(transactionId, { attemptedAt, resolveOnly }, async () => {
        await g.checkCost(planId, costUsd, self.catalog);
        const d = await call("POST", "/orders", { type: "transaction", assign: true,
          order: [{ type: "bundle", quantity: 1, item: planId, allowReassign: false }] });
        const orderRef = String(d?.orderReference || "");
        if (!orderRef) throw new SupplierError("bad_answer", "eSIM Go's order answer has no orderReference", { retryable: true });
        remembered(d, orderRef);
        return { orderRef };
      });
    },
    async profiles({ orderRef, profileId }) {
      if (orderRef) {
        return byOrder.get(String(orderRef)) ?? remembered(await call("GET", `/orders/${encodeURIComponent(orderRef)}`), String(orderRef));
      }
      const e = await call("GET", `/esims/${encodeURIComponent(profileId)}`);
      if (!e?.iccid) return [];
      let a = null;
      try { a = (await call("GET", `/esims/${encodeURIComponent(profileId)}/bundles`))?.bundles?.[0]?.assignments?.[0] ?? null; } catch { a = null; }
      const total = Number(a?.initialQuantity), left = Number(a?.remainingQuantity);
      return [{ profileId: String(e.iccid), orderRef: null, iccid: String(e.iccid), activationCode: code(e.smdpAddress, e.matchingId),
        installUrl: e.appleInstallUrl || null, state: a?.bundleState ?? e.state ?? null, installed: Boolean(e.firstInstalledDateTime),
        dataTotalBytes: Number.isFinite(total) ? total : null, dataUsedBytes: Number.isFinite(total) && Number.isFinite(left) ? Math.max(0, total - left) : 0,
        activated: a?.startTime ?? null, expires: a?.endTime ?? null }];
    },
    async cancel({ profileId, repeat = false }) {
      const b = (await call("GET", `/esims/${encodeURIComponent(profileId)}/bundles`))?.bundles?.[0];
      if (!b?.name && repeat) return true;   // the revoke whose answer was lost went through
      if (!b?.name) throw new SupplierError("not_found", "no bundle on this eSIM");
      const offer = b.assignments?.[0]?.id;
      await call("DELETE", `/esims/${encodeURIComponent(profileId)}/bundles/${encodeURIComponent(b.name)}?type=transaction&refundToBalance=true${offer ? `&offerId=${encodeURIComponent(offer)}` : ""}`);
      return true;
    },
    async balance() { return null; },   // not checked: keep the eSIM Go balance funded
  };
  return self;
}
