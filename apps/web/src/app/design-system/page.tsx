import type { ReactElement } from 'react';
import { AtelierBadge, Button, EditorialCard, COLOR_TOKENS } from '../../design-system';

export default function DesignSystemPage(): ReactElement {
  return (
    <section className="section section--hero" aria-labelledby="design-system-title">
      <p className="eyebrow">Atelier Quiet Luxury</p>
      <h1 id="design-system-title">Design system</h1>
      <p>Foundations and reusable interface components.</p>
      <EditorialCard><h2>Surfaces</h2><AtelierBadge>Atelier</AtelierBadge> <Button>Action</Button></EditorialCard>
      <h2>Colours</h2>
      <div className="premium-token-grid">
        {COLOR_TOKENS.filter((token) => token.group === 'brand').map((token) => (
          <div key={token.token}><span className="premium-swatch" style={{ background: token.hex }} /><strong>{token.name}</strong><br />{token.hex}</div>
        ))}
      </div>
    </section>
  );
}
