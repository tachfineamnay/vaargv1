import type { ReactElement } from 'react';
import { MerchantDashboard } from '../../components/merchant/MerchantDashboard';
import { CommerceText } from '../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.title" /></h1>
      </section>
      <MerchantDashboard />
    </>
  );
}
