import { expect, it } from 'vitest';
import { loadEmailCipher } from '../src/marketing/config.js';

it('uses the customer key and its version when the optional marketing key is empty', () => {
  const key = Buffer.alloc(32, 9).toString('base64');
  const cipher = loadEmailCipher({ MARKETING_EMAIL_RECIPIENT_KEY: '', MARKETING_EMAIL_RECIPIENT_KEY_VERSION: 'v1', CUSTOMER_TOKEN_KEY: key, CUSTOMER_TOKEN_KEY_VERSION: 'customer-v2' });
  expect(cipher?.keyVersion).toBe('customer-v2');
  const encrypted = cipher!.encrypt('store', 'campaign', 'synthetic@example.test');
  expect(cipher!.decrypt('store', 'campaign', { ...encrypted, keyVersion: 'customer-v2' })).toBe('synthetic@example.test');
  const tampered = Buffer.from(encrypted.tag);
  tampered[0] = tampered[0]! ^ 1;
  expect(() => cipher!.decrypt('store', 'campaign', { ...encrypted, tag: tampered, keyVersion: 'customer-v2' })).toThrow('MARKETING_EMAIL_UNREADABLE');
});
