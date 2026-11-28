import type { Metadata } from 'next';
import type { ReactElement } from 'react';
import { AccountCallback } from '../../../components/account/AccountCallback';
import { t } from '../../../lib/i18n';

export const dynamic = 'force-dynamic';
/** The URL carries a one-time OAuth code: never indexed, never sent as Referer. */
export const metadata: Metadata = { robots: { index: false, follow: false }, referrer: 'no-referrer' };

export default function AccountCallbackPage(): ReactElement {
  return (
    <>
      <section className="page-head">
        <h1>{t('callback.title')}</h1>
      </section>
      <AccountCallback />
    </>
  );
}
