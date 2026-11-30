import type { ReactElement } from 'react';
import Link from 'next/link';
import { PersonalShopperDrawer } from '../../components/PersonalShopperDrawer';
import { AdaptiveSectionBoundary } from '../../components/AdaptiveSectionBoundary';
import { t } from '../../lib/i18n';

/** Reference Salon workspace: both columns use the existing shared session. */
export default function SalonPrivePage(): ReactElement {
  return <div className="flex-1 max-w-6xl w-full mx-auto pt-6 lg:pt-gutter-xl pb-8 lg:pb-16 flex flex-col gap-5 lg:gap-gutter-xl">
    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-light-outline-variant pb-5">
      <div className="flex flex-col gap-1.5"><span className="font-mono text-mono-sm text-light-on-surface-variant uppercase tracking-wider">Salon Privé</span>
        <h1 className="font-display text-display-md font-bold text-espresso text-balance">{t('shopper.title')}</h1></div>
      <Link href="/" className="px-4 py-2 rounded-full bg-ivory border border-light-outline-variant text-espresso">{t('common.backHome')}</Link>
    </div>
    <section aria-label={t('shopper.title')} className="grid grid-cols-12 gap-5 lg:gap-gutter-xl items-start">
      <div className="col-span-12 lg:col-span-5 flex flex-col gap-5 lg:rounded-xl lg:bg-light-surface-container-low lg:border lg:border-light-outline-variant lg:p-gutter-lg"><PersonalShopperDrawer embedded /></div>
      <div className="col-span-12 lg:col-span-7 flex flex-col gap-5"><div className="rounded-xl bg-light-surface-container-low border border-light-outline-variant p-gutter-lg"><h2 className="font-display text-headline-lg text-espresso">{t('home.recentTitle')}</h2><p>{t('shopper.emptyHint')}</p><Link href="/products" className="section__link">{t('nav.products')} →</Link></div><AdaptiveSectionBoundary /></div>
    </section>
  </div>;
}
