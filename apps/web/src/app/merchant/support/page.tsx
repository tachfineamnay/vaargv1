import type { ReactElement } from 'react';
import { SupportInbox } from '../../../components/merchant/MerchantSupport';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="support.inbox" /></h1>
      </section>
      <SupportInbox />
    </>
  );
}
