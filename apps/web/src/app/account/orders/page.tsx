import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountOrders } from '../../../components/account/AccountOrders';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountOrdersPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="account.orders" /></h1>
      </section>
      <AccountOrders />
    </>
  );
}
