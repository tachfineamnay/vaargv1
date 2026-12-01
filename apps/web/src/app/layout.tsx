import type { Metadata } from 'next';
import type { ReactElement, ReactNode } from 'react';
import './globals.css';
import '../design-system/surfaces.css';
import '../design-system/workspace.css';
import { CompareProvider } from '../components/CompareProvider';
import { PersonalShopperProvider } from '../components/PersonalShopperProvider';
import { CartProvider } from '../components/CartProvider';
import { SessionProvider } from '../components/SessionProvider';
import { AppChrome } from '../components/AppChrome';
import { SITE_CONFIG } from '../lib/site';

export const metadata: Metadata = {
  title: `${SITE_CONFIG.name} — ${SITE_CONFIG.tagline}`,
  description: SITE_CONFIG.tagline,
  metadataBase: new URL(process.env.APP_BASE_URL ?? 'http://localhost:3000'),
};

export default function RootLayout({ children }: { children: ReactNode }): ReactElement {
  return (
    <html lang="en" data-scroll-behavior="smooth">
      <head><link rel="preconnect" href="https://fonts.googleapis.com" /><link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" /><link href="https://fonts.googleapis.com/css2?family=Playfair:ital,opsz,wght@0,5..1200,400..700;1,5..1200,400..600&amp;family=Voltaire&amp;family=Spline+Sans+Mono:wght@400;500&amp;display=swap" rel="stylesheet" /><link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:wght,FILL@100..700,0..1&amp;display=block" rel="stylesheet" /></head>
      <body>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <SessionProvider>
          <CartProvider>
            <CompareProvider>
              <PersonalShopperProvider>
                <AppChrome>{children}</AppChrome>
              </PersonalShopperProvider>
            </CompareProvider>
          </CartProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
