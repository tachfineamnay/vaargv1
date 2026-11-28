import type { ReactElement } from 'react';
import { MerchantSettings } from '../../../components/merchant/MerchantSettings';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('merchant.nav.settings')}</h1>
      </section>
      <MerchantSettings />
    </>
  );
}
