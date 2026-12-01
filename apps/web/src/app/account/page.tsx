import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountOverview } from '../../components/account/AccountOverview';
import { CommerceText } from '../../components/CommerceText';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountOverviewPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="account.title" /></h1>
      </section>
      <AccountOverview />
    </>
  );
}
