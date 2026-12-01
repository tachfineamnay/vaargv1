'use client';

import type { ReactElement, ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { CompareTray } from './CompareTray';
import { PersonalShopperDrawer } from './PersonalShopperDrawer';
import { useOptionalPersonalShopper } from './PersonalShopperProvider';
import { ShopperDock } from './ShopperDock';
import { StorefrontFooter } from './StorefrontFooter';
import { StorefrontHeader } from './StorefrontHeader';

/** Keep the shopper and its conversation mounted across storefront navigation. */
export function AppChrome({ children }: { children: ReactNode }): ReactElement {
  const pathname = usePathname() ?? '';
  const merchant = pathname === '/merchant' || pathname.startsWith('/merchant/');
  const shopper = useOptionalPersonalShopper();

  return <>
    {!merchant && <StorefrontHeader />}
    <main id="main" className={merchant ? 'merchant-main' : 'storefront-main'}>{children}</main>
    {!merchant && <>
      <PersonalShopperDrawer />
      <CompareTray />
      {pathname !== '/salon-prive' && <div hidden={shopper?.isOpen}><ShopperDock /></div>}
      {!pathname.startsWith('/account') && <StorefrontFooter />}
    </>}
  </>;
}
