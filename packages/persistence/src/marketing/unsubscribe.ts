import type { Pool } from 'pg';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { generateOpaqueToken, marketingEmailHash, opaqueTokenHash } from './config.js';

/**
 * FL11 login-free unsubscribe and newsletter opt-in.
 *
 * Unsubscribe:
 * - tokens are opaque (256-bit random), store+customer scoped, stored hashed;
 * - a GET on the unsubscribe link only renders the confirmation page — link
 *   scanners (and any GET) can never unsubscribe;
 * - the POST (RFC 8058 one-click or the rendered form) atomically updates the
 *   effective marketing permission AND the suppression evidence in one
 *   transaction, so dispatch admission (which locks the same permission row)
 *   is ordered before or after the withdrawal, never around it.
 *
 * Opt-in is independent and explicit: purchase, login and personalization
 * consent never imply marketing permission. Double opt-in confirmation makes
 * the address usable; the confirmation message itself travels through the
 * operator's transactional channel, never marketing email.
 */

export const UNSUBSCRIBE_TOKEN_TTL_DAYS = 120;
export const OPTIN_TOKEN_TTL_DAYS = 14;

export interface UnsubscribeLink { token: string; url: string }

/** Issues a bounded-lifetime unsubscribe token (server-only raw value). */
export async function issueUnsubscribeToken(pool: Pool, storeId: string, customerId: string): Promise<UnsubscribeLink> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const customer = await client.query<{ email: string | null }>(`SELECT email FROM customers WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
    if (!customer.rows[0]) throw new Error('CUSTOMER_NOT_FOUND');
    const token = generateOpaqueToken();
    await client.query(
      `INSERT INTO unsubscribe_tokens (store_id, token_hash, customer_id, expires_at)
       VALUES ($1,$2,$3, now() + ($4::text || ' days')::interval)
       ON CONFLICT (store_id, token_hash) DO NOTHING`,
      [storeId, opaqueTokenHash('unsubscribe', token), customerId, String(UNSUBSCRIBE_TOKEN_TTL_DAYS)],
    );
    return { token, url: `/marketing/unsubscribe?token=${token}` };
  });
}

export type UnsubscribeStatus = 'UNSUBSCRIBED' | 'ALREADY_UNSUBSCRIBED' | 'INVALID_TOKEN';

/**
 * POST semantics (one-click or confirmed form): validates the token, then
 * atomically: sets marketing_email granted=false (append-only history),
 * records suppression evidence (lawful minimum), suppresses pending ledger
 * rows (the withdrawal trigger also does this) and audits. Idempotent.
 */
export async function unsubscribeByToken(
  pool: Pool,
  input: { storeId: string; token: string },
): Promise<{ status: UnsubscribeStatus; customerId: string | null }> {
  const tokenHash = opaqueTokenHash('unsubscribe', input.token);
  if (!tokenHash) return { status: 'INVALID_TOKEN', customerId: null };
  return scopedStoreTransaction(pool, input.storeId, async (client) => {
    const row = await client.query<{ customer_id: string; expires_at: Date; consumed_at: Date | null }>(
      `SELECT customer_id, expires_at, consumed_at FROM unsubscribe_tokens WHERE store_id = $1 AND token_hash = $2 FOR UPDATE`,
      [input.storeId, tokenHash],
    );
    const tokenRow = row.rows[0];
    if (!tokenRow || tokenRow.expires_at.getTime() < Date.now()) {
      return { status: 'INVALID_TOKEN', customerId: null };
    }
    const customer = await client.query<{ status: string; erased_at: Date | null; email: string | null }>(
      `SELECT status, erased_at, email FROM customers WHERE store_id = $1 AND customer_id = $2 FOR UPDATE`,
      [input.storeId, tokenRow.customer_id],
    );
    const c = customer.rows[0];
    if (!c || c.status !== 'active' || c.erased_at !== null) {
      return { status: 'INVALID_TOKEN', customerId: null };
    }
    const current = await client.query<{ granted: boolean | null }>(
      `SELECT granted FROM marketing_permissions WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email' FOR UPDATE`,
      [input.storeId, tokenRow.customer_id],
    );
    const granted = current.rows[0]?.granted ?? null;
    if (granted === false) {
      await client.query(`UPDATE unsubscribe_tokens SET consumed_at = now() WHERE store_id = $1 AND token_hash = $2`, [input.storeId, tokenHash]);
      return { status: 'ALREADY_UNSUBSCRIBED', customerId: tokenRow.customer_id };
    }
    // Atomic effective-permission update (append-only history) + suppression.
    const version = await client.query<{ version: number }>(
      `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted, version)
       VALUES ($1,$2,'marketing_email',false,1)
       ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted = false, version = marketing_permissions.version + 1, updated_at = now()
       RETURNING version`,
      [input.storeId, tokenRow.customer_id],
    );
    await client.query(
      `INSERT INTO consent_records (store_id, customer_id, purpose, granted, source, version, note)
       VALUES ($1,$2,'marketing_email',false,'user_action',$3,'unsubscribe_link')`,
      [input.storeId, tokenRow.customer_id, version.rows[0]?.version ?? 1],
    );
    if (c.email) {
      await client.query(
        `INSERT INTO campaign_suppressions (store_id, email_hash, reason, source, note)
         VALUES ($1,$2,'UNSUBSCRIBE','UNSUBSCRIBE','login-free unsubscribe')
         ON CONFLICT (store_id, email_hash) DO NOTHING`,
        [input.storeId, marketingEmailHash(input.storeId, c.email)],
      );
    }
    await client.query(
      `UPDATE campaign_recipients SET state = 'SUPPRESSED', suppression_reason = 'OPT_IN_WITHDRAWN', last_state_at = now()
       WHERE store_id = $1 AND customer_id = $2 AND state = 'PENDING'`,
      [input.storeId, tokenRow.customer_id],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,'marketing.unsubscribe','customer',$3,$4)`,
      [input.storeId, 'unsubscribe', tokenRow.customer_id, JSON.stringify({ purpose: 'marketing_email' })],
    );
    await client.query(`UPDATE unsubscribe_tokens SET consumed_at = now() WHERE store_id = $1 AND token_hash = $2`, [input.storeId, tokenHash]);
    return { status: 'UNSUBSCRIBED', customerId: tokenRow.customer_id };
  });
}

// ---------------------------------------------------------------------------
// Newsletter opt-in (independent, explicit, double-confirmed)
// ---------------------------------------------------------------------------

export interface OptInOutcome {
  status: 'PENDING_CONFIRMATION' | 'ALREADY_PENDING' | 'CONFLICT';
  confirmationToken: string | null;
  customerId: string;
}

/**
 * Explicit newsletter opt-in. Creates (or matches) the customer by email and
 * records marketing_email granted=true ONLY as an explicit user action; the
 * address is not usable until the confirmation token is consumed. Never
 * derived from purchase, login or personalization consent. Idempotent per key.
 */
export async function newsletterOptIn(
  pool: Pool,
  input: { storeId: string; email: string; locale: string | null; idempotencyKey: string },
): Promise<OptInOutcome> {
  const email = input.email.trim().toLowerCase();
  return scopedStoreTransaction(pool, input.storeId, async (client) => {
    const auditKey = `optin:${input.idempotencyKey}`;
    const existing = await client.query<{ target_id: string }>(
      `SELECT target_id FROM audit_logs WHERE store_id = $1 AND action = 'marketing.optin' AND metadata::jsonb->>'key' = $2 LIMIT 1`,
      [input.storeId, auditKey],
    );
    if (existing.rows[0]) {
      const tokens = await client.query<{ token_hash: string }>(
        `SELECT token_hash FROM marketing_optin_tokens WHERE store_id = $1 AND customer_id = $2 AND confirmed_at IS NULL AND expires_at > now() LIMIT 1`,
        [input.storeId, existing.rows[0].target_id],
      );
      return { status: tokens.rows[0] ? 'ALREADY_PENDING' : 'CONFLICT', confirmationToken: null, customerId: existing.rows[0].target_id };
    }
    let customerId: string;
    const existingCustomer = await client.query<{ customer_id: string; status: string; erased_at: Date | null }>(
      `SELECT customer_id, status, erased_at FROM customers WHERE store_id = $1 AND lower(email) = $2 AND status = 'active' AND erased_at IS NULL LIMIT 1`,
      [input.storeId, email],
    );
    if (existingCustomer.rows[0]) {
      customerId = existingCustomer.rows[0].customer_id;
    } else {
      const inserted = await client.query<{ customer_id: string }>(
        `INSERT INTO customers (store_id, email, email_verified_at, status) VALUES ($1,$2,NULL,'active') RETURNING customer_id`,
        [input.storeId, email],
      );
      customerId = inserted.rows[0]!.customer_id;
    }
    const suppressed = await client.query(
      `SELECT 1 FROM campaign_suppressions WHERE store_id = $1 AND email_hash = $2 LIMIT 1`,
      [input.storeId, marketingEmailHash(input.storeId, email)],
    );
    if (suppressed.rowCount) return { status: 'CONFLICT', confirmationToken: null, customerId };
    const token = generateOpaqueToken();
    await client.query(
      `INSERT INTO marketing_optin_tokens (store_id, token_hash, customer_id, email_hash, expires_at)
       VALUES ($1,$2,$3,$4, now() + ($5::text || ' days')::interval)`,
      [input.storeId, opaqueTokenHash('optin', token), customerId, marketingEmailHash(input.storeId, email), String(OPTIN_TOKEN_TTL_DAYS)],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,'marketing.optin','customer',$3,$4)`,
      [input.storeId, 'visitor', customerId, JSON.stringify({ key: auditKey, source: 'EXPLICIT_OPTIN' })],
    );
    return { status: 'PENDING_CONFIRMATION', confirmationToken: token, customerId };
  });
}

