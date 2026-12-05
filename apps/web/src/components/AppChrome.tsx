'use client';

import type { ReactElement, ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { CompareTray } from './CompareTray';
import { PersonalShopperDrawer } from './PersonalShopperDrawer';
import { useOptionalPersonalShopper } from './PersonalShopperProvider';
import { ShopperDock } from './ShopperDock';
import { StorefrontFooter } from './StorefrontFooter';
import { StorefrontHeader } from './StorefrontHeader';
import { useCommerceI18n } from './useCommerceI18n';
import { SITE_CONFIG } from '../lib/site';
import type { StorefrontBrandConfig } from '@vaarg/shared';

/** Keep the shopper and its conversation mounted across storefront navigation. */
export function AppChrome({ children, brandName = SITE_CONFIG.name, brandDescription, shopperEnabled = true, archiveEnabled = true, brand }: { children: ReactNode; brandName?: string; brandDescription?: string | undefined; shopperEnabled?: boolean; archiveEnabled?: boolean; brand?: StorefrontBrandConfig | undefined }): ReactElement {
  const pathname = usePathname() ?? '';
  const merchant = pathname === '/join' || pathname === '/merchant' || pathname.startsWith('/merchant/');
  const shopper = useOptionalPersonalShopper();
  const { t } = useCommerceI18n();

  return <>
    <a href="#main" className="skip-link">{t('nav.skip')}</a>
    {!merchant && <StorefrontHeader brandName={brandName} shopperEnabled={shopperEnabled} archiveEnabled={archiveEnabled} brand={brand} />}
    <main id="main" className={merchant ? 'merchant-main' : 'storefront-main'}>{children}</main>
    {!merchant && <>
      <PersonalShopperDrawer />
      <CompareTray />
      {pathname !== '/salon-prive' && <div hidden={shopper?.isOpen}><ShopperDock /></div>}
      {!pathname.startsWith('/account') && <StorefrontFooter brandName={brandName} description={brandDescription} shopperEnabled={shopperEnabled} archiveEnabled={archiveEnabled} />}
    </>}
  </>;
}
