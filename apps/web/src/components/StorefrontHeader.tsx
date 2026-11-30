import Link from 'next/link';
import type { ReactElement } from 'react';
import { CartTrigger } from './Cart';
import { NAVIGATION, SITE_CONFIG } from '../lib/site';
import { PersonalShopperTrigger } from './PersonalShopperDrawer';
import { AccountNavLink } from './AccountNavLink';
import { MaisonMark } from '../design-system/primitives/Navigation';

export function StorefrontHeader(): ReactElement {
  return (
    <div className="premium-header-wrap">
      <header className="site-header liquid-glass-header" data-testid="site-header">
        <Link href="/" className="brand" aria-label={`${SITE_CONFIG.name} home`}>
          <MaisonMark /> {SITE_CONFIG.name}
        </Link>
        <div className="site-header__actions">
          <nav aria-label="Primary" className="site-nav">
            <ul>{NAVIGATION.map((item) => <li key={item.href}><Link href={item.href}>{item.label}</Link></li>)}</ul>
          </nav>
          <AccountNavLink />
          <CartTrigger />
          <PersonalShopperTrigger />
        </div>
      </header>
    </div>
  );
}
