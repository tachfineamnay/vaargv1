import type { Metadata } from 'next';
import type { ReactElement, ReactNode } from 'react';
import { MerchantShell } from '../../components/merchant/MerchantShell';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'VAARG Merchant Studio', robots: { index: false, follow: false }, referrer: 'no-referrer' };

/** FL10 merchant workspace: separate auth plane (merchant session cookie), never indexed or cached. */
export default function MerchantLayout({ children }: { children: ReactNode }): ReactElement {
  return <div className="merchant-area"><MerchantShell>{children}</MerchantShell></div>;
}
