import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createArgon2Hash } from '../auth/passwords.js';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, merchantAudit, requirePermission, type MerchantPrincipal } from '../merchant/access.js';

const slugSchema = z.string().trim().min(1).max(120).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(320));
const passwordSchema = z.string().min(8).max(200);
const nameSchema = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const domainSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/);
const marketSchema = z.strictObject({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
  currency: z.string().length(3).regex(/^[A-Z]{3}$/),
});

const registrationSchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
  displayName: nameSchema.optional(),
  name: nameSchema,
  slug: slugSchema,
  platformDomain: domainSchema,
  defaultMarket: marketSchema.optional(),
});

type DomainRow = {
  domain_id: string;
  domain: string;
  domain_type: 'primary' | 'subdomain' | 'custom';
  verification_status: 'pending' | 'verified' | 'failed';
  ssl_status: string;
  is_primary: boolean;
  created_at: Date;
};
type MarketRow = {
  market_id: string;
  country: string;
  language: string;
  currency: string;
  is_default: boolean;
  status: string;
};

function domainView(row: DomainRow) {
  return {
    domainId: row.domain_id,
    domain: row.domain,
    domainType: row.domain_type,
    verificationStatus: row.verification_status,
    sslStatus: row.ssl_status,
    isPrimary: row.is_primary,
    createdAt: row.created_at.toISOString(),
  };
}

