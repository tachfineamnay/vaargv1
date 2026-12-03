
import { eq, and, desc } from 'drizzle-orm';
import { randomBytes, createHash } from 'node:crypto';
import {
  merchants,
  merchantSessions,
  stores,
  storeDomains,
  storeMarkets,
  merchantStoreMemberships,
  storeOnboardingSessions,
  type Merchant,
  type NewMerchant,
  type Store,
  type NewStore,
  type StoreDomain,
  type NewStoreDomain,
  type StoreMarket,
  type NewStoreMarket,
  type MerchantStoreMembership,
  type NewMerchantStoreMembership,
  type StoreOnboardingSession,
  type NewStoreOnboardingSession,
} from '../schema/identity.js';
import { createArgon2Hash, verifyArgon2Hash } from '../auth/passwords.js';
import { generateSessionToken, hashToken } from '../auth/merchant-auth.js';
import type { AppDb } from '../db/client.js';
import { z } from 'zod';

const MERCHANT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const registerSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(8).max(200),
  displayName: z.string().trim().min(1).max(200).optional(),
});

const loginSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(1).max(200),
});

const createStoreSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/),
  domain: z.string().url().optional(),
  subdomain: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/).optional(),
  defaultCountry: z.string().length(2).optional(),
  defaultLanguage: z.string().min(2).max(3).optional(),
  defaultCurrency: z.string().length(3).optional(),
});

const updateStoreSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  defaultCountry: z.string().length(2).optional(),
  defaultLanguage: z.string().min(2).max(3).optional(),
  defaultCurrency: z.string().length(3).optional(),
  activationStatus: z.enum(['pending', 'active', 'deactivated']).optional(),
  storefrontUrl: z.string().url().optional(),
  adminUrl: z.string().url().optional(),
});

const domainSchema = z.strictObject({
  domain: z.string().min(1).max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/),
  domainType: z.enum(['primary', 'subdomain', 'custom']).default('custom'),
});

const marketSchema = z.strictObject({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
  currency: z.string().length(3).regex(/^[A-Z]{3}$/),
  isDefault: z.boolean().default(false),
});

const inviteSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  role: z.enum(['owner', 'admin', 'manager', 'viewer']).default('admin'),
});

/**
 * Register a new merchant account.
 */
export async function registerMerchant(
  db: AppDb,
  input: z.infer<typeof registerSchema>,
): Promise<{ merchant: Merchant; verificationToken: string }> {
  const parsed = registerSchema.parse(input);
  
  const existing = await db.query.merchants.findFirst({
    where: eq(merchants.email, parsed.email),
  });
  if (existing) throw new Error('EMAIL_ALREADY_REGISTERED');
  
  const passwordHash = await createArgon2Hash(parsed.password);
  const verificationToken = randomBytes(32).toString('base64url');
  const verificationTokenHash = createHash('sha256').update(verificationToken).digest('hex');
  
  const [merchant] = await db.insert(merchants).values({
    email: parsed.email,
    passwordHash,
    displayName: parsed.displayName,
    verificationToken: verificationTokenHash,
    verificationExpiresAt: new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS),
  }).returning();
  
  return { merchant, verificationToken };
}

/**
 * Verify merchant email with token.
 */
