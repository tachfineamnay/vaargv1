import type { ReactElement } from 'react';
import { CustomerDirectory } from '../../../components/merchant/MerchantCustomers';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('merchant.nav.customers')}</h1>
      </section>
      <CustomerDirectory />
    </>
  );
}
