'use client';

import {useEffect, useState} from 'react';

type Claim = {id: number; email: string; submittedAt: number; fulfilledAt: number | null};
const date = new Intl.DateTimeFormat('en-IN', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata'});

async function loadClaims(): Promise<Claim[]> {
  const response = await fetch('/api/admin/giveaway');
  if (!response.ok) throw new Error('Could not load claims.');
  return (await response.json()).claims;
}

export function GiveawayClaims() {
  const [claims, setClaims] = useState<Claim[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    loadClaims().then(setClaims).catch(() => setError('Could not load claims. Reload the page to retry.'));
  }, []);

  async function markSent(id: number) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/admin/giveaway', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id}),
      });
      if (!response.ok) throw new Error();
      setClaims(await loadClaims());
    } catch {
      setError('Could not refresh the claim status. Reload the page to check.');
    } finally {
      setBusy(false);
    }
  }

  return <section aria-labelledby="giveaway-heading">
    <h2 id="giveaway-heading">Giveaway claims{claims && ` (${claims.length}/50)`}</h2>
    <p>Review claims in submission order. Use the student access controls to unlock All three once the recipient has an account, then mark the claim sent after sending access instructions.</p>
    {error && <p role="alert">{error}</p>}
    {!claims && !error && <p>Loading claims…</p>}
    {claims?.length === 0 && <p>No claims yet.</p>}
    {!!claims?.length && <ul className="admin-list">
      {claims.map(claim => <li key={claim.id}>
        <div className="admin-who">
          <strong>{claim.email}</strong>
          <small>Submitted {date.format(claim.submittedAt)} IST</small>
        </div>
        {claim.fulfilledAt ? <span>Sent {date.format(claim.fulfilledAt)} IST</span> :
          <button type="button" disabled={busy} onClick={() => void markSent(claim.id)}>Mark sent</button>}
      </li>)}
    </ul>}
  </section>;
}
