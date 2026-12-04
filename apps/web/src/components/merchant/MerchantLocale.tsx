'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Locale } from '../../lib/i18n';

type LocaleChoice = { locale: Locale | null; choose: (locale: Locale) => void };
const Context = createContext<LocaleChoice | null>(null);

export function MerchantLocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<Locale | null>(null);
  useEffect(() => {
    try {
      const saved = localStorage.getItem('vaarg-merchant-locale');
      if (saved === 'en' || saved === 'fr' || saved === 'de') setLocale(saved);
    } catch { /* Language remains available for this session. */ }
  }, []);
  function choose(value: Locale) {
    setLocale(value);
    try { localStorage.setItem('vaarg-merchant-locale', value); } catch { /* Storage is optional. */ }
  }
  return <Context.Provider value={{ locale, choose }}>{children}</Context.Provider>;
}

export const useMerchantLocale = () => useContext(Context);
