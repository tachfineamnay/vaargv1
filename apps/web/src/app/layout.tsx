import type { Metadata } from 'next';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import './globals.css';
import '../design-system/surfaces.css';
import '../design-system/workspace.css';
import { CompareProvider } from '../components/CompareProvider';
import { PersonalShopperProvider } from '../components/PersonalShopperProvider';
import { CartProvider } from '../components/CartProvider';
import { SessionProvider } from '../components/SessionProvider';
import { AppChrome } from '../components/AppChrome';
import { SITE_CONFIG } from '../lib/site';
import { requestPresentation } from '../lib/storefront';
import { brandCssVariables } from '../lib/brand';
import { t } from '../lib/i18n';

export async function generateMetadata(): Promise<Metadata> {
  const { name, locale, tagline, description } = await requestPresentation();
  return {
    title: tagline ? `${name} — ${tagline}` : name === SITE_CONFIG.name ? `${name} — ${SITE_CONFIG.tagline}` : name,
    description: description ?? (name === SITE_CONFIG.name ? SITE_CONFIG.tagline : t('home.intro', undefined, locale)),
    metadataBase: new URL(process.env.APP_BASE_URL ?? 'http://localhost:3000'),
  };
}

export default async function RootLayout({ children }: { children: ReactNode }): Promise<ReactElement> {
  const { name, locale, accent, shopperEnabled, archiveEnabled, description, brand } = await requestPresentation();
  const accentColor = accent ? { gold: '#795b28', burgundy: '#7a2940', blue: '#24557a' }[accent] : undefined;
  // Merchant tokens are validated values (hex literals, allowlisted fonts);
  // they only override the design-system variables.
  const merchantStyle = brandCssVariables(brand) as CSSProperties;
  const brandStyle = {
    ...merchantStyle,
    ...(accentColor ? { '--accent': accentColor, '--color-light-secondary': accentColor, '--color-burgundy': accentColor, '--color-champagne': accentColor } : {}),
  } as CSSProperties;
  return (
    <html lang={locale} data-scroll-behavior="smooth" data-brand-density={brand.density ?? 'balanced'} style={brandStyle}>
      <head><link rel="preconnect" href="https://fonts.googleapis.com" /><link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" /><link href="https://fonts.googleapis.com/css2?family=Playfair:ital,opsz,wght@0,5..1200,400..700;1,5..1200,400..600&amp;family=Voltaire&amp;family=Spline+Sans+Mono:wght@400;500&amp;display=swap" rel="stylesheet" /><link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=block" rel="stylesheet" /></head>
      <body>
        <SessionProvider fallbackLocale={locale}>
          <CartProvider fallbackLocale={locale}>
            <CompareProvider>
              <PersonalShopperProvider enabled={shopperEnabled !== false}>
                <AppChrome brandName={name} brandDescription={description} shopperEnabled={shopperEnabled !== false} archiveEnabled={archiveEnabled !== false} brand={brand}>{children}</AppChrome>
              </PersonalShopperProvider>
            </CompareProvider>
          </CartProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
