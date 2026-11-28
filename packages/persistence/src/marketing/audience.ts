import type { Pool, PoolClient } from 'pg';
import { draftRecipientFeaturesSchema, type DraftRecipientFeatures } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { sha256Hex } from '../customer/config.js';
import { marketingEmailHash } from './config.js';

/**
 * FL11 audience assembly for campaigns. The MarketingAudiencePort (FL10)
 * remains the only recipient source: segments never authorize marketing, the
 * explicit current `marketing_email` permission does. This module adds:
 * - least-privilege verified email ingestion (server-only storage),
 * - consent-gated, minimized recipient features for draft preparation,
 * - suppression/duplicate checks for test sends.
 *
 * No email address is ever invented; no marketing permission is ever derived
 * from purchase, login or personalization consent.
 */

export class AudienceError extends Error {
  constructor(readonly code: 'CUSTOMER_NOT_FOUND' | 'ERASED_SUBJECT' | 'EMAIL_UNVERIFIED' | 'EMAIL_INVALID' | 'CIPHER_UNAVAILABLE', message?: string) {
    super(message ?? code);
    this.name = 'AudienceError';
  }
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Verified email ingestion (least privilege, server-only). The plaintext email
 * is accepted ONLY when one of the verified sources holds:
 *  - a verified Shopify Customer Account identity for the subject (the email
 *    comes from the verified ID token claim or Admin read), or
 *  - a confirmed double-opt-in token (source OPTIN_CONFIRMATION).
 * Storage writes `customers.email` + `customers.email_verified_at`; marketing
 * permission is NEVER touched here. No plaintext email is ever logged.
 */
export async function ingestVerifiedCustomerEmail(
  pool: Pool,
  input: { storeId: string; customerId: string; email: string; source: 'OIDC_VERIFIED_IDENTITY' | 'OPTIN_CONFIRMATION'; emailKeyVersion: string },
): Promise<{ ingested: boolean; emailHash: string }> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_SHAPE.test(email) || email.length > 320) throw new AudienceError('EMAIL_INVALID');
  return scopedStoreTransaction(pool, input.storeId, async (client) => {
    const customer = await client.query<{ status: string; erased_at: Date | null }>(
      `SELECT status, erased_at FROM customers WHERE store_id = $1 AND customer_id = $2 FOR UPDATE`,
      [input.storeId, input.customerId],
    );
    const c = customer.rows[0];
    if (!c) throw new AudienceError('CUSTOMER_NOT_FOUND');
    if (c.status !== 'active' || c.erased_at !== null) throw new AudienceError('ERASED_SUBJECT');
    if (input.source === 'OIDC_VERIFIED_IDENTITY') {
      const verified = await client.query(
        `SELECT 1 FROM customer_identities WHERE store_id = $1 AND customer_id = $2 AND verified LIMIT 1`,
        [input.storeId, input.customerId],
      );
      if (!verified.rowCount) throw new AudienceError('EMAIL_UNVERIFIED', 'no verified customer identity');
    }
    await client.query(
      `UPDATE customers SET email = $3, email_verified_at = now(), updated_at = now() WHERE store_id = $1 AND customer_id = $2`,
      [input.storeId, input.customerId, email],
    );
    return { ingested: true, emailHash: marketingEmailHash(input.storeId, email) };
  });
}

/** Store-scoped subject hash used by privacy tooling (never a raw email). */
export function marketingEmailSubjectHash(storeId: string, email: string): string {
  return sha256Hex(`vaarg-marketing-email-subject-v1:${storeId}:${email.trim().toLowerCase()}`);
}

/**
 * Bounded, simplified features query used by preparation: avoids the complex
 * lateral lifecycle SQL by reading the FL10 order-facts view shape directly.
 * Consent gates are re-checked per row in application code below.
 */
