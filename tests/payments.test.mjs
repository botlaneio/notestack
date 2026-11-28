import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {handleApi} from '../cloudflare/src/api.ts';
import {quote, hmacSha256Hex, checkoutSignatureValid, webhookSignatureValid, PRICES_INR} from '../cloudflare/src/payments.ts';
import {PRICE, BUNDLE_PRICE} from '../src/lib/cart.mjs';

function memoryD1() {
  const db = new DatabaseSync(':memory:');
  const statement = (sql, values = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...values) ?? null,
    all: async () => ({results: db.prepare(sql).all(...values)}),
    run: async () => db.prepare(sql).run(...values),
  });
  return {prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.run()))};
}

const ORIGIN = 'https://notestack.shop';
const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';

/** A fake Razorpay orders API plus a fake Resend, recording what was sent. */
function fakeServices() {
  const calls = {orders: [], emails: []};
  let n = 0;
  const fetcher = async (url, init) => {
    if (url.startsWith('https://api.razorpay.com/v1/orders')) {
      const body = JSON.parse(init.body);
      calls.orders.push({body, auth: init.headers.authorization});
      n += 1;
      return new Response(JSON.stringify({id: `order_Test${String(n).padStart(6, '0')}`, amount: body.amount, currency: body.currency, status: 'created'}), {status: 200});
    }
    if (url.startsWith('https://api.resend.com/')) {
      calls.emails.push(JSON.parse(init.body));
      return new Response('{}', {status: 200});
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return {calls, fetcher};
}

function setup({configured = true} = {}) {
  const env = {DB: memoryD1(), RESEND_API_KEY: 're_test', ...(configured ? {RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET} : {})};
  const {calls, fetcher} = fakeServices();
  const call = (path, {method = 'GET', body, cookie, headers = {}, raw} = {}) => {
    const h = {origin: ORIGIN, ...headers};
    if (body !== undefined) h['content-type'] = 'application/json';
    if (cookie) h.cookie = cookie;
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    return handleApi(new Request(ORIGIN + path, {method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body))}), env, {fetcher});
  };
  return {env, calls, call};
}

async function student(call, email = 'asha@example.com') {
  const res = await call('/api/auth/sign-up', {method: 'POST', body: {name: 'Asha Rao', email, password: 'board exam prep'}});
  return res.headers.get('set-cookie').split(';')[0];
}
async function entitlements(call, cookie) {
  return (await (await call('/api/auth/session', {cookie})).json()).entitlements;
}
const sign = (orderId, paymentId) => hmacSha256Hex(KEY_SECRET, `${orderId}|${paymentId}`);

async function webhook(call, event, {orderId, paymentId, amount, currency = 'INR'}, {eventId = `evt_${Math.random()}`, secret = WEBHOOK_SECRET} = {}) {
  const raw = JSON.stringify({event, created_at: 1800000000, payload: {payment: {entity: {id: paymentId, order_id: orderId, amount, currency, status: event === 'payment.failed' ? 'failed' : 'captured', error_description: 'Card declined'}}}});
  return call('/api/payments/razorpay-webhook', {method: 'POST', raw, headers: {'content-type': 'application/json', origin: undefined, 'x-razorpay-signature': await hmacSha256Hex(secret, raw), 'x-razorpay-event-id': eventId}});
}

// ---------- pricing ----------
test('server prices match the storefront and bundle three subjects', () => {
  assert.equal(PRICES_INR.mathematics, PRICE);
  assert.equal(PRICES_INR['core-collection'], BUNDLE_PRICE);
  assert.deepEqual(quote(['science'], []), {ok: true, products: ['science'], subjects: ['science'], amount: 39900});
  assert.equal(quote(['science', 'mathematics'], []).amount, 79800);
  assert.deepEqual(quote(['science', 'mathematics', 'social-science'], []).products, ['core-collection']);
  assert.equal(quote(['core-collection'], []).amount, 99900);
});

test('owned subjects are never charged again', () => {
  assert.deepEqual(quote(['core-collection'], ['science']), {ok: true, products: ['mathematics', 'social-science'], subjects: ['mathematics', 'social-science'], amount: 79800});
  assert.equal(quote(['science'], ['science']).code, 'already_owned');
  assert.equal(quote(['physics'], []).code, 'invalid_input');
  assert.equal(quote([], []).code, 'invalid_input');
  assert.equal(quote('science', []).code, 'invalid_input');
  assert.equal(quote([{amount: 1}], []).code, 'invalid_input');
});

