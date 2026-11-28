import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  minimizedWebhookPayloadSchema,
  minimizeShopifyWebhookPayload,
  PRIVACY_WEBHOOK_TOPICS,
  shopifyCdpWebhookTopicSchema,
  type MinimizedWebhookPayload,
  type ShopifyCdpWebhookTopic,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import type { StorefrontBinding } from '../commerce/store-config.js';
import { verifyShopifyWebhook } from '../commerce/webhook.js';
import { resolveWebhookSecret, sha256Hex } from './config.js';
import { AdminApiError, type ShopifyAdminReadPort } from './admin-api.js';
import { isShopRedacted, projectCustomerSnapshot, projectProviderOrder, recomputeCustomerMetrics } from './cdp.js';
import { buildCustomerDataExportTx, createPrivacyRequestTx, executeErasureRequest, type ErasureCaches } from './privacy.js';

/**
 * FL09 durable Shopify webhook pipeline (reuses `webhook_inbox`).
 *
 * Ingestion (HTTP thread, must ack fast):
 *   raw-body size check → HMAC-SHA256 over the untouched bytes (constant-time)
 *   → shop identity validation (header domain bound to exactly one store;
 *   payload shop_domain/shop_id must match) → strict per-topic validation →
 *   PII minimization → durable inbox insert (dedup on X-Shopify-Webhook-Id)
 *   → only then 200.
 *
 * Processing (Hatchet `webhook_reconciliation`): claim with bounded attempts
 * and backoff, authoritative Admin API read (webhook bodies are never the
 * source of truth), out-of-order safe projection, tombstone checks, privacy
 * workflows, redacted error codes only.
 */

export const MAX_WEBHOOK_BODY_BYTES = 1_000_000;
export const MAX_WEBHOOK_ATTEMPTS = 5;
export const SHOPIFY_WEBHOOK_PROVIDER = 'shopify';

export type WebhookIngestResult =
  | { status: 'ACCEPTED' | 'DUPLICATE'; storeId: string; inboxId: string; topic: ShopifyCdpWebhookTopic; privacy: boolean }
  | { status: 'IGNORED'; reason: 'UNSUPPORTED_TOPIC' }
  | { status: 'REJECTED'; httpStatus: 400 | 401 | 413; reason: string };

const headerSchema = z.object({
  topic: z.string().min(1).max(120),
  hmac: z.string().min(1).max(200),
  shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
  webhookId: z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/),
  apiVersion: z.string().regex(/^\d{4}-\d{2}$|^unstable$/).optional(),
  triggeredAt: z.string().max(40).optional(),
  eventId: z.string().max(200).optional(),
});

