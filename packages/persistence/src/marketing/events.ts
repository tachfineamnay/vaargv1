import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { providerEventTypeSchema, type ProviderEventType } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { marketingEmailHash } from './config.js';

/**
 * FL11 authenticated provider delivery events (Resend webhooks, Svix-signed).
 * The raw body is verified by the API controller BEFORE this module runs;
 * here the event is persisted minimized BEFORE acknowledgement (fail the ACK
 * on storage failure so the provider retries), deduplicated per svix message
 * id and reconciled out-of-order into the recipient ledger.
 *
 * Hard bounces and complaints create suppression evidence that blocks all
 * subsequent marketing sends. No revenue attribution is ever inferred from
 * delivery or engagement events.
 */

export const providerEventPayloadSchema = z.object({
  type: providerEventTypeSchema,
  created_at: z.string().max(60).optional(),
  data: z.object({
    email_id: z.string().max(200).optional(),
    from: z.string().max(320).optional(),
    to: z.array(z.string().max(320)).max(10).optional(),
    bounce: z.object({ message: z.string().max(500).optional() }).optional(),
  }).passthrough().optional(),
});
export type ProviderEventPayload = z.infer<typeof providerEventPayloadSchema>;

export interface IngestResult {
  status: 'PROCESSED' | 'DUPLICATE' | 'UNMATCHED';
  eventId: string;
  eventType: ProviderEventType;
}

/** Persists the minimized event BEFORE acknowledgement; dedupes on svix id. */
export async function ingestProviderEvent(
  pool: Pool,
  input: { storeId: string; provider: 'resend' | 'simulated'; svixId: string; payload: ProviderEventPayload; rawPayload: Record<string, unknown> },
): Promise<IngestResult> {
  const eventType = providerEventTypeSchema.parse(input.payload.type);
  const providerMessageId = input.payload.data?.email_id ?? '';
  if (!providerMessageId) {
    // No message reference: keep a minimized unmatched record for audit.
    return scopedStoreTransaction(pool, input.storeId, async (client) => {
      const inserted = await client.query<{ event_id: string }>(
        `INSERT INTO email_provider_events (store_id, provider, svix_id, event_type, provider_message_id, payload, ingest_status)
         VALUES ($1,$2,$3,$4,'', $5::jsonb, 'UNMATCHED')
         ON CONFLICT (store_id, provider, svix_id) DO UPDATE SET received_at = email_provider_events.received_at
         RETURNING event_id`,
        [input.storeId, input.provider, input.svixId, eventType, JSON.stringify(minimize(input.rawPayload))],
      );
      return { status: 'UNMATCHED', eventId: inserted.rows[0]!.event_id, eventType };
    });
  }
  return scopedStoreTransaction(pool, input.storeId, async (client) => {
    const inserted = await client.query<{ event_id: string; was_insert: boolean }>(
      `INSERT INTO email_provider_events (store_id, provider, svix_id, event_type, provider_message_id, payload, ingest_status)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,'PENDING')
       ON CONFLICT (store_id, provider, svix_id) DO UPDATE SET received_at = email_provider_events.received_at
       RETURNING event_id, (xmax = 0) AS was_insert`,
      [input.storeId, input.provider, input.svixId, eventType, providerMessageId, JSON.stringify(minimize(input.rawPayload))],
    );
    const row = inserted.rows[0]!;
    if (!row.was_insert) {
      return { status: 'DUPLICATE', eventId: row.event_id, eventType };
    }
    const matched = await reconcileEventTx(client, input.storeId, providerMessageId, eventType, input.payload);
    await client.query(`UPDATE email_provider_events SET ingest_status = $3, matched_campaign_id = $4, processed_at = now() WHERE store_id = $1 AND event_id = $2`, [input.storeId, row.event_id, matched.campaignId ? 'PROCESSED' : 'UNMATCHED', matched.campaignId]);
    return { status: matched.campaignId ? 'PROCESSED' : 'UNMATCHED', eventId: row.event_id, eventType };
  });
}

/** Never retain addresses or raw content: ids, hashes and short codes only. */
function minimize(raw: Record<string, unknown>): Record<string, unknown> {
  const data = (raw.data as Record<string, unknown> | undefined) ?? {};
  const bounceMessage = typeof (data.bounce as { message?: string } | undefined)?.message === 'string' ? (data.bounce as { message: string }).message.slice(0, 200) : undefined;
  return {
    type: raw.type,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : undefined,
    email_id: typeof data.email_id === 'string' ? data.email_id : undefined,
    bounceMessage,
  };
}

interface MatchedResult { campaignId: string | null }

/**
 * Out-of-order safe reconciliation: only forward transitions apply
 * (ACCEPTED → DELIVERED; any → FAILED for bounce/complaint with suppression).
 */
async function reconcileEventTx(client: PoolClient, storeId: string, providerMessageId: string, eventType: ProviderEventType, payload: ProviderEventPayload): Promise<MatchedResult> {
  const recipients = await client.query<{ campaign_id: string; customer_id: string; revision: number; state: string; email: string | null; email_hash: string | null }>(
    `SELECT r.campaign_id, r.customer_id, r.revision, r.state, c.email, encode(sha256(('x' || c.email)::bytea), 'hex') AS email_hash
     FROM campaign_recipients r JOIN customers c ON c.store_id = r.store_id AND c.customer_id = r.customer_id
     WHERE r.store_id = $1 AND r.provider_message_id = $2`,
    [storeId, providerMessageId],
  );
  if (recipients.rowCount === 0) return { campaignId: null };
  const recipient = recipients.rows[0]!;
  const forward =
    (eventType === 'email.delivered' && ['EXECUTING', 'ACCEPTED', 'UNKNOWN'].includes(recipient.state)) ||
    (eventType === 'email.sent' && recipient.state === 'UNKNOWN') ||
    ((eventType === 'email.bounced' || eventType === 'email.complained' || eventType === 'email.failed') && !['FAILED', 'SUPPRESSED'].includes(recipient.state));
  if (forward) {
    if (eventType === 'email.delivered') {
      await client.query(
        `UPDATE campaign_recipients SET state = 'DELIVERED', delivered_at = now(), last_state_at = now()
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 AND state IN ('EXECUTING','ACCEPTED','UNKNOWN')`,
        [storeId, recipient.campaign_id, recipient.revision, recipient.customer_id],
      );
    } else if (eventType === 'email.bounced' || eventType === 'email.complained' || eventType === 'email.failed') {
      const reason = eventType === 'email.complained' ? 'COMPLAINT' : 'HARD_BOUNCE';
      await client.query(
        `UPDATE campaign_recipients SET state = 'FAILED', suppression_reason = $3, last_state_at = now()
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $4 AND customer_id = $5`,
        [storeId, recipient.campaign_id, reason, recipient.revision, recipient.customer_id],
      );
      if (recipient.email) {
        await client.query(
          `INSERT INTO campaign_suppressions (store_id, email_hash, reason, source, note)
           VALUES ($1,$2,$3,'WEBHOOK',$4) ON CONFLICT (store_id, email_hash) DO NOTHING`,
          [storeId, marketingEmailHash(storeId, recipient.email), reason, payload.data?.bounce?.message ?? null],
        );
      }
    }
  }
  return { campaignId: recipient.campaign_id };
}
