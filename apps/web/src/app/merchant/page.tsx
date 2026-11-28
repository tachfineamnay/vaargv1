import type { ReactElement } from 'react';
import { MerchantDashboard } from '../../components/merchant/MerchantDashboard';
import { t } from '../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('merchant.title')}</h1>
      </section>
      <MerchantDashboard />
    </>
  );
}
