'use client';

import type { MessageKey } from '../lib/i18n';
import { useCommerceI18n } from './useCommerceI18n';

/** Keeps server-rendered compositions in sync with the verified store locale. */
export function CommerceText({ messageKey, params }: { messageKey: MessageKey; params?: Record<string, string | number> }) {
  const { t } = useCommerceI18n();
  return <>{t(messageKey, params)}</>;
}
