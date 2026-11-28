// Razorpay checkout: orders, signature checks, webhooks and the one-time unlock after payment.
// Prices live here, on the server. The browser only says which subjects it wants; the amount
// it pays is always computed below and fixed on the Razorpay order.
// Only erasable TypeScript syntax is used so Node can run this file directly in tests.
import {AuthService, BUNDLES, SUBJECTS, ensureSchema, randomToken, type D1Database, type PublicUser} from './auth.ts';
import type {FetchLike} from './email.ts';

export interface PaymentsEnv {
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
}

/** Prices in rupees. Keep in step with src/lib/cart.mjs, which only shows them. */
export const PRICES_INR: Record<string, number> = {mathematics: 399, science: 399, 'social-science': 399, 'core-collection': 999};
export const CURRENCY = 'INR';
/** An unpaid order for the same packs is reused for this long, so retries do not pile up orders. */
export const ORDER_REUSE_MINUTES = 30;
const RAZORPAY_API = 'https://api.razorpay.com/v1';

export function paymentsConfigured(env: PaymentsEnv): boolean {
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

// ---------- pricing ----------
export type Quote = {ok: true; products: string[]; subjects: string[]; amount: number} | {ok: false; code: 'invalid_input' | 'already_owned'};

/**
 * Works out what a student pays for the packs they asked for, leaving out subjects they own.
 * All three subjects together are sold as the Core Collection. amount is in paise.
 */
export function quote(requested: unknown, owned: string[]): Quote {
  if (!Array.isArray(requested) || requested.length === 0 || requested.length > 10) return {ok: false, code: 'invalid_input'};
  const wanted = new Set<string>();
  for (const id of requested) {
    if (typeof id !== 'string') return {ok: false, code: 'invalid_input'};
    const expanded = BUNDLES[id] ?? (SUBJECTS.includes(id) ? [id] : null);
    if (!expanded) return {ok: false, code: 'invalid_input'};
    for (const subject of expanded) wanted.add(subject);
  }
  const subjects = SUBJECTS.filter(id => wanted.has(id) && !owned.includes(id));
  if (subjects.length === 0) return {ok: false, code: 'already_owned'};
  const products = subjects.length === SUBJECTS.length ? ['core-collection'] : subjects;
  const rupees = products.reduce((sum, id) => sum + PRICES_INR[id], 0);
  return {ok: true, products, subjects, amount: rupees * 100};
}

// ---------- signatures ----------
const encoder = new TextEncoder();
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
/** Checkout signature: HMAC-SHA256 of "order_id|payment_id" with the key secret. */
export async function checkoutSignatureValid(secret: string, orderId: string, paymentId: string, signature: string): Promise<boolean> {
  return safeEqual(await hmacSha256Hex(secret, `${orderId}|${paymentId}`), signature.toLowerCase());
}
/** Webhook signature: HMAC-SHA256 of the raw request body with the webhook secret. */
export async function webhookSignatureValid(secret: string, rawBody: string, signature: string): Promise<boolean> {
  return safeEqual(await hmacSha256Hex(secret, rawBody), signature.toLowerCase());
}

// ---------- Razorpay API ----------
export async function createRazorpayOrder(env: PaymentsEnv, order: {amount: number; receipt: string; notes: Record<string, string>}, fetcher: FetchLike = fetch): Promise<{id: string; amount: number; currency: string}> {
  const res = await fetcher(`${RAZORPAY_API}/orders`, {
    method: 'POST',
    headers: {authorization: `Basic ${btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`)}`, 'content-type': 'application/json'},
    body: JSON.stringify({amount: order.amount, currency: CURRENCY, receipt: order.receipt, notes: order.notes}),
  });
  const data = await res.json().catch(() => ({})) as {id?: string; amount?: number; currency?: string; error?: {description?: string}};
  if (!res.ok || typeof data.id !== 'string') throw new Error(`razorpay_order_failed ${res.status} ${data.error?.description ?? ''}`.trim());
  return {id: data.id, amount: Number(data.amount), currency: String(data.currency)};
}

// ---------- orders ----------
export interface OrderRow {
  id: string; user_id: string; products: string; amount: number; currency: string; receipt: string;
  status: 'created' | 'paid'; payment_id: string | null; paid_via: string | null; last_error: string | null;
  created_at: number; updated_at: number; paid_at: number | null;
}
export interface Unlocked {userId: string; orderId: string; paymentId: string; products: string[]; amount: number; firstTime: boolean}

const ORDER_ID = /^order_[A-Za-z0-9]{6,40}$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]{6,40}$/;
const SIGNATURE = /^[0-9a-fA-F]{64}$/;

function changes(result: unknown): number {
  const r = result as {meta?: {changes?: number}; changes?: number | bigint} | null;
  return Number(r?.meta?.changes ?? r?.changes ?? 0);
}

export class PaymentService {
  db: D1Database;
  now: () => number;
  auth: AuthService;
  constructor(db: D1Database, auth: AuthService, now: () => number = Date.now) {
    this.db = db;
    this.auth = auth;
    this.now = now;
  }

  async findOrder(orderId: string): Promise<OrderRow | null> {
    await ensureSchema(this.db);
    return this.db.prepare('SELECT * FROM payment_orders WHERE id = ?').bind(orderId).first<OrderRow>();
  }

  /** Prices the request and returns a Razorpay order to pay, reusing a recent unpaid one for the same packs. */
  async createOrder(user: PublicUser, requested: unknown, env: PaymentsEnv, fetcher?: FetchLike): Promise<{ok: true; order: OrderRow} | {ok: false; code: 'invalid_input' | 'already_owned'}> {
    await ensureSchema(this.db);
    const priced = quote(requested, await this.auth.entitlements(user.id));
    if (!priced.ok) return priced;
    const products = JSON.stringify(priced.products);
    const now = this.now();
    const recent = await this.db.prepare(`SELECT * FROM payment_orders WHERE user_id = ? AND status = 'created' AND products = ? AND amount = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1`)
      .bind(user.id, products, priced.amount, now - ORDER_REUSE_MINUTES * 60_000).first<OrderRow>();
    if (recent) return {ok: true, order: recent};
    const receipt = `ns_${randomToken(8)}`;
    const created = await createRazorpayOrder(env, {amount: priced.amount, receipt, notes: {user_id: user.id, email: user.email, products: priced.products.join(',')}}, fetcher);
    if (created.amount !== priced.amount || created.currency !== CURRENCY) throw new Error('razorpay_order_mismatch');
    const order: OrderRow = {id: created.id, user_id: user.id, products, amount: priced.amount, currency: CURRENCY, receipt, status: 'created', payment_id: null, paid_via: null, last_error: null, created_at: now, updated_at: now, paid_at: null};
    await this.db.prepare('INSERT INTO payment_orders (id, user_id, products, amount, currency, receipt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(order.id, order.user_id, order.products, order.amount, order.currency, order.receipt, order.status, now, now).run();
    return {ok: true, order};
  }

  /**
   * Unlocks what an order paid for. Safe to call any number of times, from the checkout and the
   * webhook in any order: grants are INSERT OR IGNORE, and only the first call flips the order to
   * paid (firstTime tells the caller to send the receipt email).
   */
  async markPaid(order: OrderRow, paymentId: string, via: 'checkout' | 'webhook'): Promise<Unlocked> {
    const products = JSON.parse(order.products) as string[];
    for (const productId of products) await this.auth.grant(order.user_id, productId, 'razorpay', paymentId);
    const now = this.now();
    const result = await this.db.prepare(`UPDATE payment_orders SET status = 'paid', payment_id = ?, paid_via = ?, paid_at = ?, updated_at = ?, last_error = NULL WHERE id = ? AND status != 'paid'`)
      .bind(paymentId, via, now, now, order.id).run();
    return {userId: order.user_id, orderId: order.id, paymentId: order.payment_id ?? paymentId, products, amount: order.amount, firstTime: changes(result) > 0};
  }

  /** The browser's success callback: checks the Razorpay signature for the signed-in student's order. */
  async confirmCheckout(userId: string, input: Record<string, unknown>, secret: string): Promise<{ok: true; unlocked: Unlocked} | {ok: false; code: 'invalid_input' | 'not_found' | 'invalid_signature'}> {
    const orderId = String(input.orderId ?? '');
    const paymentId = String(input.paymentId ?? '');
    const signature = String(input.signature ?? '');
    if (!ORDER_ID.test(orderId) || !PAYMENT_ID.test(paymentId) || !SIGNATURE.test(signature)) return {ok: false, code: 'invalid_input'};
    const order = await this.findOrder(orderId);
    if (!order || order.user_id !== userId) return {ok: false, code: 'not_found'};
    if (!(await checkoutSignatureValid(secret, orderId, paymentId, signature))) {
      console.warn('razorpay_bad_signature', orderId);
      return {ok: false, code: 'invalid_signature'};
    }
    return {ok: true, unlocked: await this.markPaid(order, paymentId, 'checkout')};
  }

  /** Notes why a payment attempt failed (shown to admins; the student can retry with the same order). */
  async recordFailure(userId: string, orderId: unknown, reason: unknown): Promise<boolean> {
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) return false;
    const text = typeof reason === 'string' ? reason.slice(0, 300) : 'failed';
    const result = await this.db.prepare(`UPDATE payment_orders SET last_error = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'created'`)
      .bind(text, this.now(), orderId, userId).run();
    return changes(result) > 0;
  }

  /**
   * Handles a Razorpay webhook whose signature was already checked. payment.captured and order.paid
   * unlock the order (the backup path when the student closes the tab before the checkout callback);
   * payment.failed is noted. Unknown orders and events are acknowledged and ignored.
   */
  async handleWebhook(eventId: string, payload: Record<string, unknown>): Promise<{outcome: string; unlocked?: Unlocked}> {
    await ensureSchema(this.db);
    const event = String(payload.event ?? '');
    const p = (payload.payload ?? {}) as {payment?: {entity?: Record<string, unknown>}; order?: {entity?: Record<string, unknown>}};
    const payment = p.payment?.entity ?? {};
    const orderId = String(payment.order_id ?? p.order?.entity?.id ?? '');
    const paymentId = String(payment.id ?? '');
    const amount = Number(payment.amount ?? p.order?.entity?.amount_paid ?? NaN);
    const currency = String(payment.currency ?? p.order?.entity?.currency ?? '');
    let outcome = 'ignored';
    let unlocked: Unlocked | undefined;
    const order = ORDER_ID.test(orderId) ? await this.findOrder(orderId) : null;
    if (!order) outcome = 'unknown_order';
    else if (event === 'payment.captured' || event === 'order.paid') {
      if (!PAYMENT_ID.test(paymentId)) outcome = 'missing_payment';
      else if (amount !== order.amount || currency !== order.currency) {
        outcome = 'amount_mismatch';
        console.error('razorpay_amount_mismatch', orderId, amount, currency);
      } else {
        unlocked = await this.markPaid(order, paymentId, 'webhook');
        outcome = unlocked.firstTime ? 'unlocked' : 'already_paid';
      }
    } else if (event === 'payment.failed') {
      const error = (payment.error_description ?? payment.error_reason ?? 'failed') as string;
      await this.recordFailure(order.user_id, orderId, `webhook: ${error}`);
      outcome = 'failed_noted';
    }
    await this.db.prepare('INSERT OR IGNORE INTO payment_events (event_id, event, order_id, payment_id, amount, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(eventId.slice(0, 100), event.slice(0, 60), orderId || null, paymentId || null, Number.isFinite(amount) ? amount : null, outcome, this.now()).run();
    return {outcome, unlocked};
  }

  /** Paid orders for the account page and admin. */
  async purchases(userId: string): Promise<{orderId: string; paymentId: string | null; products: string[]; amount: number; paidAt: number | null}[]> {
    await ensureSchema(this.db);
    const rows = await this.db.prepare(`SELECT * FROM payment_orders WHERE user_id = ? AND status = 'paid' ORDER BY paid_at DESC`).bind(userId).all<OrderRow>();
    return (rows.results ?? []).map(r => ({orderId: r.id, paymentId: r.payment_id, products: JSON.parse(r.products), amount: r.amount, paidAt: r.paid_at}));
  }
}
