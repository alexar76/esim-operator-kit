// What happens to the money when an answer is lost on the way: an order the wholesaler took, a cancel it
// made, an order without a number. Found reading the money code on 2026-12-26.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/esimaccess.js";
import { fileStore, fulfil, refund, release, statusToken, transactionIdFor } from "../src/order.js";
import { SupplierError, esimAccessSupplier } from "../src/supplier.js";
import { airaloSupplier, esimGoSupplier } from "../src/suppliers-more.js";

const SECRET = "test-status-secret-0123456789";
const PAYER = "0x" + "ab".repeat(20);
const REF = `${PAYER}:0x${"11".repeat(32)}`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function store(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), "esim-lost-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return fileStore(join(dir, "orders.json"), fs);
}

/** A supplier whose cancel succeeds but whose answer is lost the first time; asked again it says no. */
function losesCancel() {
  const s = { state: "GOT_RESOURCE", cancels: 0, repeats: [] };
  return Object.assign(s, {
    kind: "test", catalog: async () => [], balance: async () => null,
    order: async () => ({ orderRef: "B1" }),
    profiles: async () => [{ profileId: "PROFILE1", orderRef: "B1", activationCode: "LPA:1$x$y", state: s.state }],
    cancel: async ({ repeat }) => {
      s.repeats.push(repeat);
      if (s.state === "CANCEL") throw new SupplierError("200002", "the profile is already cancelled");
      s.state = "CANCEL"; s.cancels++;
      throw new SupplierError("unreachable", "the supplier did not answer", { retryable: true });
    },
  });
}
const OFFER = { offer_id: "PLAN", _cost_usd: 1, price: { usd: "2.00" } };

test("a refund goes on after the cancel's answer was lost: the buyer is paid, once", async (t) => {
  const s = losesCancel(), db = await store(t), paid = [];
  await fulfil({ supplier: s, store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0 });
  const ask = () => refund({ supplier: s, store: db, secret: SECRET, esimTranNo: "PROFILE1", token: statusToken(SECRET, "PROFILE1"),
    refunder: { pay: async (p) => { paid.push(p); return { transaction: "0xpaid" }; } } });
  await assert.rejects(ask(), /did not answer/);
  assert.equal((await ask()).status, "refunded");
  assert.equal((await ask()).status, "refunded");
  assert.deepEqual(paid, [{ to: PAYER, usd: "2.00", reference: "PROFILE1" }]);
  assert.equal(s.cancels, 1);
});

test("a profile somebody else cancelled is not taken for ours: no refund on it", async (t) => {
  const s = losesCancel(), db = await store(t);
  await fulfil({ supplier: s, store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0 });
  s.state = "CANCEL";
  const ask = () => refund({ supplier: s, store: db, secret: SECRET, esimTranNo: "PROFILE1", token: statusToken(SECRET, "PROFILE1"),
    refunder: { pay: async () => assert.fail("must not pay") } });
  await assert.rejects(ask(), (e) => e.code === "in_use");
  await assert.rejects(ask(), (e) => e.code === "in_use", "a definite no takes the intent back");
});

test("eSIM Access: an order without a number is asked again, and a query without a number never lists the account", async (t) => {
  const seen = [];
  let numbered = false;
  const client = createClient({ accessCode: "code", secretKey: "secret", fetchImpl: async (url, init) => {
    seen.push([new URL(url).pathname.split("/open/")[1], JSON.parse(init.body)]);
    if (url.endsWith("esim/order")) return json({ success: true, obj: numbered ? { orderNo: "B7" } : {} });
    // The account's list: with no filter, somebody else's eSIM comes first.
    return json({ success: true, obj: { esimList: [{ esimTranNo: "OTHERS99", orderNo: "B6", ac: "LPA:1$other$buyer" }] } });
  } });
  const db = await store(t), supplier = esimAccessSupplier(client);
  const buy = () => fulfil({ supplier, store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0 });
  await assert.rejects(buy(), (e) => e.code === "bad_answer" && e.retryable);
  assert.equal(seen.filter(([p]) => p === "esim/query").length, 0, "no unfiltered query");
  await assert.rejects(client.profiles({}), (e) => e.code === "no_reference");
  numbered = true;
  await buy();
  const orders = seen.filter(([p]) => p === "esim/order").map(([, b]) => b.transactionId);
  assert.deepEqual(orders, [transactionIdFor(REF), transactionIdFor(REF)], "the same id: the same order");
});

