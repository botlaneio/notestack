// HTTP layer for /api/auth/*. Kept separate from the Worker entry so tests can call it directly.
import {AuthService, ensureSchema, BUNDLES, RESET_LINK_MINUTES, SESSION_COOKIE, SUBJECTS, VERIFY_LINK_HOURS, parseAdminEmails, type D1Database, type PublicUser, type SessionCreated} from './auth.ts';
import {emailConfigured, purchaseEmail, resetEmail, sendEmail, unlockedEmail, verifyEmail, type EmailEnv, type FetchLike} from './email.ts';
import {PaymentService, paymentsConfigured, webhookSignatureValid, type PaymentsEnv, type Unlocked} from './payments.ts';
import {stacksyVoice, type StacksyEnv, type StacksyTier} from './stacksy.ts';

export interface ApiEnv extends EmailEnv, StacksyEnv, PaymentsEnv {DB: D1Database; ADMIN_EMAILS?: string}

export const SUBJECT_NAMES: Record<string, string> = {mathematics: 'Mathematics', science: 'Science', 'social-science': 'Social Science'};

/** The account service configured for this deployment (admin emails come from ADMIN_EMAILS). */
export function authFor(env: ApiEnv, now?: () => number): AuthService {
  return new AuthService(env.DB, now, {adminEmails: parseAdminEmails(env.ADMIN_EMAILS)});
}

const JSON_HEADERS = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {status, headers: {...JSON_HEADERS, ...headers}});
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === 'https:';
}

function sessionCookie(request: Request, token: string, expiresAt: number): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(request) ? '; Secure' : ''}`;
}
function clearCookie(request: Request): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isSecure(request) ? '; Secure' : ''}`;
}

