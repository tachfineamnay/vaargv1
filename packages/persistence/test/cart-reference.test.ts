import { expect, it } from 'vitest';
import { createCartReferenceCipher } from '../src/commerce/cart-reference.js';

it('authenticates the cart reference and its store and link binding', () => {
  const cipher = createCartReferenceCipher('v1', Buffer.alloc(32, 7));
  const scope = { storeId: '11111111-1111-4111-8111-111111111111', cartLinkId: '22222222-2222-4222-8222-222222222222' };
  const secret = 'gid://shopify/Cart/synthetic?key=secret';
  const encrypted = cipher.encrypt(scope, secret);
  expect(encrypted.ciphertext.includes(Buffer.from(secret))).toBe(false);
  expect(cipher.decrypt(scope, encrypted)).toBe(secret);
  expect(() => cipher.decrypt({ ...scope, storeId: '33333333-3333-4333-8333-333333333333' }, encrypted)).toThrow();
  const tampered = { ...encrypted, tag: Buffer.from(encrypted.tag) }; tampered.tag[0] = tampered.tag[0]! ^ 1;
  expect(() => cipher.decrypt(scope, tampered)).toThrow();
});

it('encrypts provider-bound WooCommerce references without exposing tokens', () => {
  const cipher = createCartReferenceCipher('v1', Buffer.alloc(32, 7));
  const scope = { storeId: '11111111-1111-4111-8111-111111111111', cartLinkId: '22222222-2222-4222-8222-222222222222' };
  const reference = `woo://cart/${'a'.repeat(64)}/header.payload.signature`;
  const encrypted = cipher.encrypt(scope, reference);
  expect(encrypted.ciphertext.includes(Buffer.from('header.payload.signature'))).toBe(false);
  expect(cipher.decrypt(scope, encrypted)).toBe(reference);
  expect(() => cipher.encrypt(scope, 'woo://cart/other/token')).toThrow();
});