/** Airalo that takes orders and can lose the answer. `hidden`: the order is not in its list yet. */
function airalo() {
  const a = { orders: [], lose: false, limit: false, hidden: false, refunds: 0, clock: Date.parse("2026-12-26T10:00:00Z") };
  const sim = { iccid: "8910", lpa: "lpa.airalo.com", matching_id: "M1", qrcode: "LPA:1$lpa.airalo.com$M1" };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/v2/token") return json({ data: { access_token: "tok", expires_in: 86400 } });
    if (u.pathname === "/v2/packages") return json({ data: [{ country_code: "JP", title: "Japan", operators: [{ countries: [{ country_code: "JP" }],
      packages: [{ id: "PLAN", type: "sim", amount: 1024, day: 7, net_price: 1 }] }] }] });
    if (u.pathname === "/v2/orders" && init.method === "POST") {
      if (a.limit) return json({ meta: { message: "too many requests" } }, 429);
      a.orders.push({ id: 900 + a.orders.length, description: init.body.get("description"), sims: [sim] });
      if (a.lose) { a.lose = false; throw new Error("timeout"); }
      return json({ data: a.orders.at(-1) });
    }
    if (u.pathname === "/v2/orders") {
      assert.equal(u.searchParams.get("include"), "sims");
      const want = u.searchParams.get("filter[description]");
      return json({ data: a.hidden ? [] : a.orders.filter((o) => o.description.includes(want)) });
    }
    const one = /^\/v2\/orders\/(\d+)$/.exec(u.pathname);
    if (one) return json({ data: a.orders.find((o) => String(o.id) === one[1]) });
    if (u.pathname === "/v2/refund") { a.refunds++; return json({ data: {} }, 202); }
    return json({}, 404);
  };
  // A new adapter each time: the process restarted and remembers nothing.
  a.start = () => airaloSupplier({ clientId: "id", clientSecret: "s", fetchImpl, now: () => a.clock });
  return a;
}

for (const restarted of [false, true]) {
  test(`Airalo: an order whose answer was lost is found, not bought again${restarted ? ", after a restart too" : ""}`, async (t) => {
    const a = airalo(), db = await store(t);
    let supplier = a.start();
    const buy = () => fulfil({ supplier, store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0, now: () => a.clock });
    a.lose = true; a.hidden = true;
    await assert.rejects(buy(), (e) => e.code === "unreachable");
    if (restarted) supplier = a.start();
    await assert.rejects(buy(), (e) => e.code === "order_unknown" && e.retryable, "not listed yet is not proof");
    a.hidden = false;
    assert.equal((await buy()).delivery.activation_code, "LPA:1$lpa.airalo.com$M1");
    assert.equal(a.orders.length, 1);
  });
}

test("Airalo: an order that never arrived is placed once its absence is certain; a rate limit may retry at once", async (t) => {
  const a = airalo(), db = await store(t), supplier = a.start();
  const buy = (ref = REF) => fulfil({ supplier, store: db, secret: SECRET, offer: OFFER, paymentRef: ref, maxWaitMs: 0, now: () => a.clock });
  a.lose = true;
  await assert.rejects(buy());
  a.orders.length = 0;
  await assert.rejects(buy(), (e) => e.code === "order_unknown");
  a.clock += 3 * 60_000;
  await buy();
  assert.equal(a.orders.length, 1);
  a.limit = true;
  const other = `${PAYER}:0x${"22".repeat(32)}`;
  await assert.rejects(buy(other), (e) => e.status === 429);
  a.limit = false;
  await buy(other);
  assert.equal(a.orders.length, 2);
});

