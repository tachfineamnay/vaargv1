import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { AppError } from '@vaarg/shared';
import { z } from 'zod';
import { scopedStoreTransaction } from '../commerce/scope.js';

/**
 * FL07-FIX 07 — session-scoped anonymous consent.
 *
 * Anonymous visitors (no customer identity) still exercise analytics and
 * personalization. Their consent is recorded as append-only evidence keyed
 * by the anonymous visitor session — NEVER a synthetic customer identity.
 * The effective projection is upserted in the same transaction, and
 * withdrawal atomically tombstones personalization for that session.
 *
 * All statements are parameterized and run inside a store-scoped
 * transaction (RLS enforced). Fails closed on unknown session/purpose.
 */

export const anonymousConsentPurposeSchema = z.enum(['analytics', 'personalization']);
export const anonymousConsentSourceSchema = z.enum([
  'user_action',
  'merchant_policy',
  'legal_basis',
]);
export type AnonymousConsentPurpose = z.infer<typeof anonymousConsentPurposeSchema>;
export type AnonymousConsentSource = z.infer<typeof anonymousConsentSourceSchema>;

export interface AnonymousConsentState {
  analytics: boolean | null;
  personalization: boolean | null;
}

/**
 * Record an anonymous consent decision (append-only) and update the
 * effective projection in ONE store-scoped transaction.
 */
export async function recordAnonymousConsent(
  pool: Pool,
  params: {
    storeId: string;
    sessionId: string;
    purpose: AnonymousConsentPurpose;
    granted: boolean;
    source: AnonymousConsentSource;
    note?: string;
    expiresAt: Date;
  },
): Promise<void> {
  const purpose = anonymousConsentPurposeSchema.parse(params.purpose);
  const source = anonymousConsentSourceSchema.parse(params.source);

  await scopedStoreTransaction(pool, params.storeId, async (client) => {
    const session = await client.query<{ customer_id: string | null }>(
      `SELECT customer_id FROM visitor_sessions
        WHERE store_id=$1 AND session_id=$2 AND status='active'
          AND expires_at>clock_timestamp() FOR UPDATE`,
      [params.storeId, params.sessionId],
    );
    if (!session.rows[0] || session.rows[0].customer_id) {
      throw AppError.unauthorized('Active anonymous visitor session required');
    }

    const previous = purpose === 'personalization'
      ? await readAnonymousConsentState(client, params.storeId, params.sessionId)
      : null;
    const projection = await client.query<{ version: number }>(
      `INSERT INTO anonymous_consent_projections
         (store_id, session_id, purpose, granted, version, expires_at)
       VALUES ($1,$2,$3,$4,1,$5)
       ON CONFLICT (store_id,session_id,purpose) DO UPDATE SET
         granted=EXCLUDED.granted, expires_at=EXCLUDED.expires_at, updated_at=now(),
         version=anonymous_consent_projections.version+1
       RETURNING version`,
      [params.storeId, params.sessionId, purpose, params.granted, params.expiresAt],
    );
    await client.query(
      `INSERT INTO anonymous_consent_records
         (store_id, record_id, session_id, purpose, granted, source, note, version, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [params.storeId, randomUUID(), params.sessionId, purpose, params.granted, source,
        params.note?.slice(0, 400) ?? null, projection.rows[0]!.version, params.expiresAt],
    );

    if (purpose === 'personalization' && (!params.granted || !previous?.personalization)) {
      // Atomic personalization tombstone for the anonymous session: expire
      // its experience revision so stale version-zero work cannot survive.
      await client.query(
        `UPDATE experience_revisions
            SET state = state || '{"intentSignals":[],"recentlyViewed":[]}'::jsonb,
                context_version = context_version + 1,
                updated_at = now(),
                expires_at = least(expires_at, now() + interval '7 days')
          WHERE store_id = $1 AND session_id = $2`,
        [params.storeId, params.sessionId],
      );
      await client.query(
        `DELETE FROM intent_signals WHERE store_id = $1 AND session_id = $2`,
        [params.storeId, params.sessionId],
      );
      await client.query(
        `UPDATE interaction_events
            SET payload = '{}'::jsonb, personalization_allowed = false
          WHERE store_id = $1 AND session_id = $2 AND personalization_allowed = true`,
        [params.storeId, params.sessionId],
      );
      await client.query(
        `DELETE FROM recommendation_runs
          WHERE store_id = $1 AND session_id = $2 AND consent_limited = false`,
        [params.storeId, params.sessionId],
      );
    }
  });
}

export async function readAnonymousConsentState(
  client: PoolClient,
  storeId: string,
  sessionId: string,
): Promise<AnonymousConsentState> {
  const { rows } = await client.query<{ purpose: AnonymousConsentPurpose; granted: boolean }>(
    `SELECT p.purpose, p.granted FROM anonymous_consent_projections p
       JOIN visitor_sessions s ON s.store_id=p.store_id AND s.session_id=p.session_id
      WHERE p.store_id=$1 AND p.session_id=$2 AND p.expires_at>clock_timestamp()
        AND s.customer_id IS NULL AND s.status='active' AND s.expires_at>clock_timestamp()`,
    [storeId, sessionId],
  );
  const state: AnonymousConsentState = { analytics: null, personalization: null };
  for (const decision of rows) state[decision.purpose] = decision.granted;
  return state;
}

export async function getAnonymousConsentState(
  pool: Pool,
  params: { storeId: string; sessionId: string },
): Promise<AnonymousConsentState> {
  return scopedStoreTransaction(pool, params.storeId, (client) =>
    readAnonymousConsentState(client, params.storeId, params.sessionId),
  );
}

/** Full append-only anonymous consent history for a session. */
export async function getAnonymousConsentHistory(
  pool: Pool,
  params: { storeId: string; sessionId: string },
) {
  return scopedStoreTransaction(pool, params.storeId, async (client) => {
    const { rows } = await client.query<{
      record_id: string;
      purpose: AnonymousConsentPurpose;
      granted: boolean;
      source: AnonymousConsentSource;
      note: string | null;
      version: number;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT record_id, purpose, granted, source, note, version, expires_at, created_at
         FROM anonymous_consent_records
        WHERE store_id = $1 AND session_id = $2
        ORDER BY created_at, record_id`,
      [params.storeId, params.sessionId],
    );
    return rows;
  });
}
