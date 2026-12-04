import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  minimizedWebhookPayloadSchema,
  minimizeShopifyWebhookPayload,
  PRIVACY_WEBHOOK_TOPICS,
  shopifyWebhookTopicSchema,
  type MinimizedWebhookPayload,
  type ShopifyWebhookTopic,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import type { StorefrontBinding } from '../commerce/store-config.js';
import { verifyShopifyWebhook } from '../commerce/webhook.js';
import { disconnectShopify, resolveShopifyStoreByDomain } from '../commerce/integration-config.js';
import { resolveShopifyWebhookSecret, sha256Hex } from './config.js';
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
/**
 * Processing lease. Must exceed the `webhook_reconciliation` execution
 * timeout (2m) so a live run is never preempted; an interrupted worker's
 * lease expires and the row becomes reclaimable by the recovery sweep.
 */
export const WEBHOOK_LEASE_MS = 5 * 60 * 1000;
export const SHOPIFY_WEBHOOK_PROVIDER = 'shopify';

export type WebhookIngestResult =
  | { status: 'ACCEPTED' | 'DUPLICATE'; storeId: string; inboxId: string; topic: ShopifyWebhookTopic; privacy: boolean }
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
  request: {
    rawBody: Buffer | null | undefined;
    headers: Record<string, string | string[] | undefined>;
    /** Store the subscription was registered for (per-store endpoint). */
    storeId?: string | null;
  },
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
  const secret = resolveShopifyWebhookSecret(binding, env);
  if (!secret) return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
  // The shop identity must resolve to exactly one store: the store carried by
  // the per-store endpoint, a static operator binding, or the installed shop.
  let storeId: string | null = null;
  if (request.storeId) {
    const parsed = z.uuid().safeParse(request.storeId);
    if (!parsed.success) return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
    storeId = parsed.data;
  } else if (binding) {
    storeId = binding.storeId;
  } else {
    const installed = await resolveShopifyStoreByDomain(pool, h.shopDomain);
    storeId = installed?.storeId ?? null;
  }
  if (!storeId) return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
  const installation = await scopedStoreTransaction(pool, storeId, async (client) =>
    (
      await client.query<{ domain: string | null; shop_id: string | null }>(
        `SELECT configuration->>'domain' AS domain, configuration->>'shopId' AS shop_id
           FROM commerce_integrations WHERE store_id=$1 AND provider='shopify' AND enabled`,
        [storeId],
      )
    ).rows[0] ?? { domain: null, shop_id: null },
  );
  if (installation.domain && installation.domain !== h.shopDomain) {
    return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
  }
  if (request.storeId && !installation.domain) {
    return { status: 'REJECTED', httpStatus: 401, reason: 'UNKNOWN_SHOP' };
  }
  if (!verifyShopifyWebhook(raw, h.hmac, secret)) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_SIGNATURE' };
  const topic = shopifyWebhookTopicSchema.safeParse(h.topic);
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
    const expectedShopId = binding?.customerAccount?.shopId ?? installation.shop_id;
    if (expectedShopId && String(shop.data.shop_id) !== expectedShopId) {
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
  | { status: 'DEAD_LETTER' | 'REJECTED'; outcome: string; affectedCustomerIds: [] }
  /** Another worker reclaimed the expired lease; this run's result is discarded (fenced). */
  | { status: 'LEASE_LOST'; outcome: string; affectedCustomerIds: [] };

class NonRetryable extends Error {}
class LeaseLost extends Error {}

/** Rows claimable now: due received/failed rows, or processing rows whose lease expired (interrupted worker). */
function claimableSql(maxAttempts: string, now: string): string {
  return `attempts < ${maxAttempts} AND (
  (status IN ('received','failed') AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}))
  OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= ${now})))`;
}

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
    const r = await client.query<{ event_type: string; payload: string; attempts: number; lease_token: string }>(
      `UPDATE webhook_inbox SET status='processing', attempts=attempts+1, next_attempt_at=NULL,
         lease_token=gen_random_uuid(), lease_expires_at=$6
       WHERE store_id=$1 AND inbox_id=$2 AND provider=$3 AND ${claimableSql('$4', '$5')}
       RETURNING event_type, payload, attempts, lease_token`,
      [storeId, inboxId, SHOPIFY_WEBHOOK_PROVIDER, MAX_WEBHOOK_ATTEMPTS, now, new Date(now.getTime() + WEBHOOK_LEASE_MS)],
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
  const leaseToken = claimed.lease_token;
  const lost = (): WebhookProcessOutcome => ({ status: 'LEASE_LOST', outcome: 'LEASE_LOST', affectedCustomerIds: [] });
  /** Fencing: projection writes commit only while this run still holds the lease (row lock until commit). */
  const fence = async (client: PoolClient) => {
    const held = await client.query(
      `SELECT 1 FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2 AND status='processing' AND lease_token=$3 FOR UPDATE`,
      [storeId, inboxId, leaseToken],
    );
    if (!held.rowCount) throw new LeaseLost('LEASE_LOST');
  };
  const finish = async (status: 'processed' | 'failed', outcome: string, lastError: string | null, nextAttemptAt: Date | null, terminal = false) =>
    scopedStoreTransaction(pool, storeId, async (client) => {
      // Terminal failures are parked (attempts = max) so sweeps never re-run them.
      const r = await client.query(
        `UPDATE webhook_inbox SET status=$3::webhook_status, outcome=$4, last_error=$5, next_attempt_at=$6,
           attempts=CASE WHEN $7 THEN GREATEST(attempts, $8) ELSE attempts END,
           processed_at=CASE WHEN $3='processed' THEN now() ELSE processed_at END,
           lease_token=NULL, lease_expires_at=NULL
         WHERE store_id=$1 AND inbox_id=$2 AND status='processing' AND lease_token=$9`,
        [storeId, inboxId, status, outcome.slice(0, 120), lastError?.slice(0, 200) ?? null, nextAttemptAt, terminal, MAX_WEBHOOK_ATTEMPTS, leaseToken],
      );
      return (r.rowCount ?? 0) > 0;
    });
  try {
    const payload = minimizedWebhookPayloadSchema.safeParse(JSON.parse(claimed.payload));
    if (!payload.success) throw new NonRetryable('INVALID_STORED_PAYLOAD');
    const result = await applyMinimizedEvent(pool, storeId, inboxId, payload.data, deps, now, fence);
    if (!(await finish('processed', result.outcome, null, null))) return lost();
    return { status: 'PROCESSED', outcome: result.outcome, affectedCustomerIds: result.affected };
  } catch (error) {
    if (error instanceof LeaseLost) return lost();
    const code =
      error instanceof AdminApiError ? `ADMIN_${error.code}` : error instanceof NonRetryable ? error.message : error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN';
    // Only codes are persisted (no payloads, tokens or PII in logs).
    const safeCode = /^[A-Z0-9_:]{1,80}$/.test(code) ? code : 'PROCESSING_ERROR';
    const retryable = error instanceof AdminApiError ? error.retryable : !(error instanceof NonRetryable);
    if (!retryable) {
      if (!(await finish('failed', `REJECTED:${safeCode}`, safeCode, null, true))) return lost();
      return { status: 'REJECTED', outcome: safeCode, affectedCustomerIds: [] };
    }
    if (claimed.attempts >= MAX_WEBHOOK_ATTEMPTS) {
      if (!(await finish('failed', 'DEAD_LETTER', safeCode, null, true))) return lost();
      return { status: 'DEAD_LETTER', outcome: safeCode, affectedCustomerIds: [] };
    }
    if (!(await finish('failed', 'RETRY_SCHEDULED', safeCode, new Date(now.getTime() + backoffMs(claimed.attempts))))) return lost();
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
  fence: (client: PoolClient) => Promise<void>,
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
        await fence(client);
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
        await fence(client);
        if (await isShopRedacted(client, storeId)) return { outcome: 'SKIPPED_SHOP_REDACTED', affected: [] };
        const r = await projectCustomerSnapshot(client, storeId, snapshot, event.customerGid, event.deleted);
        return { outcome: `CUSTOMER_${r}`, affected: [] };
      });
    }
    case 'DATA_REQUEST': {
      return scopedStoreTransaction(pool, storeId, async (client) => {
        await fence(client);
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
      const req = await scopedStoreTransaction(pool, storeId, async (client) => {
        await fence(client);
        return createPrivacyRequestTx(client, {
          storeId, type: 'erasure', origin: 'SHOPIFY_WEBHOOK', shopifyCustomerGid: event.customerGid,
          dedupeKey: `shopify:customers_redact:${sha256Hex(event.customerGid)}`, detail: `inbox:${inboxId}`,
        });
      });
      const result = await executeErasureRequest(pool, storeId, req.requestId, deps.caches, {
        orderGids: event.orderGids, shopifyCustomerGid: event.customerGid,
      });
      return { outcome: `ERASURE_${result.status.toUpperCase()}`, affected: [] };
    }
    case 'SHOP_REDACT': {
      const req = await scopedStoreTransaction(pool, storeId, async (client) => {
        await fence(client);
        return createPrivacyRequestTx(client, {
          storeId, type: 'erasure', origin: 'SHOPIFY_WEBHOOK', subjectScope: 'SHOP',
          dedupeKey: `shopify:shop_redact:${event.shopId}`, detail: `inbox:${inboxId}`,
        });
      });
      const result = await executeErasureRequest(pool, storeId, req.requestId, deps.caches);
      return { outcome: `SHOP_ERASURE_${result.status.toUpperCase()}`, affected: [] };
    }
    case 'CATALOG': {
      // The webhook is only a trigger: the worker re-reads the catalog from
      // the Admin API and refreshes the projection.
      return { outcome: 'CATALOG_SYNC_REQUESTED', affected: [] };
    }
    case 'APP_UNINSTALLED': {
      // The merchant removed the app: the local credentials are revoked.
      // Catalog and customer projections are deliberately kept.
      await disconnectShopify(pool, storeId);
      return { outcome: 'APP_UNINSTALLED_REVOKED', affected: [] };
    }
  }
}

