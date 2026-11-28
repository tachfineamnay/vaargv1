import type { ReactElement } from 'react';
import { SupportInbox } from '../../../components/merchant/MerchantSupport';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('support.inbox')}</h1>
      </section>
      <SupportInbox />
    </>
  );
}