export async function verifyMerchantEmail(
  db: AppDb,
  token: string,
): Promise<Merchant> {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  
  const merchant = await db.query.merchants.findFirst({
    where: and(
      eq(merchants.verificationToken, tokenHash),
      eq(merchants.status, 'active'),
    ),
  });
  
  if (!merchant) throw new Error('INVALID_VERIFICATION_TOKEN');
  if (merchant.verificationExpiresAt && merchant.verificationExpiresAt < new Date()) {
    throw new Error('VERIFICATION_TOKEN_EXPIRED');
  }
  
  const [updated] = await db.update(merchants)
    .set({
      emailVerified: true,
      verificationToken: null,
      verificationExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(eq(merchants.merchantId, merchant.merchantId))
    .returning();
  
  return updated;
}

/**
 * Authenticate merchant and create session.
 */
export async function authenticateMerchant(
  db: AppDb,
  input: z.infer<typeof loginSchema>,
): Promise<{ merchant: Merchant; sessionToken: string }> {
  const parsed = loginSchema.parse(input);
  
  const merchant = await db.query.merchants.findFirst({
    where: and(
      eq(merchants.email, parsed.email),
      eq(merchants.status, 'active'),
    ),
  });
  
  // Always verify to prevent timing attacks
  const dummyHash = '$argon2id$v=19$m=19456,t=2,p=1$JrMrkgBb02qa4mWjZFSpMQ$dQCnb/8uGIqcqkZlonq+FkxUHqkBAFn+bHFxiLTbdQU';
  const hash = merchant?.passwordHash ?? dummyHash;
  const valid = merchant && await verifyArgon2Hash(hash, parsed.password);
  
  if (!merchant || !valid) throw new Error('INVALID_CREDENTIALS');
  if (!merchant.emailVerified) throw new Error('EMAIL_NOT_VERIFIED');
  
  const sessionToken = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(sessionToken).digest('hex');
  const expiresAt = new Date(Date.now() + MERCHANT_SESSION_TTL_MS);
  
  await db.insert(merchantSessions).values({
    merchantId: merchant.merchantId,
    tokenHash: createHash('sha256').update(sessionToken).digest('hex'),
    expiresAt,
  });
  
  return { merchant, sessionToken };
}

/**
 * Validate merchant session token.
 */
export async function validateMerchantSession(
  db: AppDb,
  token: string,
): Promise<{ merchantId: string; sessionId: string } | null> {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  
  const session = await db.query.merchantSessions.findFirst({
    where: and(
      eq(merchantSessions.tokenHash, createHash('sha256').update(token).digest('hex')),
      eq(merchantSessions.expiresAt, new Date()),
    ),
  });
  
  if (!session || session.expiresAt < new Date()) return null;
  
  return { merchantId: session.merchantId, sessionId: session.sessionId };
}

/**
 * Get merchant by ID.
 */
export async function getMerchantById(db: AppDb, merchantId: string) {
  return db.query.merchants.findFirst({ where: eq(merchants.merchantId, merchantId) });
}

/**
 * Get merchant by session token.
 */
export async function getMerchantBySession(db: AppDb, token: string) {
  const session = await validateMerchantSession(db, token);
  if (!session) return null;
  return db.query.merchants.findFirst({ where: eq(merchants.merchantId, session.merchantId) });
}

/**
 * Create a new store for a merchant.
 */
export async function createStore(
  db: AppDb,
  merchantId: string,
  input: z.infer<typeof createStoreSchema>,
): Promise<Store> {
  const parsed = createStoreSchema.parse(input);
  
  // Check slug uniqueness
  const existing = await db.query.stores.findFirst({ where: eq(stores.slug, parsed.slug) });
  if (existing) throw new Error('SLUG_ALREADY_EXISTS');
  
  const [store] = await db.insert(stores).values({
    name: parsed.name,
    slug: parsed.slug,
    merchantId,
    domain: parsed.domain,
    subdomain: parsed.subdomain,
    defaultCountry: parsed.defaultCountry,
    defaultLanguage: parsed.defaultLanguage,
    defaultCurrency: parsed.defaultCurrency,
    activationStatus: 'pending',
  }).returning();
  
  // Create merchant-store membership (owner)
  await db.insert(merchantStoreMemberships).values({
    merchantId,
    storeId: store.storeId,
    role: 'owner',
    status: 'active',
    acceptedAt: new Date(),
  });
  
  // Create onboarding session
  await db.insert(storeOnboardingSessions).values({
    storeId: store.storeId,
    merchantId: merchant.merchantId,
    currentStep: 'welcome',
  });
  
  // Create default market if provided
  if (parsed.defaultCountry && parsed.defaultLanguage && parsed.defaultCurrency) {
    await db.insert(storeMarkets).values({
      storeId: store.storeId,
      country: parsed.defaultCountry,
      language: parsed.defaultLanguage,
      currency: parsed.defaultCurrency,
      isDefault: true,
      status: 'active',
    });
  }
  
  // Create primary domain if provided
  if (parsed.domain) {
    await db.insert(storeDomains).values({
      storeId: store.storeId,
      domain: new URL(parsed.domain).hostname,
      domainType: 'primary',
      verificationStatus: 'pending',
      isPrimary: true,
    });
  }
  
  // Create subdomain if provided
  if (parsed.subdomain) {
    const fullSubdomain = `${parsed.subdomain}.vaarg.app`; // Platform domain
    await db.insert(storeDomains).values({
      storeId: store.storeId,
      domain: fullSubdomain,
      domainType: 'subdomain',
      verificationStatus: 'verified', // Platform subdomains are pre-verified
      isPrimary: !parsed.domain,
    });
  }
  
  return { storeId: store.storeId, name: parsed.name, slug: parsed.slug };
}

/**
 * Get store by ID.
 */
export async function getStoreById(db: AppDb, storeId: string) {
  return db.query.stores.findFirst({ where: eq(stores.storeId, storeId) });
}

/**
 * Get stores for a merchant.
 */
export async function getMerchantStores(db: AppDb, merchantId: string) {
  const memberships = await db.query.merchantStoreMemberships.findMany({
    where: eq(merchantStoreMemberships.merchantId, merchantId),
  });
  
  const storeIds = memberships.map(m => m.storeId);
  if (storeIds.length === 0) return [];
  
  return db.query.stores.findMany({
    where: (stores, { inArray }) => inArray(stores.storeId, storeIds),
  });
}

/**
 * Update store configuration.
 */
export async function updateStore(
  db: AppDb,
  storeId: string,
  input: z.infer<typeof updateStoreSchema>,
) {
  const parsed = updateStoreSchema.parse(input);
  
  const [store] = await db.update(stores)
    .set({ ...parsed, updatedAt: new Date() })
    .where(eq(stores.storeId, storeId))
    .returning();
  
  if (!store) throw new Error('STORE_NOT_FOUND');
  return store;
}

/**
 * Add custom domain to store.
 */
export async function addStoreDomain(
  db: AppDb,
  storeId: string,
  input: z.infer<typeof domainSchema>,
): Promise<StoreDomain> {
  const parsed = domainSchema.parse(input);
  
  const existing = await db.query.storeDomains.findFirst({
    where: eq(storeDomains.domain, parsed.domain),
  });
  if (existing) throw new Error('DOMAIN_ALREADY_EXISTS');
  
  const verificationToken = randomBytes(32).toString('base64url');
  const verificationTokenHash = createHash('sha256').update(verificationToken).digest('hex');
  
  const [domain] = await db.insert(storeDomains).values({
    storeId,
    domain: parsed.domain,
    domainType: parsed.domainType,
    verificationStatus: 'pending',
    verificationToken: verificationTokenHash,
    verificationExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  }).returning();
  
  return { ...domain, verificationToken };
}

/**
 * Verify domain ownership.
 */
export async function verifyStoreDomain(db: AppDb, domainId: string, token: string) {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  
  const domain = await db.query.storeDomains.findFirst({
    where: eq(storeDomains.domainId, domainId),
  });
  
  if (!domain) throw new Error('DOMAIN_NOT_FOUND');
  if (domain.verificationToken !== tokenHash) throw new Error('INVALID_VERIFICATION_TOKEN');
  if (domain.verificationExpiresAt && domain.verificationExpiresAt < new Date()) {
    throw new Error('VERIFICATION_TOKEN_EXPIRED');
  }
  
  await db.update(storeDomains)
    .set({ verificationStatus: 'verified', verificationToken: null, verificationExpiresAt: null })
    .where(eq(storeDomains.domainId, domainId));
  
  return { status: 'verified' };
}

/**
 * Add market configuration to store.
 */
export async function addStoreMarket(
  db: AppDb,
  storeId: string,
  input: z.infer<typeof marketSchema>,
): Promise<StoreMarket> {
  const parsed = marketSchema.parse(input);
  
  // If this is default, unset other defaults
  if (parsed.isDefault) {
    await db.update(storeMarkets)
      .set({ isDefault: false })
      .where(and(eq(storeMarkets.storeId, storeId), eq(storeMarkets.isDefault, true)));
  }
  
  const [market] = await db.insert(storeMarkets).values({
    storeId,
    country: parsed.country,
    language: parsed.language,
    currency: parsed.currency,
    isDefault: parsed.isDefault,
    status: 'active',
  }).returning();
  
  return market;
}

/**
 * Get store markets.
 */
export async function getStoreMarkets(db: AppDb, storeId: string) {
  return db.query.storeMarkets.findMany({
    where: eq(storeMarkets.storeId, storeId),
  });
}

/**
 * Invite merchant to store.
 */
export async function inviteMerchantToStore(
  db: AppDb,
  storeId: string,
  inviterMerchantId: string,
  input: z.infer<typeof inviteSchema>,
): Promise<MerchantStoreMembership> {
  const parsed = inviteSchema.parse(input);
  
  // Find merchant by email
  const invitee = await db.query.merchants.findFirst({
    where: eq(merchants.email, parsed.email),
  });
  if (!invitee) throw new Error('MERCHANT_NOT_FOUND');
  
  // Check if already a member
  const existing = await db.query.merchantStoreMemberships.findFirst({
    where: and(
      eq(merchantStoreMemberships.storeId, storeId),
      eq(merchantStoreMemberships.merchantId, invitee.merchantId),
    ),
  });
  if (existing) throw new Error('ALREADY_MEMBER');
  
  const [membership] = await db.insert(merchantStoreMemberships).values({
    merchantId: invitee.merchantId,
    storeId,
    role: parsed.role,
    status: 'pending',
  }).returning();
  
  return membership;
}

/**
 * Accept store invitation.
 */
export async function acceptStoreInvitation(
  db: AppDb,
  merchantId: string,
  storeId: string,
): Promise<MerchantStoreMembership> {
  const membership = await db.query.merchantStoreMemberships.findFirst({
    where: and(
      eq(merchantStoreMemberships.storeId, storeId),
      eq(merchantStoreMemberships.merchantId, merchantId),
      eq(merchantStoreMemberships.status, 'pending'),
    ),
  });
  
  if (!membership) throw new Error('INVITATION_NOT_FOUND');
  
  const [updated] = await db.update(merchantStoreMemberships)
    .set({ status: 'active', acceptedAt: new Date(), updatedAt: new Date() })
    .where(eq(merchantStoreMemberships.membershipId, membership.membershipId))
    .returning();
  
  return updated;
}

/**
 * Get store onboarding session.
 */
export async function getOnboardingSession(db: AppDb, storeId: string) {
  return db.query.storeOnboardingSessions.findFirst({
    where: eq(storeOnboardingSessions.storeId, storeId),
  });
}

/**
 * Update onboarding session step.
 */
export async function updateOnboardingStep(
  db: AppDb,
  storeId: string,
  step: string,
  stepData: Record<string, unknown> = {},
): Promise<StoreOnboardingSession> {
  const session = await db.query.storeOnboardingSessions.findFirst({
    where: eq(storeOnboardingSessions.storeId, storeId),
  });
  
  if (!session) throw new Error('ONBOARDING_NOT_FOUND');
  
  const completed = [...session.completedSteps];
  if (!completed.includes(session.currentStep)) {
    completed.push(session.currentStep);
  }
  
  const [updated] = await db.update(storeOnboardingSessions)
    .set({
      currentStep: step,
      completedSteps: completed,
      stepData: { ...session.stepData, ...stepData },
      updatedAt: new Date(),
    })
    .where(eq(storeOnboardingSessions.sessionId, session.sessionId))
    .returning();
  
  return updated;
}

/**
 * Complete onboarding.
 */
export async function completeOnboarding(
  db: AppDb,
  storeId: string,
): Promise<StoreOnboardingSession> {
  const session = await db.query.storeOnboardingSessions.findFirst({
    where: eq(storeOnboardingSessions.storeId, storeId),
  });
  
  if (!session) throw new Error('ONBOARDING_NOT_FOUND');
  
  const [updated] = await db.update(storeOnboardingSessions)
    .set({
      status: 'completed',
      currentStep: 'completed',
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(storeOnboardingSessions.sessionId, session.sessionId))
    .returning();
  
  // Activate store
  await db.update(stores)
    .set({ activationStatus: 'active', updatedAt: new Date() })
    .where(eq(stores.storeId, storeId));
  
  return updated;
}

/**
 * Get store with full configuration (domains, markets, providers).
 */
export async function getStoreConfig(db: AppDb, storeId: string) {
  const store = await db.query.stores.findFirst({ where: eq(stores.storeId, storeId) });
  if (!store) return null;
  
  const [domains, markets, integrations] = await Promise.all([
    db.query.storeDomains.findMany({ where: eq(storeDomains.storeId, storeId) }),
    db.query.storeMarkets.findMany({ where: eq(storeMarkets.storeId, storeId) }),
    // Would need to import commerceIntegrations schema
  ]);
  
  return { store, domains, markets };
}

export type {
  Merchant,
  Store,
  StoreDomain,
  StoreMarket,
  MerchantStoreMembership,
  StoreOnboardingSession,
};
