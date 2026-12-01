import Link from 'next/link';
import { AtelierIcon, type AtelierIconName } from '../primitives/AtelierIcon';
const icons: Record<string, AtelierIconName> = { '/account': 'shield', '/account/orders': 'order', '/account/addresses': 'location', '/account/preferences': 'sparkles', '/account/privacy': 'shield', '/account/support': 'support' };

/** Reference concierge navigation, using links because each section has its own route. */
export function ConciergeSectionNav({ items, activePath, ariaLabel }: {
  items: { href: string; label: string }[];
  activePath: string;
  ariaLabel: string;
}) {
  return (
    <nav aria-label={ariaLabel} className="concierge-nav" data-testid="account-nav">
      <ul>
        {items.map((item) => {
          const active = activePath === item.href || (item.href !== '/account' && activePath.startsWith(`${item.href}/`));
          return <li key={item.href}><Link href={item.href} aria-current={active ? 'page' : undefined}><AtelierIcon name={icons[item.href] ?? 'account'} />{item.label}</Link></li>;
        })}
      </ul>
    </nav>
  );
}