function marketView(row: MarketRow) {
  return {
    marketId: row.market_id,
    country: row.country,
    language: row.language,
    currency: row.currency,
    isDefault: row.is_default,
    status: row.status,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Register a store together with its owner.
 *
 * The owner is a regular store-scoped merchant user (argon2id, existing
 * identity plane): no second account or session table is introduced. The
 * store is created inside its own store context so the store-scoped RLS
 * policies apply to every write.
 */
export async function registerStoreOwner(pool: Pool, raw: unknown) {
  const input = registrationSchema.parse(raw);
  const storeId = randomUUID();
  const host = input.slug + '.' + input.platformDomain;
  const passwordHash = await createArgon2Hash(input.password);
  try {
    return await scopedStoreTransaction(pool, storeId, async (client) => {
      await client.query('INSERT INTO stores(store_id,name,slug) VALUES ($1,$2,$3)', [storeId, input.name, input.slug]);
      const user = (
        await client.query<{ merchant_user_id: string }>(
          'INSERT INTO merchant_users(store_id,email,password_hash,display_name) VALUES ($1,$2,$3,$4) RETURNING merchant_user_id',
          [storeId, input.email, passwordHash, input.displayName ?? null],
        )
      ).rows[0]!;
      await client.query('INSERT INTO store_memberships(store_id,merchant_user_id,role) VALUES ($1,$2,$3)', [storeId, user.merchant_user_id, 'owner']);
      await client.query('INSERT INTO store_onboarding_sessions(store_id) VALUES ($1) ON CONFLICT (store_id) DO NOTHING', [storeId]);
      await client.query(
        "INSERT INTO store_domains(store_id,domain,domain_type,verification_status,ssl_status,is_primary) VALUES ($1,$2,'subdomain','verified','active',true)",
        [storeId, host],
      );
      if (input.defaultMarket) {
        await client.query(
          'INSERT INTO store_markets(store_id,country,language,currency,is_default) VALUES ($1,$2,$3,$4,true)',
          [storeId, input.defaultMarket.country, input.defaultMarket.language, input.defaultMarket.currency],
        );
      }
      return { storeId, slug: input.slug, host, email: input.email, merchantUserId: user.merchant_user_id };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new MerchantAccessError('CONFLICT', 'STORE_OR_EMAIL_TAKEN');
    throw error;
  }
}

/** Storefront domains of the caller's store. */
export async function listStoreDomains(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:read');
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const rows = (
      await client.query<DomainRow>(
        'SELECT domain_id,domain,domain_type,verification_status,ssl_status,is_primary,created_at FROM store_domains WHERE store_id=$1 ORDER BY is_primary DESC, domain ASC',
        [principal.storeId],
      )
    ).rows;
    return { domains: rows.map(domainView) };
  });
}

/**
 * Register a custom domain. The proof token is returned once: the merchant
 * publishes it as a TXT record, only its digest is stored.
 */
export async function addStoreDomain(pool: Pool, principal: MerchantPrincipal, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const input = z
    .strictObject({
      domain: domainSchema,
      domainType: z.enum(['primary', 'subdomain', 'custom']).default('custom'),
    })
    .parse(raw);
  const token = randomBytes(24).toString('base64url');
  try {
    return await scopedStoreTransaction(pool, principal.storeId, async (client) => {
      const row = (
        await client.query<DomainRow>(
          "INSERT INTO store_domains(store_id,domain,domain_type,verification_status,verification_token,verification_expires_at,is_primary) VALUES ($1,$2,$3,'pending',$4,now()+interval '7 days',false) RETURNING domain_id,domain,domain_type,verification_status,ssl_status,is_primary,created_at",
          [principal.storeId, input.domain, input.domainType, digest(token)],
        )
      ).rows[0]!;
      await merchantAudit(client, principal, 'store.domain.added', 'store_domain', row.domain_id, { domainType: input.domainType });
      return {
        ...domainView(row),
        verificationHost: '_vaarg-verification.' + input.domain,
        verificationToken: token,
      };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new MerchantAccessError('CONFLICT', 'DOMAIN_TAKEN');
    throw error;
  }
}

/** Verify domain ownership: the DNS TXT record must carry the issued token. */
export async function verifyStoreDomain(pool: Pool, principal: MerchantPrincipal, domainId: string, token: string) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const id = z.uuid().parse(domainId);
  const proof = z.string().min(16).max(512).parse(token);
  const domain = await scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const row = (
      await client.query<DomainRow & { verification_token: string | null; verification_expires_at: Date | null }>(
        'SELECT domain_id,domain,domain_type,verification_status,ssl_status,is_primary,created_at,verification_token,verification_expires_at FROM store_domains WHERE store_id=$1 AND domain_id=$2 FOR UPDATE',
        [principal.storeId, id],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('NOT_FOUND');
    if (row.verification_status === 'verified') return row;
    if (!row.verification_token || row.verification_token !== digest(proof)) {
      throw new MerchantAccessError('INVALID', 'INVALID_VERIFICATION_TOKEN');
    }
    if (row.verification_expires_at && row.verification_expires_at.getTime() < Date.now()) {
      throw new MerchantAccessError('INVALID', 'VERIFICATION_EXPIRED');
    }
    const records = await resolveTxt('_vaarg-verification.' + row.domain).catch(() => [] as string[][]);
    if (!records.flat().some((value) => value.trim() === proof)) {
      throw new MerchantAccessError('INVALID', 'VERIFICATION_RECORD_MISSING');
    }
    const updated = (
      await client.query<DomainRow>(
        "UPDATE store_domains SET verification_status='verified', verification_token=NULL, verification_expires_at=NULL, updated_at=now() WHERE store_id=$1 AND domain_id=$2 RETURNING domain_id,domain,domain_type,verification_status,ssl_status,is_primary,created_at",
        [principal.storeId, id],
      )
    ).rows[0]!;
    await merchantAudit(client, principal, 'store.domain.verified', 'store_domain', id);
    return updated;
  });
  return { domain: domainView(domain), verified: true };
}

export async function removeStoreDomain(pool: Pool, principal: MerchantPrincipal, domainId: string) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const id = z.uuid().parse(domainId);
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const removed = (
      await client.query<{ domain_id: string }>(
        "DELETE FROM store_domains WHERE store_id=$1 AND domain_id=$2 AND domain_type='custom' RETURNING domain_id",
        [principal.storeId, id],
      )
    ).rows[0];
    if (!removed) throw new MerchantAccessError('NOT_FOUND');
    await merchantAudit(client, principal, 'store.domain.removed', 'store_domain', id);
    return { status: 'removed' as const };
  });
}

