import type { ReactElement } from 'react';
import { MerchantSettings } from '../../../components/merchant/MerchantSettings';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.settings" /></h1>
      </section>
      <MerchantSettings />
    </>
  );
}
