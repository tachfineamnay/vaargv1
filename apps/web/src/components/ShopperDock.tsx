'use client';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { StickyShopperDock } from '../design-system/conversational/StickyShopperDock';
import { useOptionalPersonalShopper } from './PersonalShopperProvider';
import { useOptionalSession } from './SessionProvider';
import { useCommerceI18n } from './useCommerceI18n';

const starters = {
  en: [{ label: 'A gift', prompt: 'Help me find a gift.' }, { label: 'Compare pieces', prompt: 'Help me compare pieces in the collection.' }, { label: 'Personalization', prompt: 'What personalization options are available?' }],
  fr: [{ label: 'Un cadeau', prompt: 'Aidez-moi à trouver un cadeau.' }, { label: 'Comparer', prompt: 'Aidez-moi à comparer des pièces de la collection.' }, { label: 'Personnalisation', prompt: 'Quelles options de personnalisation sont disponibles ?' }],
  de: [{ label: 'Ein Geschenk', prompt: 'Helfen Sie mir, ein Geschenk zu finden.' }, { label: 'Vergleichen', prompt: 'Helfen Sie mir, Stücke der Kollektion zu vergleichen.' }, { label: 'Personalisierung', prompt: 'Welche Personalisierungen sind verfügbar?' }],
};

export function ShopperDock(): ReactElement | null {
  const shopper = useOptionalPersonalShopper();
  const session = useOptionalSession();
  const { t, locale } = useCommerceI18n();
  const sending = useRef(false);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 160);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  if (!shopper) return null;
  return <StickyShopperDock isScrolled={scrolled} isWorkspaceOpen={shopper.isOpen} onToggleWorkspace={shopper.toggle}
    onSendMessage={(message) => {
      if (sending.current || shopper.isStreaming || shopper.isStarting) return;
      sending.current = true; shopper.open();
      void shopper.sendPrompt(message).finally(() => { sending.current = false; });
    }} starterPrompts={starters[locale] ?? starters.en}
    inputLabel={t('shopper.inputLabel')} placeholder={t('shopper.placeholder')} toggleLabel={shopper.isOpen ? t('shopper.close') : t('shopper.trigger')}
    sendLabel={t('shopper.send')} disabled={session?.view !== 'active' || shopper.isStreaming || shopper.isStarting} />;
}