test('signatures follow Razorpay’s HMAC-SHA256 scheme', async () => {
  // Known value: HMAC-SHA256("key", "The quick brown fox jumps over the lazy dog").
  assert.equal(await hmacSha256Hex('key', 'The quick brown fox jumps over the lazy dog'), 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  const good = await sign('order_A1B2C3', 'pay_X1Y2Z3');
  assert.equal(await checkoutSignatureValid(KEY_SECRET, 'order_A1B2C3', 'pay_X1Y2Z3', good), true);
  assert.equal(await checkoutSignatureValid(KEY_SECRET, 'order_A1B2C3', 'pay_OTHER1', good), false);
  assert.equal(await checkoutSignatureValid('wrong', 'order_A1B2C3', 'pay_X1Y2Z3', good), false);
  assert.equal(await webhookSignatureValid(WEBHOOK_SECRET, '{"a":1}', await hmacSha256Hex(WEBHOOK_SECRET, '{"a":1}')), true);
  assert.equal(await webhookSignatureValid(WEBHOOK_SECRET, '{"a":2}', await hmacSha256Hex(WEBHOOK_SECRET, '{"a":1}')), false);
});

// ---------- checkout flow ----------
test('payments say unavailable until the keys are set', async () => {
  const {call} = setup({configured: false});
  const cookie = await student(call);
  const res = await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie});
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, 'payments_unavailable');
});

test('orders need a signed-in student and are priced on the server', async () => {
  const {call, calls} = setup();
  assert.equal((await call('/api/payments/order', {method: 'POST', body: {items: ['science']}})).status, 401);
  const cookie = await student(call);
  const res = await call('/api/payments/order', {method: 'POST', body: {items: ['science', 'mathematics', 'social-science'], amount: 1}, cookie});
  assert.equal(res.status, 200);
  const order = await res.json();
  assert.equal(order.amount, 99900);
  assert.equal(order.currency, 'INR');
  assert.deepEqual(order.products, ['core-collection']);
  assert.equal(order.keyId, 'rzp_test_abc');
  assert.equal('keySecret' in order, false);
  assert.equal(calls.orders[0].body.amount, 99900);
  assert.equal(calls.orders[0].auth, `Basic ${btoa(`rzp_test_abc:${KEY_SECRET}`)}`);
  // Asking again within 30 minutes reuses the unpaid order instead of creating another.
  const again = await (await call('/api/payments/order', {method: 'POST', body: {items: ['core-collection']}, cookie})).json();
  assert.equal(again.orderId, order.orderId);
  assert.equal(calls.orders.length, 1);
  // Cross-site requests are refused.
  assert.equal((await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie, headers: {origin: 'https://evil.example'}})).status, 403);
});

test('a verified checkout unlocks the packs once and emails one receipt', async () => {
  const {call, calls} = setup();
  const cookie = await student(call);
  const order = await (await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie})).json();
  const paymentId = 'pay_Paid000001';
  const bad = await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId, signature: 'a'.repeat(64)}, cookie});
  assert.equal(bad.status, 400);
  assert.deepEqual(await entitlements(call, cookie), []);

  const signature = await sign(order.orderId, paymentId);
  const ok = await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId, signature}, cookie});
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).entitlements, ['science']);
  // The same success arriving twice, and then the webhook, changes nothing and sends no second email.
  assert.equal((await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId, signature}, cookie})).status, 200);
  assert.equal((await (await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId, amount: 39900})).json()).outcome, 'already_paid');
  assert.deepEqual(await entitlements(call, cookie), ['science']);
  const receipts = calls.emails.filter(e => e.subject.startsWith('Payment received'));
  assert.equal(receipts.length, 1);
  assert.match(receipts[0].text, /₹399/);
  assert.match(receipts[0].text, /pay_Paid000001/);
  // Now the student owns Science, so buying it again is refused.
  const owned = await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie});
  assert.equal(owned.status, 409);
  // History lists the purchase.
  const history = await (await call('/api/payments/history', {cookie})).json();
  assert.deepEqual(history.purchases.map(p => [p.paymentId, p.amount]), [['pay_Paid000001', 39900]]);
});

test('a student cannot confirm someone else’s order', async () => {
  const {call} = setup();
  const asha = await student(call);
  const ravi = await student(call, 'ravi@example.com');
  const order = await (await call('/api/payments/order', {method: 'POST', body: {items: ['mathematics']}, cookie: asha})).json();
  const signature = await sign(order.orderId, 'pay_Steal00001');
  const res = await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId: 'pay_Steal00001', signature}, cookie: ravi});
  assert.equal(res.status, 404);
  assert.deepEqual(await entitlements(call, ravi), []);
});

