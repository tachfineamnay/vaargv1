'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { MaisonMark } from '../design-system/primitives/Navigation';
import { SITE_CONFIG } from '../lib/site';
import { NewsletterForm } from './NewsletterForm';
import { useCommerceI18n } from './useCommerceI18n';

const footerCopy = {
  en: { description: 'A considered collection, made for the moments that matter.', explore: 'Explore', assistance: 'At your service', privacy: 'Privacy & preferences', status: 'Service status' },
  fr: { description: 'Une collection choisie pour les moments qui comptent.', explore: 'Découvrir', assistance: 'À votre service', privacy: 'Confidentialité et préférences', status: 'État du service' },
  de: { description: 'Eine ausgewählte Kollektion für die besonderen Momente.', explore: 'Entdecken', assistance: 'Für Sie da', privacy: 'Datenschutz & Einstellungen', status: 'Servicestatus' },
};

export function StorefrontFooter({ brandName = SITE_CONFIG.name, description, shopperEnabled = true, archiveEnabled = true }: { brandName?: string; description?: string | undefined; shopperEnabled?: boolean; archiveEnabled?: boolean }): ReactElement {
  const { locale, t } = useCommerceI18n();
  const copy = footerCopy[locale];
  return (
    <footer className="site-footer" data-testid="site-footer">
      <NewsletterForm />
      <div className="site-footer__content">
        <div className="site-footer__identity">
          <Link href="/" className="site-footer__brand"><MaisonMark /><span>{brandName}</span></Link>
          <p>{description ?? copy.description}</p>
        </div>
        <nav aria-label={copy.explore}>
          <h2>{copy.explore}</h2>
          <ul>
            <li><Link href="/collections">{t('nav.collections')}</Link></li>
            <li><Link href="/products">{t('nav.products')}</Link></li>
            {archiveEnabled ? <li><Link href="/coffre-archives">{t('archive.title')}</Link></li> : null}
            {shopperEnabled ? <li><Link href="/salon-prive">Salon Privé</Link></li> : null}
          </ul>
        </nav>
        <nav aria-label={copy.assistance}>
          <h2>{copy.assistance}</h2>
          <ul>
            <li><Link href="/account">{t('account.title')}</Link></li>
            <li><Link href="/account/support">{t('merchant.nav.support')}</Link></li>
            <li><Link href="/preferences">{copy.privacy}</Link></li>
            <li><Link href="/health">{copy.status}</Link></li>
          </ul>
        </nav>
      </div>
      <div className="site-footer__bottom"><span>© {new Date().getFullYear()} {brandName}</span><span>{shopperEnabled ? 'Atelier · Salon Privé' : 'Atelier'}</span></div>
    </footer>
  );
}