/**
 * Due inbox events for reconciliation sweeps (bounded): never-dispatched or
 * retry-due rows plus rows stranded in `processing` by an interrupted worker
 * (expired lease).
 */
export async function listDueWebhookEvents(pool: Pool, storeId: string, limit = 50, now: Date = new Date()): Promise<string[]> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ inbox_id: string }>(
      `SELECT inbox_id FROM webhook_inbox WHERE store_id=$1 AND provider=$2 AND ${claimableSql('$3', '$4')}
       ORDER BY received_at LIMIT $5`,
      [storeId, SHOPIFY_WEBHOOK_PROVIDER, MAX_WEBHOOK_ATTEMPTS, now, Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => x.inbox_id);
  });
}

/**
 * Park rows whose lease expired after the final allowed attempt: they can no
 * longer be claimed, so they become an explicit dead letter instead of
 * staying invisible in `processing`.
 */
export async function deadLetterExhaustedWebhookLeases(pool: Pool, storeId: string, now: Date = new Date()): Promise<number> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query(
      `UPDATE webhook_inbox SET status='failed', outcome='DEAD_LETTER', last_error='LEASE_EXPIRED_AFTER_MAX_ATTEMPTS',
         next_attempt_at=NULL, lease_token=NULL, lease_expires_at=NULL
       WHERE store_id=$1 AND provider=$2 AND status='processing' AND attempts >= $3
         AND (lease_expires_at IS NULL OR lease_expires_at <= $4)`,
      [storeId, SHOPIFY_WEBHOOK_PROVIDER, MAX_WEBHOOK_ATTEMPTS, now],
    );
    return r.rowCount ?? 0;
  });
}
