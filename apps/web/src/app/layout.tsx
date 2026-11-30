import type { Metadata } from 'next';
import type { ReactElement, ReactNode } from 'react';
import './globals.css';
import { CompareProvider } from '../components/CompareProvider';
import { CompareTray } from '../components/CompareTray';
import { PersonalShopperDrawer } from '../components/PersonalShopperDrawer';
import { PersonalShopperProvider } from '../components/PersonalShopperProvider';
import { CartProvider } from '../components/CartProvider';
import { SessionProvider } from '../components/SessionProvider';
import { StorefrontFooter } from '../components/StorefrontFooter';
import { StorefrontHeader } from '../components/StorefrontHeader';
import { SITE_CONFIG } from '../lib/site';

export const metadata: Metadata = {
  title: `${SITE_CONFIG.name} — ${SITE_CONFIG.tagline}`,
  description: SITE_CONFIG.tagline,
  metadataBase: new URL(process.env.APP_BASE_URL ?? 'http://localhost:3000'),
};

export default function RootLayout({ children }: { children: ReactNode }): ReactElement {
  return (
    <html lang="en">
      <head><link rel="preconnect" href="https://fonts.googleapis.com" /><link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" /><link href="https://fonts.googleapis.com/css2?family=Playfair:ital,opsz,wght@0,5..1200,400..700;1,5..1200,400..600&amp;family=Voltaire&amp;family=Spline+Sans+Mono:wght@400;500&amp;display=swap" rel="stylesheet" /></head>
      <body>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <SessionProvider>
          <CartProvider>
            <CompareProvider>
              <PersonalShopperProvider>
                <StorefrontHeader />
                <main id="main">{children}</main>
                <PersonalShopperDrawer />
                <CompareTray />
                <StorefrontFooter />
              </PersonalShopperProvider>
            </CompareProvider>
          </CartProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
