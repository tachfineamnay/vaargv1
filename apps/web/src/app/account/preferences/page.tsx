import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountPreferences } from '../../../components/account/AccountPreferences';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountPreferencesPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('account.preferences')}</h1>
      </section>
      <AccountPreferences />
    </>
  );
}