test("Airalo: a second attempt whose answer is lost is not sent a third time after a restart", async (t) => {
  const a = airalo(), db = await store(t);
  const buy = () => fulfil({ supplier: a.start(), store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0, now: () => a.clock });
  a.lose = true;
  await assert.rejects(buy());
  a.orders.length = 0;                 // the first one never arrived
  a.clock += 3 * 60_000;
  a.lose = true; a.hidden = true;      // the second one did, but is not in the list yet
  await assert.rejects(buy(), (e) => e.code === "unreachable");
  await assert.rejects(buy(), (e) => e.code === "order_unknown");
  a.hidden = false;
  await buy();
  assert.equal(a.orders.length, 1);
});

test("Airalo: a paid order is delivered after a restart, its eSIM read from the order", async (t) => {
  const a = airalo(), db = await store(t);
  const first = a.start();
  await first.order({ transactionId: transactionIdFor(REF), planId: "PLAN", costUsd: 1 });
  await db.put(transactionIdFor(REF), { transactionId: transactionIdFor(REF), orderRef: "900", procurement: "ordered", offerId: "PLAN", costUsd: 1 });
  const { delivery } = await fulfil({ supplier: a.start(), store: db, secret: SECRET, offer: OFFER, paymentRef: REF, maxWaitMs: 0 });
  assert.equal(delivery.activation_code, "LPA:1$lpa.airalo.com$M1");
});

test("Airalo: undoing an unpaid order never buys one to cancel it", async (t) => {
  const a = airalo(), db = await store(t), id = transactionIdFor(REF);
  const at = new Date(a.clock - 10 * 60_000).toISOString();
  await db.put(id, { transactionId: id, orderRef: null, procurement: "ordering", offerId: "PLAN", costUsd: 1, at });
  assert.equal(await release({ supplier: a.start(), store: db, transactionId: id }), true);
  assert.equal(a.orders.length, 0);
  // The same record, but Airalo did take the order: found and refunded.
  await db.put(id, { transactionId: id, orderRef: null, procurement: "ordering", offerId: "PLAN", costUsd: 1, at });
  a.orders.push({ id: 901, description: id, sims: [{ iccid: "8911", qrcode: "LPA:1$a$b" }] });
  assert.equal(await release({ supplier: a.start(), store: db, transactionId: id }), true);
  assert.deepEqual([a.orders.length, a.refunds], [1, 1]);
});

test("eSIM Go: an order whose answer was lost waits for the operator; a known one survives a restart", async (t) => {
  let orders = 0, lose = true, revoked = false;
  const esims = [{ iccid: "8944", matchingId: "ABC", smdpAddress: "rsp.example" }];
  const start = () => esimGoSupplier({ apiKey: "key", fetchImpl: async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/catalogue")) return json([{ name: "PLAN", countries: [{ iso: "FR" }], dataAmount: 1000, duration: 7, price: 1 }]);
    if (u.pathname.endsWith("/orders")) { orders++; if (lose) return json({ message: "gateway timeout" }, 504); return json({ orderReference: "r1", order: [{ esims }] }); }
    if (u.pathname.endsWith("/orders/r1")) return json({ orderReference: "r1", order: [{ esims }] });
    if (u.pathname.endsWith("/esims/8944/bundles")) return json({ bundles: revoked ? [] : [{ name: "PLAN" }] });
    if (init.method === "DELETE") { revoked = true; throw new Error("timeout"); }
    return json({}, 404);
  } });
  const db = await store(t), buy = (supplier, ref = REF) => fulfil({ supplier, store: db, secret: SECRET, offer: OFFER, paymentRef: ref, maxWaitMs: 0 });
  const first = start();
  await assert.rejects(buy(first));
  await assert.rejects(buy(first), (e) => e.code === "order_unknown" && e.retryable);
  await assert.rejects(buy(start()), (e) => e.code === "order_unknown");
  assert.equal(await release({ supplier: start(), store: db, transactionId: transactionIdFor(REF) }), false);
  assert.equal(orders, 1, "never sent twice");

  lose = false;
  assert.equal((await start().profiles({ orderRef: "r1" }))[0].activationCode, "LPA:1$rsp.example$ABC");
  const s = start();
  await assert.rejects(s.cancel({ profileId: "8944" }), (e) => e.retryable);
  assert.equal(await s.cancel({ profileId: "8944", repeat: true }), true, "the lost revoke went through");
  await assert.rejects(s.cancel({ profileId: "8944" }), (e) => e.code === "not_found");
});
