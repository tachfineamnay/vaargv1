import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  emailPortConfigSchema,
  validateEmailPortConfig,
  type EmailMode,
  type EmailPortConfig,
} from '@vaarg/shared';

/**
 * FL11 server-only marketing configuration. Secrets are read from the process
 * environment at call time and are never logged, serialized into prompts or
 * exposed to the browser. Missing pieces degrade to DISABLED/NOT_CONFIGURED —
 * never fail open.
 */

const emailModeFromEnv = (env: NodeJS.ProcessEnv): EmailMode => {
  const raw = env.MARKETING_EMAIL_MODE?.trim().toUpperCase();
  return raw === 'SIMULATED' || raw === 'TEST_ALLOWLIST' || raw === 'LIVE' || raw === 'DISABLED' ? raw : 'DISABLED';
};

const emailListSchema = z.array(z.string().trim().email().max(320)).max(50);

/**
 * Resolves the email port configuration from environment variables.
 * Default mode is DISABLED: no email can ever be sent by accident.
 */
export function resolveEmailPortConfig(env: NodeJS.ProcessEnv = process.env): EmailPortConfig {
  const parsed = emailPortConfigSchema.safeParse({
    mode: emailModeFromEnv(env),
    provider: 'resend',
    apiKey: env.MARKETING_EMAIL_API_KEY?.trim() || undefined,
    webhookSecret: env.MARKETING_EMAIL_WEBHOOK_SECRET?.trim() || undefined,
    fromAddress: env.MARKETING_EMAIL_FROM_ADDRESS?.trim() || 'vaarg@localhost',
    replyTo: env.MARKETING_EMAIL_REPLY_TO?.trim() || undefined,
    testAllowlist: emailListSchema.safeParse(
      (env.MARKETING_EMAIL_TEST_ALLOWLIST ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ).data ?? [],
    approvedSenderDomain: env.MARKETING_EMAIL_SENDER_DOMAIN?.trim().toLowerCase() || undefined,
    timeoutMs: z.coerce.number().int().min(1000).max(60000).catch(15000).parse(env.MARKETING_EMAIL_TIMEOUT_MS ?? 15000),
    idempotencyRetentionHours: z.coerce.number().int().min(1).max(72).catch(24).parse(env.MARKETING_EMAIL_IDEMPOTENCY_RETENTION_HOURS ?? 24),
    unitCostAmount: env.MARKETING_EMAIL_UNIT_COST?.trim() || '0',
    unitCostCurrency: (env.MARKETING_EMAIL_UNIT_COST_CURRENCY?.trim().toUpperCase() || 'EUR').slice(0, 3),
  });
  if (!parsed.success) {
    // Fail closed: any malformed configuration disables sending.
    return emailPortConfigSchema.parse({
      mode: 'DISABLED',
      provider: 'resend',
      fromAddress: 'vaarg@localhost',
      testAllowlist: [],
    });
  }
  return parsed.data;
}

/** Operator-facing diagnostics: codes only, never values. */
export function describeEmailPortConfig(config: EmailPortConfig): { mode: EmailMode; problems: string[]; provider: string } {
  return { mode: config.mode, provider: config.provider, problems: validateEmailPortConfig(config) };
}

// ---------------------------------------------------------------------------
// Recipient email cipher (server-only AES-256-GCM, AAD store+purpose bound)
// ---------------------------------------------------------------------------

export interface EmailCipher {
  readonly keyVersion: string;
  encrypt(storeId: string, campaignRef: string, plaintext: string): { nonce: Buffer; tag: Buffer; ciphertext: Buffer };
  decrypt(storeId: string, campaignRef: string, value: { nonce: Buffer; tag: Buffer; ciphertext: Buffer; keyVersion: string }): string;
}

const AAD = (storeId: string, ref: string, keyVersion: string) =>
  Buffer.from(`vaarg-marketing-email-v1:${storeId}:${ref}:${keyVersion}`, 'utf8');

export function createEmailCipher(rawVersion: string, key: Buffer): EmailCipher {
  const keyVersion = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).parse(rawVersion);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('INVALID_MARKETING_EMAIL_KEY');
  return {
    keyVersion,
    encrypt(storeId, campaignRef, plaintext) {
      if (plaintext.length === 0 || plaintext.length > 320) throw new Error('INVALID_EMAIL_LENGTH');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(AAD(storeId, campaignRef, keyVersion));
      const ciphertext = Buffer.concat([cipher.update(plaintext.toLowerCase(), 'utf8'), cipher.final()]);
      return { nonce, tag: cipher.getAuthTag(), ciphertext };
    },
    decrypt(storeId, campaignRef, value) {
      if (value.keyVersion !== keyVersion || value.nonce.length !== 12 || value.tag.length !== 16) {
        throw new Error('MARKETING_EMAIL_UNREADABLE');
      }
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, value.nonce);
        decipher.setAAD(AAD(storeId, campaignRef, keyVersion));
        decipher.setAuthTag(value.tag);
        return Buffer.concat([decipher.update(value.ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('MARKETING_EMAIL_UNREADABLE');
      }
    },
  };
}

/**
 * Reads MARKETING_EMAIL_RECIPIENT_KEY (base64, 32 bytes) + version. Falls back
 * to the FL09 customer token key only when explicitly configured (shared key
 * is acceptable because both are server-only operator secrets).
 */
export function loadEmailCipher(env: NodeJS.ProcessEnv = process.env): EmailCipher | null {
  const marketingKey = env.MARKETING_EMAIL_RECIPIENT_KEY?.trim();
  const raw = marketingKey || env.CUSTOMER_TOKEN_KEY?.trim();
  const version = marketingKey ? env.MARKETING_EMAIL_RECIPIENT_KEY_VERSION?.trim() : env.CUSTOMER_TOKEN_KEY_VERSION?.trim();
  if (!raw || !version || !/^[A-Za-z0-9_-]{1,64}$/.test(version) || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? createEmailCipher(version, key) : null;
}

// ---------------------------------------------------------------------------
// Opaque public tokens (unsubscribe / opt-in confirmation): random, opaque,
// stored only as a purpose-salted SHA-256 hash. GET never unsubscribes; only
// a POST carrying a valid token does.
// ---------------------------------------------------------------------------

const TOKEN_CONTEXT = 'vaarg-marketing-token-v1';

/** 256-bit random opaque token (43 base64url chars); the raw value exists only in the link. */
export function generateOpaqueToken(): string {
  return Buffer.from(randomBytes(32)).toString('base64url');
}

/** Purpose-salted hash for at-rest storage; different purposes never collide. */
export function opaqueTokenHash(purpose: 'unsubscribe' | 'optin', token: string): string {
  if (!/^[A-Za-z0-9_-]{20,256}$/.test(token)) return '';
  return createHmac('sha256', Buffer.from(`${TOKEN_CONTEXT}:${purpose}`, 'utf8')).update(token).digest('hex');
}

/** Store-scoped hash of an email address (dedupe + suppression evidence; never the raw address). */
export function marketingEmailHash(storeId: string, email: string): string {
  return createHmac('sha256', Buffer.from(`${TOKEN_CONTEXT}:email:${storeId}`, 'utf8'))
    .update(email.trim().toLowerCase())
    .digest('hex');
}

export const MARKETING_TOKEN_CONTEXT = TOKEN_CONTEXT;

/** Deterministic provider idempotency key for one logical dispatch (≤256 chars). */
export function logicalDispatchKey(storeId: string, campaignId: string, revision: number, customerId: string): string {
  return `vaarg.mkt.v1.${storeId}.${campaignId}.r${revision}.${customerId}`.slice(0, 256);
}
