import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountPreferences } from '../../../components/account/AccountPreferences';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountPreferencesPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="account.preferences" /></h1>
      </section>
      <AccountPreferences />
    </>
  );
}
