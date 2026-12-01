'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactElement } from 'react';
import { usePathname } from 'next/navigation';
import { CartTrigger } from './Cart';
import { NAVIGATION, SITE_CONFIG } from '../lib/site';
import { PersonalShopperTrigger } from './PersonalShopperDrawer';
import { AccountNavLink } from './AccountNavLink';
import { MaisonMark } from '../design-system/primitives/Navigation';
import { useCommerceI18n } from './useCommerceI18n';
import type { MessageKey } from '../lib/i18n';
import { AtelierIcon } from '../design-system/primitives/AtelierIcon';

const navigationLabels: Record<string, MessageKey> = {
  '/collections': 'nav.collections', '/products': 'nav.products', '/search': 'nav.search', '/compare': 'nav.compare',
};

/** LiquidHeader reference shell, with stable Next links and existing controls. */
export function StorefrontHeader(): ReactElement {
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
  const links = [{ href: '/', label: t('home.eyebrow') }, ...NAVIGATION];
  const label = (item: (typeof NAVIGATION)[number]) => navigationLabels[item.href] ? t(navigationLabels[item.href]!) : item.label;
  return <div className="sticky top-3 lg:top-4 z-40 px-4 sm:px-gutter-xl pointer-events-none">
    <header id="liquid-header" data-testid="site-header" className={`liquid-glass-header pointer-events-auto max-w-6xl mx-auto min-h-12 lg:min-h-14 px-4 lg:px-5 rounded-full backdrop-blur-2xl backdrop-saturate-150 border border-light-outline-variant flex items-center justify-between gap-3 lg:gap-4 xl:gap-6${scrolled ? ' is-scrolled' : ''}`}>
      <Link href="/" aria-label={`${SITE_CONFIG.name} home`} className="flex items-center gap-2 lg:gap-3 rounded-full shrink-0"><MaisonMark /><span className="font-display text-title-md lg:text-title-lg text-espresso tracking-wide whitespace-nowrap">{SITE_CONFIG.name}</span></Link>
      <nav aria-label="Primary" className="hidden lg:flex items-center gap-0.5 xl:gap-1"><ul className="flex items-center gap-1 list-none m-0 p-0">{links.map((item) => <li key={item.href}><Link aria-current={active(item.href) ? 'page' : undefined} className="liquid-nav-link px-2.5 xl:px-3.5 py-1.5 rounded-full font-label text-label-md text-light-on-surface-variant hover:text-espresso hover:bg-light-surface-container-low whitespace-nowrap" href={item.href}>{item.href === '/salon-prive' ? <AtelierIcon name="sparkles" /> : item.href === '/coffre-archives' ? <AtelierIcon name="archive" /> : null}{label(item)}</Link></li>)}</ul></nav>
      <div className="site-header__actions flex items-center gap-2 shrink-0"><AccountNavLink /><CartTrigger /><PersonalShopperTrigger /></div>
    </header>
    <nav aria-label="Primary" className="reference-mobile-nav lg:hidden pointer-events-auto max-w-6xl mx-auto overflow-x-auto pt-2"><ul className="flex items-center gap-1.5 list-none m-0 p-0 w-max">{links.map((item) => <li key={item.href}><Link aria-current={active(item.href) ? 'page' : undefined} className="liquid-nav-link inline-flex items-center min-h-10 px-3.5 py-1.5 rounded-full bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-espresso whitespace-nowrap" href={item.href}>{item.href === '/salon-prive' ? <AtelierIcon name="sparkles" /> : item.href === '/coffre-archives' ? <AtelierIcon name="archive" /> : null}{label(item)}</Link></li>)}</ul></nav>
  </div>;
}
