'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { useCommerceI18n } from './useCommerceI18n';

/** Localized header entry to the customer account area (FL09). */
export function AccountNavLink(): ReactElement {
  const { t } = useCommerceI18n();
  return (
    <Link href="/account" className="site-header__account" data-testid="nav-account">
      {t('nav.account')}
    </Link>
  );
}
