import { expect, it } from 'vitest';
import { cartViewSchema } from '../src/cart.js';

it('rejects provider secrets and unexpected fields in shopper cart views', () => {
  expect(cartViewSchema.safeParse({ status: 'EMPTY' }).success).toBe(true);
  expect(cartViewSchema.safeParse({ status: 'EMPTY', cartId: 'gid://shopify/Cart/synthetic?key=secret' }).success).toBe(false);
});
