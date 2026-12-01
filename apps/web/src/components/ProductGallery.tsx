'use client';
import { useState, type ReactElement } from 'react';
import type { CatalogV1ProductDetail } from '@vaarg/shared';
import { t } from '../lib/i18n';
import { AtelierImage } from '../design-system/primitives/AtelierImage';

/** Reference product-gallery composition, populated only with verified media. */
export function ProductGallery({ images, mediaCount }: { images: CatalogV1ProductDetail['images']; mediaCount: CatalogV1ProductDetail['mediaCount'] }): ReactElement {
  const [index, setIndex] = useState(0);
  const currentIndex = Math.min(index, Math.max(0, images.length - 1));
  const active = images[currentIndex];
  const videoCount = mediaCount.video + mediaCount.externalVideo + mediaCount.model3d;
  return <div className="flex flex-col gap-gutter-lg" data-testid="product-gallery">
    <div className="relative aspect-[4/3] rounded-xl overflow-hidden bg-espresso">
      {active ? <AtelierImage key={active.url} src={active.url} alt={active.altText ?? ''} loading="eager" showFallbackLabel={false} className="w-full h-full object-cover" /> : <span className="tile__placeholder" aria-hidden="true" />}
      {images.length > 1 ? <span className="gallery-count" aria-live="polite">{currentIndex + 1} / {images.length}</span> : null}
    </div>
    {images.length > 1 ? <ul className="gallery-thumbnails">{images.map((image, position) => <li key={`${image.url}-${position}`}>
      <button type="button" aria-current={position === currentIndex} aria-label={`Image ${position + 1}`} onClick={() => setIndex(position)} className="relative block aspect-[4/3] w-full rounded-xl overflow-hidden bg-espresso border-2 border-transparent aria-[current=true]:border-champagne cursor-pointer">
        <AtelierImage src={image.url} alt="" showFallbackLabel={false} className="w-full h-full object-cover" />
        <span className="absolute inset-0 bg-gradient-to-t from-espresso/40 via-transparent to-transparent pointer-events-none" aria-hidden="true" />
      </button></li>)}</ul> : null}
    {videoCount > 0 ? <p className="gallery__count">{t('product.mediaCount', { image: mediaCount.image, video: videoCount })}</p> : null}
  </div>;
}