function header(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function findBindingForShopDomain(bindings: readonly StorefrontBinding[], shopDomain: string): StorefrontBinding | null {
  // parseStorefrontBindings guarantees one store per Shopify domain.
  return bindings.find((b) => b.shopifyDomain === shopDomain) ?? null;
}

export async function ingestShopifyWebhook(
  pool: Pool,
  bindings: readonly StorefrontBinding[],
  request: { rawBody: Buffer | null | undefined; headers: Record<string, string | string[] | undefined> },
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebhookIngestResult> {
  const raw = request.rawBody;
  if (!raw || raw.length === 0) return { status: 'REJECTED', httpStatus: 400, reason: 'EMPTY_BODY' };
  if (raw.length > MAX_WEBHOOK_BODY_BYTES) return { status: 'REJECTED', httpStatus: 413, reason: 'BODY_TOO_LARGE' };
  const parsedHeaders = headerSchema.safeParse({
    topic: header(request.headers, 'x-shopify-topic'),
    hmac: header(request.headers, 'x-shopify-hmac-sha256'),
    shopDomain: header(request.headers, 'x-shopify-shop-domain')?.toLowerCase(),
    webhookId: header(request.headers, 'x-shopify-webhook-id'),
    apiVersion: header(request.headers, 'x-shopify-api-version'),
    triggeredAt: header(request.headers, 'x-shopify-triggered-at'),
    eventId: header(request.headers, 'x-shopify-event-id'),
  });
  // Missing/invalid signature headers are authentication failures (401).
  if (!parsedHeaders.success) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_HEADERS' };
  const h = parsedHeaders.data;
  const binding = findBindingForShopDomain(bindings, h.shopDomain);
  const secret = binding ? resolveWebhookSecret(binding, env) : null;
  if (!binding || !secret) return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
  if (!verifyShopifyWebhook(raw, h.hmac, secret)) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_SIGNATURE' };
  const topic = shopifyCdpWebhookTopicSchema.safeParse(h.topic);
  if (!topic.success) return { status: 'IGNORED', reason: 'UNSUPPORTED_TOPIC' };
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_JSON' };
  }
  const privacy = PRIVACY_WEBHOOK_TOPICS.includes(topic.data);
  if (privacy) {
    const shop = z.object({ shop_domain: z.string(), shop_id: z.union([z.number(), z.string()]) }).safeParse(body);
    if (!shop.success || shop.data.shop_domain.toLowerCase() !== h.shopDomain) {
      return { status: 'REJECTED', httpStatus: 400, reason: 'SHOP_IDENTITY_MISMATCH' };
    }
    if (binding.customerAccount && String(shop.data.shop_id) !== binding.customerAccount.shopId) {
      return { status: 'REJECTED', httpStatus: 400, reason: 'SHOP_IDENTITY_MISMATCH' };
    }
  }
  let minimized: MinimizedWebhookPayload;
  try {
    minimized = minimizeShopifyWebhookPayload(topic.data, body);
  } catch {
    return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_PAYLOAD' };
  }
  const triggeredAt = h.triggeredAt && !Number.isNaN(Date.parse(h.triggeredAt)) ? new Date(h.triggeredAt) : null;
  const storeId = binding.storeId;
  const stored = await scopedStoreTransaction(pool, storeId, async (client) => {
    const inserted = await client.query<{ inbox_id: string }>(
      `INSERT INTO webhook_inbox (store_id, provider, provider_event_id, event_type, payload, status, attempts, shop_domain, api_version,
         provider_event_group_id, provider_triggered_at, body_sha256, next_attempt_at)
       VALUES ($1,$2,$3,$4,$5,'received',0,$6,$7,$8,$9,$10,now())
       ON CONFLICT (store_id, provider, provider_event_id) DO NOTHING RETURNING inbox_id`,
      [storeId, SHOPIFY_WEBHOOK_PROVIDER, h.webhookId, topic.data, JSON.stringify(minimized), h.shopDomain, h.apiVersion ?? null,
        h.eventId ?? null, triggeredAt, createHash('sha256').update(raw).digest('hex')],
    );
    if (inserted.rows[0]) return { inboxId: inserted.rows[0].inbox_id, duplicate: false };
    const existing = await client.query<{ inbox_id: string }>(
      `SELECT inbox_id FROM webhook_inbox WHERE store_id=$1 AND provider=$2 AND provider_event_id=$3`,
      [storeId, SHOPIFY_WEBHOOK_PROVIDER, h.webhookId],
    );
    return { inboxId: existing.rows[0]!.inbox_id, duplicate: true };
  });
  return { status: stored.duplicate ? 'DUPLICATE' : 'ACCEPTED', storeId, inboxId: stored.inboxId, topic: topic.data, privacy };
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

export interface WebhookProcessingDeps {
  admin: ShopifyAdminReadPort | null;
  caches: ErasureCaches;
  now?: () => Date;
}

export type WebhookProcessOutcome =
  | { status: 'PROCESSED'; outcome: string; affectedCustomerIds: string[] }
  | { status: 'ALREADY_DONE' | 'NOT_DUE'; outcome: string | null; affectedCustomerIds: [] }
  | { status: 'RETRY_SCHEDULED'; outcome: string; attempts: number; affectedCustomerIds: [] }
  | { status: 'DEAD_LETTER' | 'REJECTED'; outcome: string; affectedCustomerIds: [] };

class NonRetryable extends Error {}

function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 60 * 60 * 1000);
}