export type OptInConfirmStatus = 'CONFIRMED' | 'ALREADY_CONFIRMED' | 'INVALID_TOKEN' | 'EXPIRED_TOKEN';

/** Consumes the double-opt-in token: marks the address verified-usable. */
export async function confirmNewsletterOptIn(pool: Pool, input: { storeId: string; token: string }): Promise<{ status: OptInConfirmStatus }> {
  const tokenHash = opaqueTokenHash('optin', input.token);
  if (!tokenHash) return { status: 'INVALID_TOKEN' };
  return scopedStoreTransaction(pool, input.storeId, async (client) => {
    const row = await client.query<{ customer_id: string; email_hash: string; expires_at: Date; confirmed_at: Date | null }>(
      `SELECT customer_id, email_hash, expires_at, confirmed_at FROM marketing_optin_tokens WHERE store_id = $1 AND token_hash = $2 FOR UPDATE`,
      [input.storeId, tokenHash],
    );
    const t = row.rows[0];
    if (!t) return { status: 'INVALID_TOKEN' };
    if (t.confirmed_at) return { status: 'ALREADY_CONFIRMED' };
    if (t.expires_at.getTime() < Date.now()) return { status: 'EXPIRED_TOKEN' };
    const customer = await client.query<{ email: string | null; status: string; erased_at: Date | null }>(
      `SELECT email, status, erased_at FROM customers WHERE store_id = $1 AND customer_id = $2 FOR UPDATE`,
      [input.storeId, t.customer_id],
    );
    const c = customer.rows[0];
    if (!c || c.status !== 'active' || c.erased_at !== null) return { status: 'INVALID_TOKEN' };
    await client.query(
      `UPDATE customers SET email_verified_at = now(), updated_at = now() WHERE store_id = $1 AND customer_id = $2`,
      [input.storeId, t.customer_id],
    );
    // Explicit permission recorded (append-only history) on confirmation.
    const version = await client.query<{ version: number }>(
      `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted, version)
       VALUES ($1,$2,'marketing_email',true,1)
       ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted = true, version = marketing_permissions.version + 1, updated_at = now()
       RETURNING version`,
      [input.storeId, t.customer_id],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,'marketing.optin_confirmed','customer',$3,$4)`,
      [input.storeId, 'visitor', t.customer_id, JSON.stringify({ purpose: 'marketing_email', version: version.rows[0]?.version ?? 1 })],
    );
    await client.query(`UPDATE marketing_optin_tokens SET confirmed_at = now() WHERE store_id = $1 AND token_hash = $2`, [input.storeId, tokenHash]);
    return { status: 'CONFIRMED' };
  });
}
