import { expect, it } from 'vitest';
import { CartService } from '../src/cart/cart.service.js';
it('never treats arbitrary engraving attributes or unknown compatibility as purchasable verified services', async () => {
  const service = new CartService({} as never, {} as never, {} as never);
  const tenant = { country: 'FR', language: 'FR', currency: 'EUR' } as never;
  const engraving = await service.propose(tenant, {} as never, {
    expectedVersion: 0,
    command: {
      type: 'ENGRAVING',
      productId: 'gid://shopify/Product/1',
      variantId: 'gid://shopify/ProductVariant/1',
      text: 'Synthetic',
    },
  });
  expect(engraving.status).toBe('ENGRAVING_UNAVAILABLE');
  const bundle = await service.propose(tenant, {} as never, {
    expectedVersion: 0,
    command: {
      type: 'BUNDLE',
      variantIds: ['gid://shopify/ProductVariant/1', 'gid://shopify/ProductVariant/2'],
    },
  });
  expect(bundle.status).toBe('COMPATIBILITY_UNKNOWN');
});
