import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountPrivacy } from '../../../components/account/AccountPrivacy';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountPrivacyPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="account.privacy" /></h1>
      </section>
      <AccountPrivacy />
    </>
  );
}
