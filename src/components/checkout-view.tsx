'use client';

import Link from 'next/link';
import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, ArrowLeft, ArrowRight, CheckCircle2, Loader2, Lock, ShieldCheck, XCircle} from 'lucide-react';
import {Brand} from '@/components/brand';
import {products} from '@/lib/catalog';
import {BUNDLE_PRICE, IDS, normaliseBag, priceBag} from '@/lib/cart.mjs';
import {fetchSession, useSession} from '@/lib/auth-client';
import {createOrder, loadRazorpay, openCheckout, reportFailure, verifyPayment} from '@/lib/payments-client';
import styles from './checkout.module.css';

const BAG_KEY = 'ns-bag-v1';
const money = (rupees: number) => `₹${rupees.toLocaleString('en-IN')}`;
const firstChapter: Record<string, string> = {mathematics: '/learn/maths/', science: '/learn/science/', 'social-science': '/learn/social-science/'};

type Stage =
  | {name: 'choose'}
  | {name: 'working'; label: string}
  | {name: 'paid'; paymentId: string; subjects: string[]}
  | {name: 'confirming'; paymentId: string}
  | {name: 'cancelled'}
  | {name: 'failed'; message: string}
  | {name: 'unavailable'; message: string};

function readBag(): string[] {
  try {return normaliseBag(JSON.parse(localStorage.getItem(BAG_KEY) ?? '[]'));} catch {return [];}
}
function writeBag(ids: string[]) {
  try {localStorage.setItem(BAG_KEY, JSON.stringify(ids));} catch {/* private mode */}
}

