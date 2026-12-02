import type { ReactElement } from 'react';
import { Customer360View } from '../../../../components/merchant/MerchantCustomers';
import { CommerceText } from '../../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }): Promise<ReactElement> {
  const { id } = await params;
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.customers" /></h1>
      </section>
      <Customer360View customerId={id} />
    </>
  );
}