/** Process one inbox event. Safe under concurrent/duplicate Hatchet deliveries. */
export async function processWebhookInboxEvent(
  pool: Pool,
  storeId: string,
  inboxId: string,
  deps: WebhookProcessingDeps,
): Promise<WebhookProcessOutcome> {
  const now = deps.now?.() ?? new Date();
  const claimed = await scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ event_type: string; payload: string; attempts: number }>(
      `UPDATE webhook_inbox SET status='processing', attempts=attempts+1, next_attempt_at=NULL
       WHERE store_id=$1 AND inbox_id=$2 AND provider=$3 AND status IN ('received','failed') AND attempts < $4
         AND (next_attempt_at IS NULL OR next_attempt_at <= $5)
       RETURNING event_type, payload, attempts`,
      [storeId, inboxId, SHOPIFY_WEBHOOK_PROVIDER, MAX_WEBHOOK_ATTEMPTS, now],
    );
    if (r.rows[0]) return { claimed: true as const, ...r.rows[0] };
    const current = await client.query<{ status: string; outcome: string | null }>(
      `SELECT status::text, outcome FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2`,
      [storeId, inboxId],
    );
    return { claimed: false as const, status: current.rows[0]?.status ?? 'missing', outcome: current.rows[0]?.outcome ?? null };
  });
  if (!claimed.claimed) {
    if (claimed.status === 'processed' || claimed.status === 'duplicate' || claimed.status === 'missing') {
      return { status: 'ALREADY_DONE', outcome: claimed.outcome, affectedCustomerIds: [] };
    }
    return { status: 'NOT_DUE', outcome: claimed.outcome, affectedCustomerIds: [] };
  }
  const finish = async (status: 'processed' | 'failed', outcome: string, lastError: string | null, nextAttemptAt: Date | null, terminal = false) => {
    await scopedStoreTransaction(pool, storeId, async (client) => {
      // Terminal failures are parked (attempts = max) so sweeps never re-run them.
      await client.query(
        `UPDATE webhook_inbox SET status=$3::webhook_status, outcome=$4, last_error=$5, next_attempt_at=$6,
           attempts=CASE WHEN $7 THEN GREATEST(attempts, $8) ELSE attempts END,
           processed_at=CASE WHEN $3='processed' THEN now() ELSE processed_at END
         WHERE store_id=$1 AND inbox_id=$2`,
        [storeId, inboxId, status, outcome.slice(0, 120), lastError?.slice(0, 200) ?? null, nextAttemptAt, terminal, MAX_WEBHOOK_ATTEMPTS],
      );
    });
  };
  try {
    const payload = minimizedWebhookPayloadSchema.safeParse(JSON.parse(claimed.payload));
    if (!payload.success) throw new NonRetryable('INVALID_STORED_PAYLOAD');
    const result = await applyMinimizedEvent(pool, storeId, inboxId, payload.data, deps, now);
    await finish('processed', result.outcome, null, null);
    return { status: 'PROCESSED', outcome: result.outcome, affectedCustomerIds: result.affected };
  } catch (error) {
    const code =
      error instanceof AdminApiError ? `ADMIN_${error.code}` : error instanceof NonRetryable ? error.message : error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN';
    // Only codes are persisted (no payloads, tokens or PII in logs).
    const safeCode = /^[A-Z0-9_:]{1,80}$/.test(code) ? code : 'PROCESSING_ERROR';
    const retryable = error instanceof AdminApiError ? error.retryable : !(error instanceof NonRetryable);
    if (!retryable) {
      await finish('failed', `REJECTED:${safeCode}`, safeCode, null, true);
      return { status: 'REJECTED', outcome: safeCode, affectedCustomerIds: [] };
    }
    if (claimed.attempts >= MAX_WEBHOOK_ATTEMPTS) {
      await finish('failed', 'DEAD_LETTER', safeCode, null, true);
      return { status: 'DEAD_LETTER', outcome: safeCode, affectedCustomerIds: [] };
    }
    await finish('failed', 'RETRY_SCHEDULED', safeCode, new Date(now.getTime() + backoffMs(claimed.attempts)));
    return { status: 'RETRY_SCHEDULED', outcome: safeCode, attempts: claimed.attempts, affectedCustomerIds: [] };
  }
}

