import type { ReactElement } from 'react';
export type AtelierIconName = 'atelier' | 'collection' | 'search' | 'compare' | 'sparkles' | 'archive' | 'account' | 'order' | 'location' | 'shield' | 'support' | 'chart' | 'segment' | 'campaign' | 'settings' | 'arrow' | 'gift';
const paths: Record<AtelierIconName, string> = {
  atelier: 'M3 11 12 3l9 8v10H3z M9 21v-7h6v7',
  collection: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  search: 'M15.5 15.5 21 21 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  compare: 'M4 7h16 M16 3l4 4-4 4 M20 17H4 M8 13l-4 4 4 4',
  sparkles: 'M12 2 14.5 9.5 22 12 14.5 14.5 12 22 9.5 14.5 2 12 9.5 9.5z',
  archive: 'M3 4h18v5H3z M5 9v12h14V9 M9 13h6',
  account: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a8 8 0 0 1 16 0v2',
  order: 'M5 3h14v18l-3-2-4 2-4-2-3 2z M8 8h8 M8 12h8',
  location: 'M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0 M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  shield: 'm12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M8 12l3 3 5-6',
  support: 'M4 13v-2a8 8 0 0 1 16 0v2 M4 13h3v6H4z M17 13h3v6h-3z M17 19c0 2-2 2-5 2',
  chart: 'M3 3v18h18 M7 16l4-5 4 3 6-8',
  segment: 'M3 4h18l-7 8v7l-4 2v-9z',
  campaign: 'M3 10v4h4l10 5V5L7 10z M7 14l2 7 M20 9v6',
  settings: 'M12 3v3 M12 18v3 M3 12h3 M18 12h3 M5.6 5.6l2.1 2.1 M16.3 16.3l2.1 2.1 M5.6 18.4l2.1-2.1 M16.3 7.7l2.1-2.1 M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
  gift: 'M3 8h18v4H3z M5 12v9h14v-9 M12 8v13 M12 8C2 8 6 0 10 4l2 4c10 0 6-8 2-4z',
};
export function AtelierIcon({ name, className }: { name: AtelierIconName; className?: string }): ReactElement {
  return <svg className={className ?? 'atelier-icon'} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
