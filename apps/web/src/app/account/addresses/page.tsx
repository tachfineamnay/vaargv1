import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountAddresses } from '../../../components/account/AccountOrders';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountAddressesPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('account.addresses')}</h1>
      </section>
      <AccountAddresses />
    </>
  );
}
