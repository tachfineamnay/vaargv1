'use client';

import { useState } from 'react';
import { BundleBuilder, CompatibleAccessories, EngravingConfigurator } from './CommerceConfigurator';
import { useCommerceI18n } from './useCommerceI18n';
import { AtelierIcon } from '../design-system/primitives/AtelierIcon';

type StudioProduct = { productId: string; title: string; variants: { id: string; title: string; availableForSale: boolean }[] };

/** Configuration always starts from an explicitly selected, available catalog variant. */
export function ComparatorStudio({ products, lookupUnavailable = false }: { products: StudioProduct[]; lookupUnavailable?: boolean }) {
  const { t } = useCommerceI18n();
  const [variantId, setVariantId] = useState('');
  const choices = products.flatMap((product) => product.variants.filter((variant) => variant.availableForSale).map((variant) => ({ product, variant })));
  const selected = choices.find((choice) => choice.variant.id === variantId);
  return (
    <section className="comparator-studio" aria-labelledby="comparator-studio-heading" data-testid="comparator-studio">
      <div className="section__head"><div><p className="studio-intro__eyebrow">VAARG · {t('home.eyebrow')}</p><h2 id="comparator-studio-heading">{t('studio.title')}</h2></div></div>
      
      {lookupUnavailable ? <p className="prefs__note" role="status">{t('studio.lookupUnavailable')}</p> : null}
      <div className="studio-selector"><div className="studio-selector__intro"><AtelierIcon name="sparkles" /><p>{t("studio.intro")}</p></div><label className="comparator-studio__choice">{t('studio.chooseVariant')}
        <select value={selected?.variant.id ?? ''} onChange={(event) => setVariantId(event.target.value)} disabled={choices.length === 0}>
          <option value="">{choices.length ? t('config.choose') : t('studio.noVariants')}</option>
          {choices.map(({ product, variant }) => <option key={variant.id} value={variant.id}>{product.title} · {variant.title}</option>)}
        </select>
      </label></div>
      {selected ? <div key={selected.variant.id} className="comparator-studio__panels">
        <div className="studio-workbench"><EngravingConfigurator productId={selected.product.productId} variantId={selected.variant.id} /></div>
        <div className="studio-workbench"><BundleBuilder productId={selected.product.productId} variantId={selected.variant.id} /><CompatibleAccessories productId={selected.product.productId} variantId={selected.variant.id} /></div>
      </div> : null}
    </section>
  );
}
