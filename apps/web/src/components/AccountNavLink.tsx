'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { useCommerceI18n } from './useCommerceI18n';

/** Localized header entry to the customer account area (FL09). */
export function AccountNavLink(): ReactElement {
  const { t } = useCommerceI18n();
  return (
    <Link href="/account" className="site-header__account" aria-label={t('nav.account')} data-testid="nav-account">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></svg>
      <span className="header-action__label">{t('nav.account')}</span>
    </Link>
  );
}