/** Markets of the caller's store; the default market drives the tenant market. */
export async function listStoreMarkets(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:read');
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const rows = (
      await client.query<MarketRow>(
        'SELECT market_id,country,language,currency,is_default,status FROM store_markets WHERE store_id=$1 ORDER BY is_default DESC, country ASC',
        [principal.storeId],
      )
    ).rows;
    return { markets: rows.map(marketView) };
  });
}

/** Create or update one market. At most one market per store stays default. */
export async function upsertStoreMarket(pool: Pool, principal: MerchantPrincipal, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const input = marketSchema.extend({ isDefault: z.boolean().default(false) }).parse(raw);
  try {
    return await scopedStoreTransaction(pool, principal.storeId, async (client) => {
      const existing = (
        await client.query<{ market_id: string }>(
          'SELECT market_id FROM store_markets WHERE store_id=$1 AND country=$2 AND language=$3 FOR UPDATE',
          [principal.storeId, input.country, input.language],
        )
      ).rows[0];
      let row: MarketRow;
      if (existing) {
        row = (
          await client.query<MarketRow>(
            "UPDATE store_markets SET currency=$4, is_default=$5, status='active', updated_at=now() WHERE store_id=$1 AND market_id=$6 RETURNING market_id,country,language,currency,is_default,status",
            [principal.storeId, input.country, input.language, input.currency, input.isDefault, existing.market_id],
          )
        ).rows[0]!;
      } else {
        row = (
          await client.query<MarketRow>(
            'INSERT INTO store_markets(store_id,country,language,currency,is_default) VALUES ($1,$2,$3,$4,$5) RETURNING market_id,country,language,currency,is_default,status',
            [principal.storeId, input.country, input.language, input.currency, input.isDefault],
          )
        ).rows[0]!;
      }
      if (input.isDefault) {
        await client.query(
          'UPDATE store_markets SET is_default=false, updated_at=now() WHERE store_id=$1 AND market_id<>$2',
          [principal.storeId, row.market_id],
        );
      }
      await merchantAudit(client, principal, 'store.market.upserted', 'store_market', row.market_id, {
        country: row.country,
        language: row.language,
        currency: row.currency,
      });
      return { market: marketView(row) };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new MerchantAccessError('CONFLICT', 'MARKET_TAKEN');
    throw error;
  }
}

export async function removeStoreMarket(pool: Pool, principal: MerchantPrincipal, marketId: string) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const id = z.uuid().parse(marketId);
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const row = (
      await client.query<{ market_id: string; is_default: boolean }>(
        'DELETE FROM store_markets WHERE store_id=$1 AND market_id=$2 RETURNING market_id,is_default',
        [principal.storeId, id],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('NOT_FOUND');
    if (row.is_default) throw new MerchantAccessError('INVALID_TRANSITION', 'DEFAULT_MARKET_REQUIRED');
    await merchantAudit(client, principal, 'store.market.removed', 'store_market', id);
    return { status: 'removed' as const };
  });
}

type OnboardingRow = {
  session_id: string;
  current_step: string;
  completed_steps: string[];
  step_data: Record<string, unknown>;
  status: string;
  updated_at: Date;
};

function onboardingView(row: OnboardingRow) {
  return {
    sessionId: row.session_id,
    currentStep: row.current_step,
    completedSteps: row.completed_steps,
    stepData: row.step_data,
    status: row.status,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function getStoreOnboarding(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:read');
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const row = (
      await client.query<OnboardingRow>(
        'SELECT session_id,current_step,completed_steps,step_data,status,updated_at FROM store_onboarding_sessions WHERE store_id=$1',
        [principal.storeId],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('NOT_FOUND');
    return onboardingView(row);
  });
}

export async function updateStoreOnboardingStep(
  pool: Pool,
  principal: MerchantPrincipal,
  step: string,
  stepData: Record<string, unknown>,
) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const nextStep = z.string().min(1).max(64).parse(step);
  const data = z.record(z.string(), z.unknown()).parse(stepData ?? {});
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const row = (
      await client.query<OnboardingRow>(
        "UPDATE store_onboarding_sessions SET current_step=$2, completed_steps=completed_steps || to_jsonb($3::text), step_data=step_data || $4::jsonb, updated_at=now() WHERE store_id=$1 AND status='in_progress' RETURNING session_id,current_step,completed_steps,step_data,status,updated_at",
        [principal.storeId, nextStep, JSON.stringify([nextStep]), JSON.stringify(data)],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('INVALID_TRANSITION', 'ONBOARDING_NOT_ACTIVE');
    await merchantAudit(client, principal, 'store.onboarding.step', 'store', principal.storeId, { step: nextStep });
    return onboardingView(row);
  });
}

/** Complete onboarding: a default market and a verified domain are required. */
export async function completeStoreOnboarding(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:write');
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const market = (
      await client.query<{ market_id: string }>(
        "SELECT market_id FROM store_markets WHERE store_id=$1 AND is_default AND status='active' LIMIT 1",
        [principal.storeId],
      )
    ).rows[0];
    if (!market) throw new MerchantAccessError('INVALID_TRANSITION', 'DEFAULT_MARKET_REQUIRED');
    const domain = (
      await client.query<{ domain_id: string }>(
        "SELECT domain_id FROM store_domains WHERE store_id=$1 AND verification_status='verified' LIMIT 1",
        [principal.storeId],
      )
    ).rows[0];
    if (!domain) throw new MerchantAccessError('INVALID_TRANSITION', 'VERIFIED_DOMAIN_REQUIRED');
    const row = (
      await client.query<OnboardingRow>(
        "UPDATE store_onboarding_sessions SET status='completed', current_step='completed', completed_at=now(), updated_at=now() WHERE store_id=$1 AND status='in_progress' RETURNING session_id,current_step,completed_steps,step_data,status,updated_at",
        [principal.storeId],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('INVALID_TRANSITION', 'ONBOARDING_NOT_ACTIVE');
    await merchantAudit(client, principal, 'store.onboarding.completed', 'store', principal.storeId);
    return onboardingView(row);
  });
}

/** Suspend the caller's store (soft state change, never a destructive delete). */
export async function deactivateStore(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:write');
  return scopedStoreTransaction(pool, principal.storeId, async (client) => {
    const row = (
      await client.query<{ store_id: string; status: string }>(
        "UPDATE stores SET status='suspended', updated_at=now() WHERE store_id=$1 RETURNING store_id,status",
        [principal.storeId],
      )
    ).rows[0];
    if (!row) throw new MerchantAccessError('NOT_FOUND');
    await merchantAudit(client, principal, 'store.deactivated', 'store', principal.storeId);
    return { storeId: row.store_id, status: row.status };
  });
}

/**
 * Resolve a storefront host to its tenant. The lookup happens before a store
 * context exists, so it goes through the SECURITY DEFINER resolver installed
 * by migration 0036 (verified domains only).
 */
export async function resolveStorefrontByDomain(
  pool: Pool,
  host: string,
): Promise<{ storeId: string; country: string; language: string; currency: string; status: string } | null> {
  const hostname = domainSchema.parse(host.trim().toLowerCase());
  const client = await pool.connect();
  try {
    const row = (
      await client.query<{
        store_id: string;
        country: string;
        language: string;
        currency: string;
        status: string;
      }>('SELECT store_id,country,language,currency,status FROM resolve_storefront_by_domain($1)', [hostname])
    ).rows[0];
    return row
      ? { storeId: row.store_id, country: row.country, language: row.language, currency: row.currency, status: row.status }
      : null;
  } finally {
    client.release();
  }
}
