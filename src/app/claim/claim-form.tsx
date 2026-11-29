'use client';

import Link from 'next/link';
import {useEffect, useState, type FormEvent} from 'react';
import styles from './claim.module.css';

export function ClaimForm() {
  const [status, setStatus] = useState<'loading' | 'open' | 'closed' | 'submitted' | 'unavailable'>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/giveaway').then(async response => {
      if (!response.ok) throw new Error();
      const result = await response.json();
      setStatus(result.closed ? 'closed' : 'open');
    }).catch(() => setStatus('unavailable'));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/giveaway', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({email: fields.get('email'), eligible: fields.has('eligible')}),
      });
      const result = await response.json();
      if (response.ok) setStatus('submitted');
      else if (result.closed) setStatus('closed');
      else setError(result.message ?? 'Please try again.');
    } catch {
      setError('We could not submit your claim. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (status === 'loading') return <p role="status">Checking availability…</p>;
  if (status === 'unavailable') return <p role="status">Claims are temporarily unavailable. Please check back shortly.</p>;
  if (status === 'closed') return <div role="status"><h2>All 50 spots have been claimed</h2><Link href="/">Explore NoteStack</Link></div>;
  if (status === 'submitted') return <div role="status">
    <h2>Claim received</h2>
    <p>We’ll review your claim and email access instructions if it’s eligible.</p>
    <p>Know another SSLC family? You can share <Link href="/claim/">this claim page</Link> with them.</p>
  </div>;

  return <form className={styles.form} onSubmit={submit}>
    <label className={styles.email}>
      Parent or guardian email
      <input name="email" type="email" autoComplete="email" required maxLength={254}/>
    </label>
    <label className={styles.check}>
      <input name="eligible" type="checkbox" required/>
      <span>I’m a parent or guardian of a Karnataka State Board Class 10 (SSLC) student studying in English medium.</span>
    </label>
    <small>We’ll use this email to review and fulfill your giveaway claim.</small>
    <button disabled={busy} type="submit">{busy ? 'Submitting…' : 'Claim a free bundle'}</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}
