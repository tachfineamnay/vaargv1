import type { ReactElement } from 'react';
import { AccountSupport } from '../../../components/account/AccountSupport';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';

export default function Page(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('merchant.nav.support')}</h1>
      </section>
      <AccountSupport />
    </>
  );
}