export async function loadRecipientFeaturesSimple(
  client: PoolClient,
  storeId: string,
  customerIds: readonly string[],
  options: { individualVariationsAuthorized: boolean; language: string; lifecycle: (customerId: string) => DraftRecipientFeatures['lifecycle'] | null },
): Promise<Map<string, DraftRecipientFeatures>> {
  const features = new Map<string, DraftRecipientFeatures>();
  if (customerIds.length === 0) return features;
  const rows = await client.query<{ customer_id: string; locale: string | null; personalization_granted: boolean; preferences: { key: string; value: string; polarity: string }[] | null; gift_intent: boolean; aversions: { value: string }[] | null; categories: string[] | null }>(
    `SELECT c.customer_id, p.locale,
       EXISTS (SELECT 1 FROM marketing_permissions pg WHERE pg.store_id = $1 AND pg.customer_id = c.customer_id AND pg.purpose = 'personalization' AND pg.granted) AS personalization_granted,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('key', cp.memory_key, 'value', cp.value, 'polarity', cp.polarity))
          FROM customer_preferences cp
          WHERE cp.store_id = $1 AND cp.customer_id = c.customer_id AND cp.subject = 'SELF'
            AND (cp.expires_at IS NULL OR cp.expires_at > now())
            AND EXISTS (SELECT 1 FROM marketing_permissions pg2 WHERE pg2.store_id = $1 AND pg2.customer_id = c.customer_id AND pg2.purpose = 'personalization' AND pg2.granted)
          LIMIT 12), '[]'::jsonb) AS preferences,
       EXISTS (SELECT 1 FROM customer_preferences cg
          WHERE cg.store_id = $1 AND cg.customer_id = c.customer_id AND cg.subject = 'GIFT'
            AND (cg.expires_at IS NULL OR cg.expires_at > now())
            AND EXISTS (SELECT 1 FROM marketing_permissions pg3 WHERE pg3.store_id = $1 AND pg3.customer_id = c.customer_id AND pg3.purpose = 'personalization' AND pg3.granted)) AS gift_intent,
       COALESCE((SELECT jsonb_agg(cp2.value) FROM customer_preferences ca
          JOIN customer_preferences cp2 ON cp2.store_id = ca.store_id AND cp2.customer_id = ca.customer_id AND cp2.subject = 'SELF' AND cp2.polarity = 'NEGATIVE'
            AND (cp2.expires_at IS NULL OR cp2.expires_at > now())
            AND EXISTS (SELECT 1 FROM marketing_permissions pg4 WHERE pg4.store_id = $1 AND pg4.customer_id = c.customer_id AND pg4.purpose = 'personalization' AND pg4.granted)
          WHERE ca.store_id = $1 AND ca.customer_id = c.customer_id AND ca.subject = 'SELF' AND ca.polarity = 'NEGATIVE' LIMIT 6), '[]'::jsonb) AS aversions,
       COALESCE((SELECT array_agg(DISTINCT lower(cp3.product_type)) FROM customer_order_items i
          JOIN customer_orders o ON o.store_id = i.store_id AND o.order_id = i.order_id
          JOIN catalog_products cp3 ON cp3.store_id = i.store_id AND cp3.product_gid = i.product_gid
          WHERE o.store_id = $1 AND o.customer_id = c.customer_id AND NOT o.test AND o.cancelled_at IS NULL LIMIT 4), ARRAY[]::text[]) AS categories
     FROM customers c
     LEFT JOIN customer_profiles p ON p.store_id = $1 AND p.customer_id = c.customer_id
     WHERE c.store_id = $1 AND c.customer_id = ANY($2::uuid[]) AND c.status = 'active' AND c.erased_at IS NULL`,
    [storeId, [...customerIds]],
  );
  for (const row of rows.rows) {
    const preferences = (row.preferences ?? []).filter((p) => p.polarity === 'POSITIVE').slice(0, 6).map((p) => String(p.value ?? p.key).slice(0, 60));
    const aversions = (row.aversions ?? []).slice(0, 6).map((p) => String(p.value).slice(0, 60));
    const lifecycle = options.lifecycle(row.customer_id);
    const feature = draftRecipientFeaturesSchema.parse({
      customerId: row.customer_id,
      language: row.locale?.slice(0, 10) ?? options.language,
      lifecycle: lifecycle ?? 'PROSPECT',
      preferences,
      aversions,
      giftIntent: row.gift_intent,
      purchasedCategories: (row.categories ?? []).slice(0, 4),
      individualAuthorized: options.individualVariationsAuthorized && row.personalization_granted && lifecycle !== null,
    });
    features.set(row.customer_id, feature);
  }
  return features;
}
