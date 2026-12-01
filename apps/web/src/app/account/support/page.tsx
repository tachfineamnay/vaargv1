import type { ReactElement } from 'react';
import { AccountSupport } from '../../../components/account/AccountSupport';
import { CommerceText } from '../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.support" /></h1>
      </section>
      <AccountSupport />
    </>
  );
}
