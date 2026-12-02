import type { ReactElement } from 'react';
import { SupportCaseDetail } from '../../../../components/merchant/MerchantSupport';
import { CommerceText } from '../../../../components/CommerceText';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }): Promise<ReactElement> {
  const { id } = await params;
  return (
    <>
      <section className="page-head">
        <h1><CommerceText messageKey="support.inbox" /></h1>
      </section>
      <SupportCaseDetail caseId={id} />
    </>
  );
}
