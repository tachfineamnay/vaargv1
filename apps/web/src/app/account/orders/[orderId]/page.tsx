import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountOrderDetail } from '../../../../components/account/AccountOrders';
import { CommerceText } from '../../../../components/CommerceText';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** The order id is only a lookup key; ownership is enforced by the API for the verified customer. */
export default async function AccountOrderPage({ params }: { params: Promise<{ orderId: string }> }): Promise<ReactElement> {
  const { orderId } = await params;
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="account.orders" /></h1>
      </section>
      <AccountOrderDetail orderId={orderId} />
    </>
  );
}
