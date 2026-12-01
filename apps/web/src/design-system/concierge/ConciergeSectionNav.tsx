import Link from 'next/link';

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
          return <li key={item.href}><Link href={item.href} aria-current={active ? 'page' : undefined}>{item.label}</Link></li>;
        })}
      </ul>
    </nav>
  );
}