async function applyMinimizedEvent(
  pool: Pool,
  storeId: string,
  inboxId: string,
  event: MinimizedWebhookPayload,
  deps: WebhookProcessingDeps,
  now: Date,
): Promise<{ outcome: string; affected: string[] }> {
  switch (event.kind) {
    case 'ORDER':
    case 'REFUND': {
      if (!deps.admin) return { outcome: 'SKIPPED_ADMIN_NOT_CONFIGURED', affected: [] };
      const scopes = await deps.admin.readScopes();
      if (!scopes.ordersReadable) return { outcome: 'SKIPPED_LIMITED_SCOPE', affected: [] };
      // Authoritative provider read: the webhook body is only a trigger.
      const order = await deps.admin.readOrder(event.orderGid, scopes);
      if (!order) return { outcome: 'PROVIDER_ORDER_NOT_VISIBLE', affected: [] };
      return scopedStoreTransaction(pool, storeId, async (client) => {
        const projected = await projectProviderOrder(client, storeId, order, 'ADMIN_API');
        if (projected.status === 'SKIPPED_SHOP_REDACTED') return { outcome: 'SKIPPED_SHOP_REDACTED', affected: [] };
        if (projected.customerId) await recomputeCustomerMetrics(client, storeId, projected.customerId, now);
        return {
          outcome: projected.status === 'STALE' ? 'STALE_IGNORED' : projected.customerId ? 'PROJECTED_ASSOCIATED' : 'PROJECTED_UNASSOCIATED',
          affected: projected.customerId ? [projected.customerId] : [],
        };
      });
    }
    case 'CUSTOMER': {
      const snapshot = event.deleted || !deps.admin ? null : await deps.admin.readCustomer(event.customerGid);
      if (!event.deleted && !deps.admin) return { outcome: 'SKIPPED_ADMIN_NOT_CONFIGURED', affected: [] };
      return scopedStoreTransaction(pool, storeId, async (client) => {
        if (await isShopRedacted(client, storeId)) return { outcome: 'SKIPPED_SHOP_REDACTED', affected: [] };
        const r = await projectCustomerSnapshot(client, storeId, snapshot, event.customerGid, event.deleted);
        return { outcome: `CUSTOMER_${r}`, affected: [] };
      });
    }
    case 'DATA_REQUEST': {
      return scopedStoreTransaction(pool, storeId, async (client) => {
        const req = await createPrivacyRequestTx(client, {
          storeId, type: 'access', origin: 'SHOPIFY_WEBHOOK', shopifyCustomerGid: event.customerGid,
          dedupeKey: `shopify:data_request:${event.providerRequestId}`, detail: `inbox:${inboxId}`,
        });
        const c = await client.query<{ customer_id: string }>(`SELECT customer_id FROM privacy_requests WHERE store_id=$1 AND request_id=$2 AND customer_id IS NOT NULL`, [storeId, req.requestId]);
        if (c.rows[0]) {
          const bundle = await buildCustomerDataExportTx(client, storeId, c.rows[0].customer_id, now);
          await client.query(
            `INSERT INTO privacy_request_steps (store_id, request_id, step, status, affected, detail) VALUES ($1,$2,'EXPORT_BUILT','COMPLETED',$3,$4)
             ON CONFLICT (store_id, request_id, step) DO NOTHING`,
            [storeId, req.requestId, bundle.memory.length + bundle.orders.length, `sha256:${sha256Hex(JSON.stringify(bundle))}; delivered to merchant via FL10 hook`],
          );
        } else {
          await client.query(
            `INSERT INTO privacy_request_steps (store_id, request_id, step, status, affected, detail) VALUES ($1,$2,'SUBJECT_UNKNOWN','SKIPPED',0,'no VAARG data for subject')
             ON CONFLICT (store_id, request_id, step) DO NOTHING`,
            [storeId, req.requestId],
          );
        }
        return { outcome: req.created ? 'PRIVACY_ACCESS_RECORDED' : 'PRIVACY_ACCESS_DUPLICATE', affected: [] };
      });
    }
    case 'CUSTOMER_REDACT': {
      const req = await scopedStoreTransaction(pool, storeId, (client) =>
        createPrivacyRequestTx(client, {
          storeId, type: 'erasure', origin: 'SHOPIFY_WEBHOOK', shopifyCustomerGid: event.customerGid,
          dedupeKey: `shopify:customers_redact:${sha256Hex(event.customerGid)}`, detail: `inbox:${inboxId}`,
        }),
      );
      const result = await executeErasureRequest(pool, storeId, req.requestId, deps.caches, {
        orderGids: event.orderGids, shopifyCustomerGid: event.customerGid,
      });
      return { outcome: `ERASURE_${result.status.toUpperCase()}`, affected: [] };
    }
    case 'SHOP_REDACT': {
      const req = await scopedStoreTransaction(pool, storeId, (client) =>
        createPrivacyRequestTx(client, {
          storeId, type: 'erasure', origin: 'SHOPIFY_WEBHOOK', subjectScope: 'SHOP',
          dedupeKey: `shopify:shop_redact:${event.shopId}`, detail: `inbox:${inboxId}`,
        }),
      );
      const result = await executeErasureRequest(pool, storeId, req.requestId, deps.caches);
      return { outcome: `SHOP_ERASURE_${result.status.toUpperCase()}`, affected: [] };
    }
  }
}

/** Due inbox events for reconciliation sweeps (bounded). */
export async function listDueWebhookEvents(pool: Pool, storeId: string, limit = 50, now: Date = new Date()): Promise<string[]> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ inbox_id: string }>(
      `SELECT inbox_id FROM webhook_inbox WHERE store_id=$1 AND provider=$2 AND status IN ('received','failed') AND attempts < $3
         AND (next_attempt_at IS NULL OR next_attempt_at <= $4) ORDER BY received_at LIMIT $5`,
      [storeId, SHOPIFY_WEBHOOK_PROVIDER, MAX_WEBHOOK_ATTEMPTS, now, Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => x.inbox_id);
  });
}