// ---------- webhook ----------
test('the webhook unlocks a paid order when the student closed the tab', async () => {
  const {call, calls} = setup();
  const cookie = await student(call);
  const order = await (await call('/api/payments/order', {method: 'POST', body: {items: ['core-collection']}, cookie})).json();
  const res = await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId: 'pay_Hook000001', amount: 99900}, {eventId: 'evt_1'});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).outcome, 'unlocked');
  assert.deepEqual(await entitlements(call, cookie), ['mathematics', 'science', 'social-science']);
  // Razorpay retries and order.paid for the same payment are harmless.
  assert.equal((await (await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId: 'pay_Hook000001', amount: 99900}, {eventId: 'evt_1'})).json()).outcome, 'already_paid');
  assert.equal((await (await webhook(call, 'order.paid', {orderId: order.orderId, paymentId: 'pay_Hook000001', amount: 99900}, {eventId: 'evt_2'})).json()).outcome, 'already_paid');
  assert.equal(calls.emails.filter(e => e.subject.startsWith('Payment received')).length, 1);
  // The checkout callback arriving late is still fine.
  const signature = await sign(order.orderId, 'pay_Hook000001');
  assert.equal((await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId: 'pay_Hook000001', signature}, cookie})).status, 200);
});

test('webhooks with a bad signature, a wrong amount or an unknown order unlock nothing', async () => {
  const {call} = setup();
  const cookie = await student(call);
  const order = await (await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie})).json();
  assert.equal((await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId: 'pay_Forged0001', amount: 39900}, {secret: 'guess'})).status, 400);
  assert.equal((await (await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId: 'pay_Cheap00001', amount: 100})).json()).outcome, 'amount_mismatch');
  assert.equal((await (await webhook(call, 'payment.captured', {orderId: order.orderId, paymentId: 'pay_Usd0000001', amount: 39900, currency: 'USD'})).json()).outcome, 'amount_mismatch');
  assert.equal((await (await webhook(call, 'payment.captured', {orderId: 'order_Nobody0001', paymentId: 'pay_Other00001', amount: 39900})).json()).outcome, 'unknown_order');
  assert.deepEqual(await entitlements(call, cookie), []);
});

test('failed payments are noted and the student can still pay the same order', async () => {
  const {env, call} = setup();
  const cookie = await student(call);
  const order = await (await call('/api/payments/order', {method: 'POST', body: {items: ['science']}, cookie})).json();
  assert.equal((await (await webhook(call, 'payment.failed', {orderId: order.orderId, paymentId: 'pay_Fail000001', amount: 39900})).json()).outcome, 'failed_noted');
  assert.equal((await call('/api/payments/failed', {method: 'POST', body: {orderId: order.orderId, reason: 'Payment cancelled by user'}, cookie})).status, 200);
  const row = await env.DB.prepare('SELECT status, last_error FROM payment_orders WHERE id = ?').bind(order.orderId).first();
  assert.equal(row.status, 'created');
  assert.equal(row.last_error, 'Payment cancelled by user');
  const signature = await sign(order.orderId, 'pay_Retry00001');
  assert.equal((await call('/api/payments/verify', {method: 'POST', body: {orderId: order.orderId, paymentId: 'pay_Retry00001', signature}, cookie})).status, 200);
  assert.deepEqual(await entitlements(call, cookie), ['science']);
  const paid = await env.DB.prepare('SELECT status, payment_id, paid_via, last_error FROM payment_orders WHERE id = ?').bind(order.orderId).first();
  assert.deepEqual({...paid}, {status: 'paid', payment_id: 'pay_Retry00001', paid_via: 'checkout', last_error: null});
});

test('a Razorpay outage while creating an order is reported, not a crash', async () => {
  const env = {DB: memoryD1(), RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: KEY_SECRET};
  const fetcher = async () => new Response(JSON.stringify({error: {description: 'Authentication failed'}}), {status: 401});
  const call = (path, body, cookie) => handleApi(new Request(ORIGIN + path, {method: 'POST', headers: {origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? {cookie} : {})}, body: JSON.stringify(body)}), env, {fetcher});
  const signUp = await call('/api/auth/sign-up', {name: 'Asha Rao', email: 'asha@example.com', password: 'board exam prep'});
  const cookie = signUp.headers.get('set-cookie').split(';')[0];
  const res = await call('/api/payments/order', {items: ['science']}, cookie);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, 'order_failed');
});
