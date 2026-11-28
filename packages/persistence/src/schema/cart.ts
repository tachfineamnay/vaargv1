import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  timestamp,
  bigint,
  primaryKey,
  unique,
  foreignKey,
  index,
  uniqueIndex,
  check,
  customType,
} from 'drizzle-orm/pg-core';
import { visitorSessions } from './experience.js';
import { customers } from './identity.js';
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const timestamps = () => ({
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});
/** Mirrors SQL 0021–0026. SQL migrations remain authoritative for FORCE RLS and grants. */
export const cartLinks = pgTable(
  'cart_links',
  {
    storeId: uuid('store_id').notNull(),
    cartLinkId: uuid('cart_link_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    customerId: uuid('customer_id'),
    country: text('country').notNull(),
    language: text('language').notNull(),
    currency: text('currency').notNull(),
    cartVersion: bigint('cart_version', { mode: 'bigint' }).notNull().default(0n),
    providerReferenceCiphertext: bytea('provider_reference_ciphertext'),
    providerReferenceNonce: bytea('provider_reference_nonce'),
    providerReferenceTag: bytea('provider_reference_tag'),
    keyVersion: text('key_version'),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.cartLinkId] }),
    unique().on(t.storeId, t.sessionId),
    unique().on(t.storeId, t.sessionId, t.cartLinkId),
    foreignKey({
      columns: [t.storeId, t.sessionId],
      foreignColumns: [visitorSessions.storeId, visitorSessions.sessionId],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.storeId, t.customerId],
      foreignColumns: [customers.storeId, customers.customerId],
    }),
    index('cart_links_retention_idx').on(t.storeId, t.expiresAt),
    check('cart_links_country_check', sql`${t.country} ~ '^[A-Z]{2}$'`),
    check('cart_links_language_check', sql`${t.language} ~ '^[A-Z]{2,3}$'`),
    check('cart_links_currency_check', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check('cart_links_cart_version_check', sql`${t.cartVersion} >= 0`),
    check(
      'cart_links_check',
      sql`(${t.providerReferenceCiphertext} IS NULL AND ${t.providerReferenceNonce} IS NULL AND ${t.providerReferenceTag} IS NULL AND ${t.keyVersion} IS NULL) OR (${t.providerReferenceCiphertext} IS NOT NULL AND octet_length(${t.providerReferenceNonce})=12 AND octet_length(${t.providerReferenceTag})=16 AND ${t.keyVersion} IS NOT NULL)`,
    ),
    check(
      'cart_links_reference_complete',
      sql`(${t.providerReferenceCiphertext} IS NULL AND ${t.providerReferenceNonce} IS NULL AND ${t.providerReferenceTag} IS NULL AND ${t.keyVersion} IS NULL) OR (${t.providerReferenceCiphertext} IS NOT NULL AND ${t.providerReferenceNonce} IS NOT NULL AND ${t.providerReferenceTag} IS NOT NULL AND ${t.keyVersion} IS NOT NULL AND octet_length(${t.providerReferenceNonce})=12 AND octet_length(${t.providerReferenceTag})=16)`,
    ),
  ],
);
export const cartOperations = pgTable(
  'cart_operations',
  {
    storeId: uuid('store_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    cartLinkId: uuid('cart_link_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    payloadHash: text('payload_hash').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    expectedVersion: bigint('expected_version', { mode: 'bigint' }).notNull(),
    baselineEffectHash: text('baseline_effect_hash'),
    expectedEffectHash: text('expected_effect_hash'),
    fence: bigint('fence', { mode: 'bigint' }).notNull().default(0n),
    leaseOwner: uuid('lease_owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    outcomeWarnings: text('outcome_warnings')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.operationId] }),
    unique().on(t.storeId, t.sessionId, t.idempotencyKey),
    foreignKey({
      columns: [t.storeId, t.sessionId, t.cartLinkId],
      foreignColumns: [cartLinks.storeId, cartLinks.sessionId, cartLinks.cartLinkId],
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
    uniqueIndex('cart_operations_one_unresolved')
      .on(t.storeId, t.cartLinkId)
      .where(sql`${t.status} IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED')`),
    index('cart_operations_retention_idx').on(t.storeId, t.expiresAt),
    check(
      'cart_operations_idempotency_key_check',
      sql`length(${t.idempotencyKey}) BETWEEN 1 AND 200`,
    ),
    check('cart_operations_payload_hash_check', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'cart_operations_kind_check',
      sql`${t.kind} IN ('CREATE','ADD','UPDATE','REMOVE','BUYER_IDENTITY','CLEAR')`,
    ),
    check(
      'cart_operations_status_check',
      sql`${t.status} IN ('PENDING','EXECUTING','APPLIED','REJECTED','UNKNOWN','RECONCILIATION_REQUIRED')`,
    ),
    check('cart_operations_expected_version_check', sql`${t.expectedVersion} >= 0`),
    check('cart_operations_fence_check', sql`${t.fence} >= 0`),
    check(
      'cart_operation_effect_pair_complete',
      sql`(${t.baselineEffectHash} IS NULL AND ${t.expectedEffectHash} IS NULL) OR (${t.baselineEffectHash} IS NOT NULL AND ${t.expectedEffectHash} IS NOT NULL)`,
    ),
    check(
      'cart_operation_effect_hashes',
      sql`(${t.baselineEffectHash} IS NULL AND ${t.expectedEffectHash} IS NULL) OR (${t.baselineEffectHash} ~ '^[0-9a-f]{64}$' AND ${t.expectedEffectHash} ~ '^[0-9a-f]{64}$' AND ${t.baselineEffectHash} <> ${t.expectedEffectHash})`,
    ),
    check(
      'cart_operation_warnings_safe',
      sql`${t.outcomeWarnings} <@ ARRAY['STOCK_CHANGED','PRICE_CHANGED','PROVIDER_WARNING']::text[] AND cardinality(${t.outcomeWarnings}) <= 3`,
    ),
  ],
);
export const checkoutAttempts = pgTable(
  'checkout_attempts',
  {
    storeId: uuid('store_id').notNull(),
    checkoutAttemptId: uuid('checkout_attempt_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    cartLinkId: uuid('cart_link_id').notNull(),
    cartVersion: bigint('cart_version', { mode: 'bigint' }).notNull(),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.checkoutAttemptId] }),
    foreignKey({
      columns: [t.storeId, t.sessionId, t.cartLinkId],
      foreignColumns: [cartLinks.storeId, cartLinks.sessionId, cartLinks.cartLinkId],
    })
      .onUpdate('cascade')
      .onDelete('cascade'),
    index('checkout_attempts_retention_idx').on(t.storeId, t.expiresAt),
    check('checkout_attempts_cart_version_check', sql`${t.cartVersion} >= 0`),
    check('checkout_attempts_status_check', sql`${t.status} IN ('PREPARED','REJECTED')`),
  ],
);
