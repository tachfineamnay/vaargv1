import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountPrivacy } from '../../../components/account/AccountPrivacy';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountPrivacyPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('account.privacy')}</h1>
      </section>
      <AccountPrivacy />
    </>
  );
}
