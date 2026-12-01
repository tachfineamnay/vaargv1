import type { ReactElement } from 'react';
import { CustomerDirectory } from '../../../components/merchant/MerchantCustomers';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.customers" /></h1>
      </section>
      <CustomerDirectory />
    </>
  );
}
