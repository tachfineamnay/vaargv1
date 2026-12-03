import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  boolean,
  pgEnum,
  index,
  uniqueIndex,
  foreignKey,
} from 'drizzle-orm/pg-core';

export const storeStatusEnum = pgEnum('store_status', ['active', 'suspended', 'archived']);
export const merchantRoleEnum = pgEnum('merchant_role', ['owner', 'marketing', 'support']);
export const membershipStatusEnum = pgEnum('membership_status', ['active', 'revoked']);
export const customerStatusEnum = pgEnum('customer_status', ['active', 'deleted']);

/**
 * stores — top-level tenant. Every tenant-owned record references store_id.
 * store_id is the canonical store identifier (UUIDv7).
 */
export const stores = pgTable(
  'stores',
  {
    storeId: uuid('store_id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 200 }).notNull(),
    slug: varchar('slug', { length: 120 }).notNull(),
    status: storeStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('stores_slug_uidx').on(table.slug),
  ],
);

/**
 * merchant_users — a merchant identity account. Stored credentials are
 * argon2id hashes only (no plaintext). Belongs to exactly one store via
 * store_id FK.
 */
export const merchantUsers = pgTable(
  'merchant_users',
  {
    merchantUserId: uuid('merchant_user_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    email: varchar('email', { length: 320 }).notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: varchar('display_name', { length: 200 }),
    status: membershipStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('merchant_users_store_email_uidx').on(table.storeId, table.email),
    uniqueIndex('merchant_users_store_user_uidx').on(table.storeId, table.merchantUserId),
    index('merchant_users_store_idx').on(table.storeId),
  ],
);

/**
 * store_memberships — RBAC role grants. Composite (store_id, merchant_user_id)
 * ensures a membership cannot point across stores.
 */
export const storeMemberships = pgTable(
  'store_memberships',
  {
    membershipId: uuid('membership_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    merchantUserId: uuid('merchant_user_id')
      .notNull()
      .references(() => merchantUsers.merchantUserId, { onDelete: 'cascade' }),
    role: merchantRoleEnum('role').notNull(),
    status: membershipStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('store_memberships_store_user_uidx').on(table.storeId, table.merchantUserId),
    foreignKey({ name: 'store_memberships_store_user_fk', columns: [table.storeId, table.merchantUserId], foreignColumns: [merchantUsers.storeId, merchantUsers.merchantUserId] }).onDelete('cascade'),
    index('store_memberships_store_role_idx').on(table.storeId, table.role),
  ],
);


/**
 * merchants — platform-level merchant accounts (not store-scoped).
 * A merchant can own/operate multiple stores.
 */
export const merchants = pgTable(
  'merchants',
  {
    merchantId: uuid('merchant_id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 320 }).notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: varchar('display_name', { length: 200 }),
    status: merchantStatusEnum('status').notNull().default('active'),
    emailVerified: boolean('email_verified').notNull().default(false),
    verificationToken: text('verification_token'),
    verificationExpiresAt: timestamp('verification_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('merchants_email_uidx').on(table.email),
  ],
);

/**
 * merchant_sessions — platform-level merchant authentication sessions.
 */
export const merchantSessions = pgTable(
  'merchant_sessions',
  {
    sessionId: uuid('session_id').primaryKey().defaultRandom(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.merchantId, { onDelete: 'cascade' }),
    tokenHash: char('token_hash', { length: 64 }).notNull(),
    userAgent: text('user_agent'),
    ipHash: char('ip_hash', { length: 64 }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('merchant_sessions_merchant_idx').on(table.merchantId),
    index('merchant_sessions_token_hash_idx').on(table.tokenHash),
  ],
);

/**
 * store_domains — custom domains and subdomains for stores.
 */
export const storeDomains = pgTable(
  'store_domains',
  {
    domainId: uuid('domain_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    domain: varchar('domain', { length: 253 }).notNull(),
    domainType: domainTypeEnum('domain_type').notNull().default('custom'),
    verificationStatus: verificationStatusEnum('verification_status').notNull().default('pending'),
    verificationToken: text('verification_token'),
    verificationExpiresAt: timestamp('verification_expires_at', { withTimezone: true }),
    sslStatus: sslStatusEnum('ssl_status').notNull().default('none'),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('store_domains_store_domain_uidx').on(table.storeId, table.domain),
    uniqueIndex('store_domains_domain_uidx').on(table.domain),
    index('store_domains_store_idx').on(table.storeId),
  ],
);

/**
 * store_markets — market configurations per store (country/language/currency).
 */
export const storeMarkets = pgTable(
  'store_markets',
  {
    marketId: uuid('market_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    country: varchar('country', { length: 2 }).notNull(),
    language: varchar('language', { length: 3 }).notNull(),
    currency: varchar('currency', { length: 3 }).notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('store_markets_store_country_language_uidx').on(table.storeId, table.country, table.language),
    uniqueIndex('store_markets_store_default_uidx').on(table.storeId, table.isDefault),
    index('store_markets_store_idx').on(table.storeId),
  ],
);

/**
 * merchant_store_memberships — platform-level merchant-store relationships.
 */
export const merchantStoreMemberships = pgTable(
  'merchant_store_memberships',
  {
    membershipId: uuid('membership_id').primaryKey().defaultRandom(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.merchantId, { onDelete: 'cascade' }),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    role: merchantRoleEnumPlatform('role').notNull().default('owner'),
    status: varchar('status', { length: 16 }).notNull().default('active'),
    invitedAt: timestamp('invited_at', { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('merchant_store_memberships_merchant_store_uidx').on(table.merchantId, table.storeId),
    index('merchant_store_memberships_merchant_idx').on(table.merchantId),
    index('merchant_store_memberships_store_idx').on(table.storeId),
  ],
);

/**
 * store_onboarding_sessions — guided store setup flow tracking.
 */
export const storeOnboardingSessions = pgTable(
  'store_onboarding_sessions',
  {
    sessionId: uuid('session_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.merchantId, { onDelete: 'cascade' }),
    currentStep: onboardingStepEnum('current_step').notNull().default('welcome'),
    completedSteps: jsonb('completed_steps').notNull().default('[]'),
    stepData: jsonb('step_data').notNull().default('{}'),
    status: onboardingStatusEnum('status').notNull().default('in_progress'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('store_onboarding_sessions_store_idx').on(table.storeId),
    index('store_onboarding_sessions_merchant_idx').on(table.merchantId),
  ],
);


export const merchantSessions = pgTable('merchant_sessions', {
  sessionId: uuid('session_id').primaryKey().defaultRandom(),
  storeId: uuid('store_id').notNull().references(() => stores.storeId, { onDelete: 'cascade' }),
  merchantUserId: uuid('merchant_user_id').notNull().references(() => merchantUsers.merchantUserId, { onDelete: 'cascade' }),
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  status: text('status').notNull().default('active'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  rotatedFrom: uuid('rotated_from'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('merchant_sessions_store_token_uidx').on(table.storeId, table.tokenHash),
  foreignKey({ name: 'merchant_sessions_store_user_fk', columns: [table.storeId, table.merchantUserId], foreignColumns: [merchantUsers.storeId, merchantUsers.merchantUserId] }).onDelete('cascade'),
]);

/**
 * customers — internal customer identity, store-scoped.
 */
export const customers = pgTable(
  'customers',
  {
    customerId: uuid('customer_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    externalId: varchar('external_id', { length: 191 }),
    email: varchar('email', { length: 320 }),
    status: customerStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('customers_store_external_uidx').on(table.storeId, table.externalId),
    uniqueIndex('customers_store_customer_uidx').on(table.storeId, table.customerId),
    index('customers_store_idx').on(table.storeId),
  ],
);

/**
 * customer_identities — external identity providers. Composite
 * (store_id, issuer, subject) uniqueness per PRD §9.1.
 */
export const customerIdentities = pgTable(
  'customer_identities',
  {
    identityId: uuid('identity_id').primaryKey().defaultRandom(),
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.customerId, { onDelete: 'cascade' }),
    issuer: varchar('issuer', { length: 120 }).notNull(),
    subject: varchar('subject', { length: 200 }).notNull(),
    verified: boolean('verified').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('customer_identities_store_issuer_subject_uidx').on(
      table.storeId,
      table.issuer,
      table.subject,
    ),
    index('customer_identities_store_customer_idx').on(table.storeId, table.customerId),
    foreignKey({ name: 'customer_identities_store_customer_fk', columns: [table.storeId, table.customerId], foreignColumns: [customers.storeId, customers.customerId] }).onDelete('cascade'),
  ],
);


/**
 * catalog_imports — catalog import sweep state per store/market/provider.
 */
export const catalogImports = pgTable(
  'catalog_imports',
  {
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    country: varchar('country', { length: 2 }).notNull(),
    language: varchar('language', { length: 3 }).notNull(),
    provider: varchar('provider', { length: 32 }).notNull().default('shopify'),
    phase: varchar('phase', { length: 32 }).notNull().default('idle'),
    generation: varchar('generation', { length: 36 }),
    cursor: text('cursor'),
    pagesProcessed: integer('pages_processed').notNull().default(0),
    itemsProcessed: integer('items_processed').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    lastWebhookAt: timestamp('last_webhook_at', { withTimezone: true }),
    error: text('error'),
  },
  (table) => [
    primaryKey({ columns: [table.storeId, table.country, table.language, table.provider] }),
  ],
);

/**
 * catalog_job_receipts — idempotency receipts for catalog page jobs.
 */
export const catalogJobReceipts = pgTable(
  'catalog_job_receipts',
  {
    storeId: uuid('store_id')
      .notNull()
      .references(() => stores.storeId, { onDelete: 'cascade' }),
    country: varchar('country', { length: 2 }).notNull(),
    language: varchar('language', { length: 3 }).notNull(),
    provider: varchar('provider', { length: 32 }).notNull().default('shopify'),
    jobId: varchar('job_id', { length: 36 }).notNull(),
    page: integer('page').notNull(),
    itemsReceived: integer('items_received').notNull().default(0),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.storeId, table.country, table.language, table.provider, table.jobId, table.page] }),
  ],
);