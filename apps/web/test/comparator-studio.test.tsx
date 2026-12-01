// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ComparatorStudio } from '../src/components/ComparatorStudio';

vi.mock('../src/components/CommerceConfigurator', () => ({
  EngravingConfigurator: ({ productId, variantId }: { productId: string; variantId: string }) => <p data-testid="engraving">{productId} / {variantId}</p>,
  BundleBuilder: ({ productId, variantId }: { productId: string; variantId: string }) => <p data-testid="bundle">{productId} / {variantId}</p>,
  CompatibleAccessories: ({ productId, variantId }: { productId: string; variantId: string }) => <p data-testid="accessories">{productId} / {variantId}</p>,
}));

it('requires an available variant before exposing configuration, and binds each studio to that exact variant', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComparatorStudio products={[
      { productId: 'product-a', title: 'Piece A', variants: [{ id: 'variant-a', title: 'Gold', availableForSale: true }, { id: 'variant-sold', title: 'Sold out', availableForSale: false }] },
      { productId: 'product-b', title: 'Piece B', variants: [{ id: 'variant-b', title: 'Silver', availableForSale: true }] },
    ]} />));
    const select = host.querySelector('select');
    expect(select).not.toBeNull();
    expect(host.querySelector('[data-testid="engraving"]')).toBeNull();
    expect(host.querySelector('option[value="variant-sold"]')).toBeNull();
    await act(async () => { select!.value = 'variant-b'; select!.dispatchEvent(new Event('change', { bubbles: true })); });
    for (const id of ['engraving', 'bundle', 'accessories']) expect(host.querySelector(`[data-testid="${id}"]`)?.textContent).toBe('product-b / variant-b');
    await act(async () => { select!.value = 'variant-a'; select!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.querySelector('[data-testid="engraving"]')?.textContent).toBe('product-a / variant-a');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