/** Blocks cross-site form posts: state-changing requests must come from this site, as JSON. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return false;
  return (request.headers.get('content-type') ?? '').includes('application/json');
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function created(request: Request, result: SessionCreated): Response {
  return json({user: result.user, signedOutDevices: result.signedOutDevices}, 200, {'set-cookie': sessionCookie(request, result.token, result.expiresAt)});
}

const MESSAGES = {
  invalid_credentials: 'That email and password do not match an account.',
  too_many_attempts: 'Too many unsuccessful attempts. Wait 15 minutes, then try again.',
  forbidden: 'This request was blocked. Reload the page and try again.',
  signed_out: 'You are not signed in.',
  reset_sent: 'If an account exists for that email, a reset link is on its way. Check your inbox and spam folder. The link expires in 30 minutes.',
  email_unavailable: 'Password reset by email is not available yet. Contact NoteStack support to recover your account.',
  invalid_link: 'This reset link is invalid, expired or already used. Request a new one.',
  invalid_verify_link: 'This confirmation link is invalid or has expired. Sign in and send a new one from your account page.',
  verify_sent: 'We sent a confirmation link. Check your inbox and spam folder.',
  verify_limit: 'You have asked for several links already. Wait an hour, then try again.',
  wrong_password: 'That is not your current password.',
  admin_only: 'This is only available to NoteStack admins.',
  payments_unavailable: 'Online payment is not open yet. Please try again later.',
  already_owned: 'You already own these subjects. Open your study library to start.',
  payment_unverified: 'We could not confirm this payment. If money left your account, it will unlock within a few minutes or be refunded by Razorpay. Contact NoteStack support with your payment ID if it does not.',
  order_failed: 'We could not start the payment. Please try again in a minute.',
} as const;

export interface ApiOptions {now?: () => number; fetcher?: FetchLike; waitUntil?: (promise: Promise<unknown>) => void}

export async function handleApi(request: Request, env: ApiEnv, options: ApiOptions = {}): Promise<Response> {
  const {now, fetcher} = options;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method.toUpperCase();
  const auth = authFor(env, now);
  const background = (promise: Promise<unknown>) => {
    const safe = promise.catch(error => console.error('email_send_error', error));
    if (options.waitUntil) {options.waitUntil(safe); return Promise.resolve();}
    return safe;
  };
  const sendVerification = async (user: PublicUser) => {
    if (!emailConfigured(env)) return false;
    const created = await auth.createEmailVerification(user.id);
    if (!created) return false;
    const message = verifyEmail(created.user.name, `${url.origin}/verify-email/?token=${created.token}`, VERIFY_LINK_HOURS);
    await background(sendEmail(env, {to: created.user.email, ...message}, fetcher));
    return true;
  };
  const ua = request.headers.get('user-agent');
  const payments = new PaymentService(env.DB, auth, now);
  /** Emails the receipt the first time an order is unlocked (checkout or webhook, whichever is first). */
  const sendReceipt = async (unlocked: Unlocked) => {
    if (!unlocked.firstTime || !emailConfigured(env)) return;
    const buyer = await auth.findUser(unlocked.userId);
    if (!buyer) return;
    const names = unlocked.products.flatMap(id => BUNDLES[id] ?? [id]).map(id => SUBJECT_NAMES[id] ?? id);
    await background(sendEmail(env, {to: buyer.email, ...purchaseEmail(buyer.name, names, unlocked.amount, unlocked.paymentId, `${url.origin}/account/`)}, fetcher));
  };

  // Razorpay webhook: server to server, so it skips the same-origin check and is trusted only
  // after its HMAC signature (RAZORPAY_WEBHOOK_SECRET) matches the raw body.
  if (path === '/api/payments/razorpay-webhook' && method === 'POST') {
    if (!env.RAZORPAY_WEBHOOK_SECRET) return json({code: 'payments_unavailable'}, 503);
    const raw = await request.text();
    const signature = request.headers.get('x-razorpay-signature') ?? '';
    if (!signature || !(await webhookSignatureValid(env.RAZORPAY_WEBHOOK_SECRET, raw, signature))) {
      console.warn('razorpay_webhook_bad_signature');
      return json({code: 'invalid_signature'}, 400);
    }
    let payload: Record<string, unknown>;
    try {payload = JSON.parse(raw);} catch {return json({code: 'invalid_input'}, 400);}
    const eventId = request.headers.get('x-razorpay-event-id') ?? `${String(payload.event)}:${String(payload.created_at)}:${raw.length}`;
    const result = await payments.handleWebhook(eventId, payload);
    if (result.unlocked) await sendReceipt(result.unlocked);
    return json({ok: true, outcome: result.outcome});
  }

  if (method !== 'GET' && !sameOrigin(request)) return json({code: 'forbidden', message: MESSAGES.forbidden}, 403);

  if (path === '/api/giveaway' && (method === 'GET' || method === 'POST')) {
    await ensureSchema(env.DB);
    if (method === 'GET') {
      const count = await env.DB.prepare('SELECT COUNT(*) AS total FROM giveaway_claims').first<{total: number}>();
      return json({closed: (count?.total ?? 0) >= 50});
    }
    const input = await body(request);
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (input.eligible !== true || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({message: 'Enter a parent or guardian email and confirm eligibility.'}, 400);
    }
    // The cap and insert run in one statement so concurrent claims cannot exceed 50.
    const claimed = await env.DB.prepare(
      'INSERT OR IGNORE INTO giveaway_claims (email, submitted_at) SELECT ?, ? WHERE (SELECT COUNT(*) FROM giveaway_claims) < 50 RETURNING id',
    ).bind(email, (now ?? Date.now)()).first<{id: number}>();
    if (claimed) return json({ok: true});
    const count = await env.DB.prepare('SELECT COUNT(*) AS total FROM giveaway_claims').first<{total: number}>();
    if ((count?.total ?? 0) >= 50) return json({closed: true, message: 'All 50 spots have been claimed.'}, 409);
    return json({ok: true});
  }

  if (path === '/api/auth/sign-up' && method === 'POST') {
    const result = await auth.signUp(await body(request), ua);
    if (result.ok) await sendVerification(result.user);
    return result.ok ? created(request, result) : json({code: result.code, errors: 'errors' in result ? result.errors : undefined}, result.status);
  }
  if (path === '/api/auth/sign-in' && method === 'POST') {
    const result = await auth.signIn(await body(request), ua);
    if (result.ok) return created(request, result);
    const message = result.code === 'invalid_credentials' || result.code === 'too_many_attempts' ? MESSAGES[result.code] : undefined;
    return json({code: result.code, message, errors: 'errors' in result ? result.errors : undefined}, result.status);
  }

  if (path === '/api/auth/forgot-password' && method === 'POST') {
    if (!emailConfigured(env)) return json({code: 'email_unavailable', message: MESSAGES.email_unavailable}, 503);
    const reset = await auth.requestPasswordReset((await body(request)).email);
    if (reset) {
      const link = `${url.origin}/reset-password/?token=${reset.token}`;
      const message = resetEmail(reset.user.name, link, RESET_LINK_MINUTES);
      const sending = sendEmail(env, {to: reset.user.email, ...message}, fetcher).catch(error => console.error('email_send_error', error));
      // Same response whether or not the account exists, so emails cannot be probed.
      if (options.waitUntil) options.waitUntil(sending); else await sending;
    }
    return json({ok: true, message: MESSAGES.reset_sent});
  }
  if (path === '/api/auth/reset-password' && method === 'POST') {
    const result = await auth.resetPassword(await body(request), ua);
    if (result.ok) return created(request, result);
    if (result.code === 'invalid_link') return json({code: 'invalid_link', message: MESSAGES.invalid_link}, 400);
    return json({code: result.code, errors: result.errors}, 400);
  }

  if (path === '/api/auth/verify-email' && method === 'POST') {
    const result = await auth.verifyEmail((await body(request)).token);
    return result.ok ? json({ok: true, email: result.user.email}) : json({code: 'invalid_link', message: MESSAGES.invalid_verify_link}, 400);
  }

  const session = await auth.getSession(readCookie(request, SESSION_COOKIE));

  if (path === '/api/auth/session' && method === 'GET') {
    if (!session.user) return json({user: null, reason: session.reason}, 200, session.reason === 'none' ? {} : {'set-cookie': clearCookie(request)});
    const [devices, owned, progress] = await Promise.all([auth.listDevices(session.user.id, session.sessionId), auth.entitlements(session.user.id), auth.progress(session.user.id)]);
    // The house account opens everything.
    const entitlements = session.admin ? [...SUBJECTS] : owned;
    return json({user: session.user, admin: session.admin, devices, entitlements, progress});
  }
  if (path === '/api/auth/sign-out' && method === 'POST') {
    if (session.user) await auth.signOutSession(session.user.id, session.sessionId);
    return json({ok: true}, 200, {'set-cookie': clearCookie(request)});
  }
  const deviceMatch = path.match(/^\/api\/auth\/devices\/([0-9a-f-]{36})$/);
  if (deviceMatch && method === 'DELETE') {
    if (!session.user) return json({code: 'signed_out', message: MESSAGES.signed_out}, 401);
    const ok = await auth.signOutSession(session.user.id, deviceMatch[1]);
    if (!ok) return json({code: 'not_found'}, 404);
    return json({ok: true}, 200, deviceMatch[1] === session.sessionId ? {'set-cookie': clearCookie(request)} : {});
  }

  // Stacksy voice: hands out one ElevenLabs conversation token per call. Open to visitors with a small
  // daily allowance; more for signed-in students and owners.
  if (path === '/api/stacksy/voice' && method === 'POST') {
    let tier: StacksyTier = 'guest';
    let who = `ip:${request.headers.get('cf-connecting-ip') ?? 'unknown'}`;
    if (session.user) {
      who = `user:${session.user.id}`;
      tier = session.admin ? 'admin' : (await auth.entitlements(session.user.id)).length ? 'member' : 'student';
    }
    const result = await stacksyVoice({db: env.DB, env, who, tier, now: now ? now() : Date.now(), fetcher});
    return json({...result.body, signedIn: Boolean(session.user)}, result.status, {'cache-control': 'no-store'});
  }

  // Everything below needs a signed-in account.
  if (!session.user) return json({code: 'signed_out', message: MESSAGES.signed_out}, 401);
  const user = session.user;

  if (path === '/api/auth/resend-verification' && method === 'POST') {
    if (user.emailVerified) return json({ok: true, alreadyVerified: true});
    if (!emailConfigured(env)) return json({code: 'email_unavailable', message: 'Email is not set up yet.'}, 503);
    const sent = await sendVerification(user);
    return sent ? json({ok: true, message: MESSAGES.verify_sent}) : json({code: 'too_many_attempts', message: MESSAGES.verify_limit}, 429);
  }
  if (path === '/api/auth/change-password' && method === 'POST') {
    const result = await auth.changePassword(user.id, session.sessionId, await body(request));
    if (result.ok) return json({ok: true, signedOutDevices: result.signedOutDevices});
    const message = result.code === 'too_many_attempts' ? MESSAGES.too_many_attempts : result.code === 'wrong_password' ? MESSAGES.wrong_password : undefined;
    return json({code: result.code, message, errors: result.errors}, result.status);
  }
  if (path === '/api/progress' && method === 'POST') {
    const ok = await auth.recordProgress(user.id, await body(request));
    return ok ? json({ok: true}) : json({code: 'invalid_input'}, 400);
  }
  if (path === '/api/flashcards' && method === 'GET') {
    return json({decks: await auth.flashcards(user.id)});
  }
  if (path === '/api/flashcards' && method === 'POST') {
    const result = await auth.saveFlashcards(user.id, await body(request));
    return result.ok ? json({ok: true, updatedAt: result.updatedAt}) : json({code: 'invalid_input'}, 400);
  }

  // ---------- payments (Razorpay) ----------
  if (path.startsWith('/api/payments/')) {
    if (!paymentsConfigured(env)) return json({code: 'payments_unavailable', message: MESSAGES.payments_unavailable}, 503);
    if (path === '/api/payments/order' && method === 'POST') {
      let result;
      try {
        result = await payments.createOrder(user, (await body(request)).items, env, fetcher);
      } catch (error) {
        console.error('razorpay_order_error', error);
        return json({code: 'order_failed', message: MESSAGES.order_failed}, 502);
      }
      if (!result.ok) return json({code: result.code, message: result.code === 'already_owned' ? MESSAGES.already_owned : undefined}, result.code === 'already_owned' ? 409 : 400);
      const {order} = result;
      return json({orderId: order.id, amount: order.amount, currency: order.currency, products: JSON.parse(order.products), keyId: env.RAZORPAY_KEY_ID, name: user.name, email: user.email});
    }
    if (path === '/api/payments/verify' && method === 'POST') {
      const result = await payments.confirmCheckout(user.id, await body(request), env.RAZORPAY_KEY_SECRET as string);
      if (!result.ok) return json({code: result.code, message: MESSAGES.payment_unverified}, result.code === 'not_found' ? 404 : 400);
      await sendReceipt(result.unlocked);
      return json({ok: true, products: result.unlocked.products, paymentId: result.unlocked.paymentId, entitlements: await auth.entitlements(user.id)});
    }
    if (path === '/api/payments/failed' && method === 'POST') {
      const input = await body(request);
      await payments.recordFailure(user.id, input.orderId, input.reason);
      return json({ok: true});
    }
    if (path === '/api/payments/history' && method === 'GET') {
      return json({purchases: await payments.purchases(user.id)});
    }
  }

  // ---------- admin (house account) ----------
  if (path.startsWith('/api/admin/')) {
    if (!session.admin) return json({code: 'admin_only', message: MESSAGES.admin_only}, 403);
    if (path === '/api/admin/giveaway') {
      await ensureSchema(env.DB);
      if (method === 'GET') {
        const claims = await env.DB.prepare(
          'SELECT id, email, submitted_at AS submittedAt, fulfilled_at AS fulfilledAt FROM giveaway_claims ORDER BY id',
        ).all();
        return json({claims: claims.results ?? []});
      }
      if (method === 'POST') {
        const {id} = await body(request);
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return json({message: 'Invalid claim.'}, 400);
        const updated = await env.DB.prepare(
          'UPDATE giveaway_claims SET fulfilled_at = COALESCE(fulfilled_at, ?) WHERE id = ? RETURNING id',
        ).bind((now ?? Date.now)(), id).first();
        return updated ? json({ok: true}) : json({message: 'Claim not found.'}, 404);
      }
    }
    if (path === '/api/admin/users' && method === 'GET') {
      return json({users: await auth.searchUsers(url.searchParams.get('q') ?? '')});
    }
    const input = await body(request);
    const userId = typeof input.userId === 'string' ? input.userId : '';
    const target = userId ? await auth.findUser(userId) : null;
    if (!target) return json({code: 'not_found', message: 'That account no longer exists.'}, 404);
    const productId = typeof input.productId === 'string' ? input.productId : '';
    if (path === '/api/admin/grant' && method === 'POST') {
      if (!SUBJECTS.includes(productId) && !BUNDLES[productId]) return json({code: 'invalid_input', message: 'Unknown subject pack.'}, 400);
      const before = await auth.entitlements(target.id);
      await auth.grant(target.id, productId, 'admin', `by ${user.email}`);
      const added = (await auth.entitlements(target.id)).filter(id => !before.includes(id));
      let emailed = false;
      if (added.length && input.notify !== false && emailConfigured(env)) {
        await background(sendEmail(env, {to: target.email, ...unlockedEmail(target.name, added.map(id => SUBJECT_NAMES[id] ?? id), `${url.origin}/account/`)}, fetcher));
        emailed = true;
      }
      return json({ok: true, added, emailed});
    }
    if (path === '/api/admin/revoke' && method === 'POST') {
      return (await auth.revoke(target.id, productId)) ? json({ok: true}) : json({code: 'not_found', message: 'That account does not have this pack.'}, 404);
    }
    if (path === '/api/admin/sign-out' && method === 'POST') {
      return json({ok: true, signedOutDevices: await auth.signOutEverywhere(target.id)});
    }
  }
  return json({code: 'not_found'}, 404);
}
