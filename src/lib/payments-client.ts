'use client';

// Browser side of the Razorpay checkout. The server (cloudflare/src/payments.ts) prices the order,
// checks the payment signature and unlocks the packs; this file only opens Razorpay's window.

export interface PaymentOrder {orderId: string; amount: number; currency: string; products: string[]; keyId: string; name: string; email: string}
export type OrderResult = {ok: true; order: PaymentOrder} | {ok: false; code: string; message?: string};
export type VerifyResult = {ok: true; paymentId: string; entitlements: string[]} | {ok: false; code: string; message?: string};

async function post(path: string, body: unknown): Promise<{status: number; data: Record<string, unknown>}> {
  const res = await fetch(path, {method: 'POST', credentials: 'same-origin', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  return {status: res.status, data: await res.json().catch(() => ({}))};
}

export async function createOrder(items: string[]): Promise<OrderResult> {
  try {
    const {status, data} = await post('/api/payments/order', {items});
    if (status === 200) return {ok: true, order: data as unknown as PaymentOrder};
    return {ok: false, code: String(data.code ?? (status === 404 ? 'payments_unavailable' : 'error')), message: data.message as string | undefined};
  } catch {
    return {ok: false, code: 'network', message: 'Could not reach NoteStack. Check your connection and try again.'};
  }
}

export async function verifyPayment(orderId: string, paymentId: string, signature: string): Promise<VerifyResult> {
  try {
    const {status, data} = await post('/api/payments/verify', {orderId, paymentId, signature});
    if (status === 200) return {ok: true, paymentId: String(data.paymentId), entitlements: (data.entitlements as string[]) ?? []};
    return {ok: false, code: String(data.code ?? 'error'), message: data.message as string | undefined};
  } catch {
    return {ok: false, code: 'network'};
  }
}

export function reportFailure(orderId: string, reason: string): void {
  post('/api/payments/failed', {orderId, reason}).catch(() => {});
}

// ---------- Razorpay Checkout (https://checkout.razorpay.com/v1/checkout.js) ----------
interface RazorpaySuccess {razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string}
interface RazorpayFailure {error?: {code?: string; description?: string; reason?: string; metadata?: {payment_id?: string}}}
interface RazorpayInstance {open(): void; on(event: 'payment.failed', handler: (response: RazorpayFailure) => void): void}
type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;
declare global {interface Window {Razorpay?: RazorpayConstructor}}

let loading: Promise<boolean> | null = null;
export function loadRazorpay(): Promise<boolean> {
  if (window.Razorpay) return Promise.resolve(true);
  loading ??= new Promise(resolve => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => {loading = null; script.remove(); resolve(false);};
    document.head.appendChild(script);
  });
  return loading;
}

export type CheckoutOutcome =
  | {kind: 'paid'; paymentId: string; orderId: string; signature: string}
  | {kind: 'cancelled'}
  | {kind: 'failed'; message: string};

/**
 * Opens Razorpay's payment window for an order. Resolves once: paid (with the signature to verify),
 * cancelled (window closed without paying), or failed. Razorpay lets the student retry inside the
 * window after a failure, so a failure is only reported if they then close it.
 */
export function openCheckout(order: PaymentOrder, description: string): Promise<CheckoutOutcome> {
  return new Promise(resolve => {
    const Razorpay = window.Razorpay;
    if (!Razorpay) {resolve({kind: 'failed', message: 'The payment window could not load. Check your connection and try again.'}); return;}
    let lastFailure: string | null = null;
    const rzp = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: 'NoteStack',
      description,
      prefill: {name: order.name, email: order.email},
      notes: {products: order.products.join(',')},
      theme: {color: '#1f2a44'},
      handler: (response: RazorpaySuccess) => resolve({kind: 'paid', paymentId: response.razorpay_payment_id, orderId: response.razorpay_order_id, signature: response.razorpay_signature}),
      modal: {
        confirm_close: true,
        ondismiss: () => resolve(lastFailure ? {kind: 'failed', message: lastFailure} : {kind: 'cancelled'}),
      },
    });
    rzp.on('payment.failed', response => {
      lastFailure = response.error?.description || 'The payment did not go through.';
      reportFailure(order.orderId, `${response.error?.code ?? 'failed'}: ${lastFailure}`);
    });
    rzp.open();
  });
}
