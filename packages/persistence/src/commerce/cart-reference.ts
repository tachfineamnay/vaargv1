import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

const scopeSchema = z.strictObject({ storeId: z.uuid(), cartLinkId: z.uuid() });
const cartIdSchema = z.union([
  z.string().regex(/^gid:\/\/shopify\/Cart\/[^\s?#]+\?key=[^\s&#]+$/).max(2048),
  z.string().regex(/^woo:\/\/cart\/[a-f0-9]{64}\/[A-Za-z0-9._~-]{1,4096}$/).max(4200),
]);
export interface EncryptedCartReference { keyVersion: string; nonce: Buffer; tag: Buffer; ciphertext: Buffer }

/** Operator-owned AES-256-GCM key; binds ciphertext to its store and opaque link. */
export function createCartReferenceCipher(rawVersion: string, key: Buffer) {
  const keyVersion = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).parse(rawVersion);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('INVALID_CART_ENCRYPTION_KEY');
  const secretKey = Buffer.from(key);
  function aad(rawScope: unknown): Buffer {
    const scope = scopeSchema.parse(rawScope);
    return Buffer.from(`vaarg-cart-reference-v1:${scope.storeId}:${scope.cartLinkId}:${keyVersion}`, 'utf8');
  }
  return {
    encrypt(scope: z.infer<typeof scopeSchema>, rawId: string): EncryptedCartReference {
      const id = cartIdSchema.parse(rawId);
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secretKey, nonce);
      cipher.setAAD(aad(scope));
      const ciphertext = Buffer.concat([cipher.update(id, 'utf8'), cipher.final()]);
      return { keyVersion, nonce, tag: cipher.getAuthTag(), ciphertext };
    },
    decrypt(scope: z.infer<typeof scopeSchema>, value: EncryptedCartReference): string {
      if (value.keyVersion !== keyVersion || !Buffer.isBuffer(value.nonce) || value.nonce.length !== 12 || !Buffer.isBuffer(value.tag) || value.tag.length !== 16 || !Buffer.isBuffer(value.ciphertext) || value.ciphertext.length > 4200) throw new Error('INVALID_CART_REFERENCE');
      try {
        const decipher = createDecipheriv('aes-256-gcm', secretKey, value.nonce);
        decipher.setAAD(aad(scope));
        decipher.setAuthTag(value.tag);
        return cartIdSchema.parse(Buffer.concat([decipher.update(value.ciphertext), decipher.final()]).toString('utf8'));
      } catch { throw new Error('INVALID_CART_REFERENCE'); }
    },
  };
}
