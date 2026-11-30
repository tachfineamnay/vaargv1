'use client';
import { useRef, type ReactElement } from 'react';
import { StickyShopperDock } from '../design-system/conversational/StickyShopperDock';
import { useOptionalPersonalShopper } from './PersonalShopperProvider';
import { useOptionalSession } from './SessionProvider';
import { useCommerceI18n } from './useCommerceI18n';

export function ShopperDock(): ReactElement | null {
  const shopper = useOptionalPersonalShopper();
  const session = useOptionalSession();
  const { t } = useCommerceI18n();
  const sending = useRef(false);
  if (!shopper) return null;
  return <StickyShopperDock isScrolled={false} isWorkspaceOpen={shopper.isOpen} onToggleWorkspace={shopper.toggle}
    onSendMessage={(message) => {
      if (sending.current || shopper.isStreaming || shopper.isStarting) return;
      sending.current = true; shopper.open();
      void shopper.sendPrompt(message).finally(() => { sending.current = false; });
    }} starterPrompts={[]}
    inputLabel={t('shopper.inputLabel')} placeholder={t('shopper.placeholder')} toggleLabel={shopper.isOpen ? t('shopper.close') : t('shopper.trigger')}
    sendLabel={t('shopper.send')} disabled={session?.view !== 'active' || shopper.isStreaming || shopper.isStarting} />;
}
