import { expect, it } from 'vitest';
import { parseExtensionRegistry } from '../src/extensions.js';

it('accepts a bounded registry of data-only extensions', () => {
  const registry = parseExtensionRegistry({
    contractVersion: 1,
    extensions: [
      { id: 'commerce.shopify', kind: 'commerce_provider', capability: 'catalog_read', contractVersion: 1 },
      { id: 'brand.paris', kind: 'brand_template', capability: 'storefront_presentation', contractVersion: 1 },
    ],
  });
  expect(registry.extensions).toHaveLength(2);
});

it('refuses a registry that would grant the same capability twice', () => {
  expect(() => parseExtensionRegistry({
    contractVersion: 1,
    extensions: [
      { id: 'commerce.shopify', kind: 'commerce_provider', capability: 'catalog_read', contractVersion: 1 },
      { id: 'commerce.other', kind: 'commerce_provider', capability: 'catalog_read', contractVersion: 1 },
    ],
  })).toThrow('DUPLICATE_EXTENSION_CAPABILITY');
});

it('refuses an executable or unbounded extension declaration', () => {
  expect(() => parseExtensionRegistry({
    contractVersion: 1,
    extensions: [{ id: 'commerce.shopify', kind: 'commerce_provider', capability: 'catalog_read', contractVersion: 1, code: 'rm -rf /' }],
  })).toThrow();
  expect(() => parseExtensionRegistry({
    contractVersion: 1,
    extensions: [{ id: 'Commerce Shopify!', kind: 'commerce_provider', capability: 'catalog_read', contractVersion: 1 }],
  })).toThrow();
});
