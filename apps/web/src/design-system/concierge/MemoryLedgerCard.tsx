import type { ReactNode } from 'react';
import { AtelierBadge } from '../primitives/Badge';

/** Reference memory ledger surface; controls and values remain account-owned. */
export function MemoryLedgerCard({ id, category, source, actions, children }: {
  id: string;
  category: string;
  source: ReactNode;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="memory-ledger" data-testid="memory-row" data-memory-id={id}>
      <div className="memory-ledger__header">
        <div className="memory-ledger__meta"><AtelierBadge variant="espresso">{category}</AtelierBadge><span className="prefs__meta">{source}</span></div>
        <div className="memory-ledger__actions">{actions}</div>
      </div>
      {children}
    </li>
  );
}
