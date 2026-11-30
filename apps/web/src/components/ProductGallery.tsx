'use client';
import { useState, type ReactElement } from 'react';
import type { CatalogV1ProductDetail } from '@vaarg/shared';
import { t } from '../lib/i18n';

/** Reference product-gallery composition, populated only with verified media. */
export function ProductGallery({ images, mediaCount }: { images: CatalogV1ProductDetail['images']; mediaCount: CatalogV1ProductDetail['mediaCount'] }): ReactElement {
  const [index, setIndex] = useState(0);
  const active = images[index];
  const videoCount = mediaCount.video + mediaCount.externalVideo + mediaCount.model3d;
  return <div className="flex flex-col gap-gutter-lg" data-testid="product-gallery">
    <div className="relative aspect-[4/3] rounded-xl overflow-hidden bg-espresso">
      {active ? <img src={active.url} alt={active.altText ?? ''} width={640} height={480} className="w-full h-full object-cover" /> : <span className="tile__placeholder" aria-hidden="true" />}
    </div>
    {images.length > 1 ? <ul className="grid grid-cols-2 sm:grid-cols-3 gap-gutter-lg list-none p-0 m-0">{images.map((image, position) => <li key={`${image.url}-${position}`}>
      <button type="button" aria-current={position === index} aria-label={`Image ${position + 1}`} onClick={() => setIndex(position)} className="relative block aspect-[4/3] w-full rounded-xl overflow-hidden bg-espresso border-2 border-transparent aria-[current=true]:border-champagne cursor-pointer">
        <img src={image.url} alt="" width={320} height={240} loading="lazy" className="w-full h-full object-cover" />
      </button></li>)}</ul> : null}
    {videoCount > 0 ? <p className="gallery__count">{t('product.mediaCount', { image: mediaCount.image, video: videoCount })}</p> : null}
  </div>;
}