/** The /checkout/ page: choose packs, pay with Razorpay, and see the result. */
export function CheckoutView() {
  const session = useSession();
  const [selected, setSelected] = useState<string[] | null>(null);
  const [stage, setStage] = useState<Stage>({name: 'choose'});

  // Start from ?items=science,mathematics (links from locked chapters), else the saved bag.
  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('items');
    const wanted = fromUrl ? normaliseBag(fromUrl.split(',').flatMap(id => id === 'core-collection' ? IDS : [id])) : readBag();
    setSelected(wanted.length ? wanted : [...IDS]);
  }, []);

  const owned = session.status === 'signed-in' ? session.entitlements : [];
  const toBuy = useMemo(() => (selected ?? []).filter(id => !owned.includes(id)), [selected, owned]);
  const pricing = priceBag(toBuy);
  const names = (ids: string[]) => products.filter(p => ids.includes(p.id)).map(p => p.title);

  const toggle = (id: string) => setSelected(list => {
    const next = (list ?? []).includes(id) ? (list ?? []).filter(x => x !== id) : [...(list ?? []), id];
    return normaliseBag(next);
  });

  // When the checkout callback could not be confirmed (for example the network dropped), the
  // webhook unlocks the order a little later. Watch the account for it.
  useEffect(() => {
    if (stage.name !== 'confirming') return;
    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      const latest = await fetchSession();
      if (latest.status === 'signed-in' && toBuy.length && toBuy.every(id => latest.entitlements.includes(id))) {
        clearInterval(timer);
        session.refresh();
        setStage({name: 'paid', paymentId: stage.paymentId, subjects: toBuy});
      } else if (tries >= 12) clearInterval(timer);
    }, 5000);
    return () => clearInterval(timer);
  }, [stage, toBuy, session]);

  async function pay() {
    if (!toBuy.length) return;
    setStage({name: 'working', label: 'Preparing your order…'});
    const [created, loaded] = await Promise.all([createOrder(toBuy), loadRazorpay()]);
    if (!created.ok) {
      if (created.code === 'payments_unavailable') setStage({name: 'unavailable', message: created.message ?? 'Online payment is not open yet.'});
      else if (created.code === 'already_owned') {session.refresh(); setStage({name: 'choose'});}
      else setStage({name: 'failed', message: created.message ?? 'We could not start the payment. Please try again.'});
      return;
    }
    if (!loaded) {setStage({name: 'failed', message: 'The Razorpay payment window could not load. Check your connection or turn off any blocker, then try again.'}); return;}
    setStage({name: 'working', label: 'Complete the payment in the Razorpay window…'});
    const outcome = await openCheckout(created.order, names(toBuy).join(' + '));
    if (outcome.kind === 'cancelled') {
      reportFailure(created.order.orderId, 'Payment window closed by student');
      setStage({name: 'cancelled'});
      return;
    }
    if (outcome.kind === 'failed') {setStage({name: 'failed', message: outcome.message}); return;}
    setStage({name: 'working', label: 'Payment received. Unlocking your subjects…'});
    const verified = await verifyPayment(outcome.orderId, outcome.paymentId, outcome.signature);
    if (verified.ok) {
      writeBag(readBag().filter(id => !verified.entitlements.includes(id)));
      session.refresh();
      setStage({name: 'paid', paymentId: verified.paymentId, subjects: toBuy});
    } else {
      setStage({name: 'confirming', paymentId: outcome.paymentId});
    }
  }

  const busy = stage.name === 'working';
  return <main className={`wrap ${styles.page}`}>
    <Link href="/" aria-label="NoteStack home"><Brand/></Link>

    {stage.name === 'paid' ? <section className={styles.result} aria-live="polite">
      <CheckCircle2 className={styles.ok} size={40}/>
      <h1>You’re all set.</h1>
      <p>{names(stage.subjects).join(', ')} {stage.subjects.length > 1 ? 'are' : 'is'} unlocked in your account. A receipt is on its way to your email.</p>
      <p className={styles.small}>Payment ID: <code>{stage.paymentId}</code></p>
      <div className={styles.actions}>
        {stage.subjects.map(id => <Link key={id} className={styles.primary} href={firstChapter[id]}>Open {products.find(p => p.id === id)?.title} <ArrowRight size={16}/></Link>)}
        <Link className={styles.secondary} href="/account/">My account</Link>
      </div>
    </section> : stage.name === 'confirming' ? <section className={styles.result} aria-live="polite">
      <Loader2 className={styles.spin} size={36}/>
      <h1>Payment received. Confirming…</h1>
      <p>Razorpay has your payment and we are confirming it. Your subjects usually unlock within a minute, and this page updates by itself. You do not need to pay again.</p>
      <p className={styles.small}>Payment ID: <code>{stage.paymentId}</code>. If nothing unlocks in 15 minutes, email us this ID.</p>
    </section> : stage.name === 'unavailable' ? <section className={styles.result}>
      <Lock size={36}/>
      <h1>Payments are almost ready.</h1>
      <p>{stage.message} Your bag stays saved on this browser, and the first chapter of every subject is free.</p>
      <div className={styles.actions}><Link className={styles.secondary} href="/"><ArrowLeft size={16}/>Back to the homepage</Link></div>
    </section> : <section>
      <span className="section-kicker">CHECKOUT</span>
      <h1 className={styles.title}>Unlock your subjects.</h1>

      {stage.name === 'cancelled' && <p className={styles.notice} role="status"><XCircle size={18}/>Payment cancelled. Nothing was charged. You can try again whenever you are ready.</p>}
      {stage.name === 'failed' && <p className={`${styles.notice} ${styles.error}`} role="alert"><AlertCircle size={18}/><span>{stage.message} If money left your account, Razorpay refunds failed payments automatically within 5 to 7 working days.</span></p>}

      {session.status === 'loading' || selected === null ? <p className={styles.small}><Loader2 className={styles.spin} size={16}/> Loading…</p>
        : session.status !== 'signed-in' ? <div className={styles.card}>
          <p>Sign in or create a free account first, so your subjects unlock on your account and work on your phone and laptop.</p>
          <div className={styles.actions}>
            <Link className={styles.primary} href="/sign-in/?next=/checkout/">Sign in <ArrowRight size={16}/></Link>
            <Link className={styles.secondary} href="/sign-up/?next=/checkout/">Create a free account</Link>
          </div>
        </div>
        : <div className={styles.card}>
          <p className={styles.small}>Signed in as <strong>{session.user.email}</strong></p>
          <ul className={styles.list}>
            {products.map(p => {
              const has = owned.includes(p.id);
              return <li key={p.id}>
                <label className={has ? styles.owned : undefined}>
                  <input type="checkbox" checked={has || (selected ?? []).includes(p.id)} disabled={has || busy} onChange={() => toggle(p.id)}/>
                  <span>{p.title}</span>
                  <strong>{has ? 'Owned' : money(p.price)}</strong>
                </label>
              </li>;
            })}
          </ul>
          {toBuy.length > 0 ? <>
            {pricing.saving > 0 && <div className={styles.row}><span>Core Collection saving</span><span>−{money(pricing.saving)}</span></div>}
            <div className={`${styles.row} ${styles.total}`}><span>Total</span><span>{money(pricing.total)}</span></div>
            {toBuy.length === 2 && owned.length === 0 && <p className={styles.small}>Add the third subject for {money(BUNDLE_PRICE - pricing.total)} more and get all three as the Core Collection.</p>}
            <button className={styles.pay} onClick={pay} disabled={busy}>
              {busy ? <><Loader2 className={styles.spin} size={18}/>{stage.label}</> : <>Pay {money(pricing.total)} securely <ArrowRight size={18}/></>}
            </button>
            <p className={styles.small}><ShieldCheck size={14}/> Payments by Razorpay: UPI, cards, net banking and wallets. NoteStack never sees your card or UPI details. One-time payment for the SSLC 2027 edition.</p>
          </> : <p>{owned.length >= IDS.length ? 'You own every subject already.' : 'Choose at least one subject.'} <Link href="/account/">Go to my account</Link></p>}
        </div>}
      <nav className={styles.actions} aria-label="Continue browsing"><Link className="text-action" href="/"><ArrowLeft size={16}/>Back to the homepage</Link></nav>
    </section>}
  </main>;
}
