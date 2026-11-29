import type {Metadata} from 'next';
import Link from 'next/link';
import {Brand} from '@/components/brand';
import {ClaimForm} from './claim-form';

export const metadata: Metadata = {
  title: 'Claim a free SSLC study bundle',
  description: 'NoteStack is giving away 50 Class 10 study bundles for Karnataka State Board English-medium students.',
};

export default function ClaimPage() {
  return <div className="account-page wrap">
    <header className="account-header"><Link href="/" aria-label="NoteStack home"><Brand/></Link></header>
    <main>
      <span className="section-kicker">NOTESTACK GIVEAWAY</span>
      <h1>50 free SSLC study bundles</h1>
      <p className="account-intro">For Karnataka State Board Class 10 students studying in English medium. The bundle includes Mathematics, Science and Social Science.</p>
      <p>One bundle per student. Claims are reviewed in the order received. Sharing is optional.</p>
      <ClaimForm/>
    </main>
  </div>;
}
