'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactElement } from 'react';
import { usePathname } from 'next/navigation';
import { CartTrigger } from './Cart';
import { NAVIGATION, SITE_CONFIG } from '../lib/site';
import { brandNavigation } from '../lib/brand';
import type { StorefrontBrandConfig } from '@vaarg/shared';
import { PersonalShopperTrigger } from './PersonalShopperDrawer';
import { AccountNavLink } from './AccountNavLink';
import { LiquidGlassShell, MaisonMark } from '../design-system/primitives/Navigation';
import { useCommerceI18n } from './useCommerceI18n';
import type { MessageKey } from '../lib/i18n';
import { AtelierIcon } from '../design-system/primitives/AtelierIcon';

const navigationLabels: Record<string, MessageKey> = {
  '/collections': 'nav.collections', '/products': 'nav.products', '/search': 'nav.search', '/compare': 'nav.compare',
};

/** LiquidHeader reference shell, with stable Next links and existing controls. */
export function StorefrontHeader({ brandName = SITE_CONFIG.name, shopperEnabled = true, archiveEnabled = true, brand }: { brandName?: string; shopperEnabled?: boolean; archiveEnabled?: boolean; brand?: StorefrontBrandConfig | undefined }): ReactElement {
  const { t } = useCommerceI18n();
  const pathname = usePathname() ?? '';
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 24);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  const active = (href: string) => pathname === href || (href !== '/' && pathname.startsWith(`${href}/`));
  const configured = brandNavigation(brand);
  const items = configured.length
    ? configured
    : NAVIGATION.filter(item => (shopperEnabled || item.href !== '/salon-prive') && (archiveEnabled || item.href !== '/coffre-archives'));
  const links = [{ href: '/', label: t('home.eyebrow') }, ...items];
  const label = (item: (typeof NAVIGATION)[number]) => navigationLabels[item.href] ? t(navigationLabels[item.href]!) : item.label;
  const renderLinks = (className: string) => links.map((item) => (
    <li key={item.href}>
      <Link aria-current={active(item.href) ? 'page' : undefined} className={`liquid-nav-link rounded-full font-label text-label-md whitespace-nowrap ${className}`} href={item.href}>
        {item.href === '/salon-prive' ? <AtelierIcon name="sparkles" /> : null}
        {item.href === '/coffre-archives' ? <AtelierIcon name="archive" /> : null}
        {label(item)}
      </Link>
    </li>
  ));
  return (
    <LiquidGlassShell
      id="liquid-header"
      testId="site-header"
      isScrolled={scrolled}
      brandSlot={<Link href="/" className="liquid-brand flex min-w-0 xl:shrink-0 items-center gap-2 rounded-full"><MaisonMark /><span className="font-display text-title-md text-espresso tracking-wide">{brandName}</span></Link>}
      centerSlot={<nav aria-label={t('nav.primary')} className="hidden xl:flex items-center"><ul className="flex items-center gap-1 list-none m-0 p-0">{renderLinks('px-2.5 py-1.5 text-light-on-surface-variant hover:text-espresso hover:bg-light-surface-container-low')}</ul></nav>}
      trailingSlot={<div className="site-header__actions flex items-center gap-2 shrink-0"><AccountNavLink /><CartTrigger /><PersonalShopperTrigger /></div>}
    >
      <nav aria-label={t('nav.primary')} className="reference-mobile-nav xl:hidden pointer-events-auto max-w-6xl mx-auto overflow-x-auto pt-2">
        <ul className="flex items-center gap-1.5 list-none m-0 p-0 w-max">{renderLinks('min-h-11 px-3.5 py-1.5 bg-light-surface-container-low border border-light-outline-variant text-espresso')}</ul>
      </nav>
    </LiquidGlassShell>
  );
}
