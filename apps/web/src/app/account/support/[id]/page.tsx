import type { ReactElement } from 'react';
import { AccountSupportCase } from '../../../../components/account/AccountSupport';
import { CommerceText } from '../../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }): Promise<ReactElement> {
  const { id } = await params;
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="merchant.nav.support" /></h1>
      </section>
      <AccountSupportCase caseId={id} />
    </>
  );
}
