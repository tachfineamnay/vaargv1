import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { scopedStoreTransaction } from './scope.js';
import { verifyWooCommerceWebhook } from './webhook.js';
import { normalizeWooCommerceWebsite } from './woocommerce.js';
import type { CommerceCredentialVault } from './integration-config.js';

type Request = { rawBody: Buffer | null | undefined; headers: Record<string, string | string[] | undefined> };
type Result =
  | { status: 'ACCEPTED' | 'DUPLICATE'; storeId: string; inboxId: string }
  | { status: 'IGNORED' }
  | { status: 'REJECTED'; httpStatus: 400 | 401 | 413; reason: string };

function header(headers: Request['headers'], name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

const WOOWEBHOOK_TOPICS = [
  'product.created', 'product.updated', 'product.deleted', 'product.restored',
  'order.created', 'order.updated', 'order.deleted',
  'customer.created', 'customer.updated', 'customer.deleted',
  'refund.created', 'refund.updated',
] as const;

type WooWebhookTopic = typeof WOOWEBHOOK_TOPICS[number];

export async function ingestWooCommerceWebhook(pool: Pool, vault: CommerceCredentialVault, storeId: string, request: Request): Promise<Result> {
  if (!z.uuid().safeParse(storeId).success) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_STORE' };
  const raw = request.rawBody;
  if (!raw?.length) return { status: 'REJECTED', httpStatus: 400, reason: 'EMPTY_BODY' };
  if (raw.length > 1000000) return { status: 'REJECTED', httpStatus: 413, reason: 'BODY_TOO_LARGE' };
  const metadata = z.object({
    signature: z.string().min(1).max(200), source: z.string().max(2048),
    topic: z.string().max(120), webhookId: z.string().regex(/^[0-9]{1,20}$/),
    deliveryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  }).safeParse({
    signature: header(request.headers, 'x-wc-webhook-signature'), source: header(request.headers, 'x-wc-webhook-source'),
    topic: header(request.headers, 'x-wc-webhook-topic'), webhookId: header(request.headers, 'x-wc-webhook-id'),
    deliveryId: header(request.headers, 'x-wc-webhook-delivery-id'),
  });
  if (!metadata.success) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_HEADERS' };
  const h = metadata.data;
  return scopedStoreTransaction(pool, storeId, async client => {
    const integration = (await client.query<{ configuration: unknown }>("SELECT configuration FROM commerce_integrations WHERE store_id=$1 AND provider='woocommerce' AND enabled FOR SHARE", [storeId])).rows[0];
    const secret = (await client.query<{ key_version: string; nonce: Buffer; tag: Buffer; ciphertext: Buffer }>("SELECT key_version,nonce,tag,ciphertext FROM commerce_credentials WHERE store_id=$1 AND provider='woocommerce' AND name='webhook_secret' FOR SHARE", [storeId])).rows[0];
    if (!integration || !secret) return { status: 'REJECTED', httpStatus: 401, reason: 'NOT_CONFIGURED' };
    let website: string;
    try {
      website = normalizeWooCommerceWebsite(z.object({ website: z.string() }).parse(integration.configuration).website);
      if (new URL(h.source).origin !== new URL(website).origin) throw new Error();
    } catch { return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_SOURCE' }; }
    const key = vault.decrypt(storeId, 'woocommerce', { name: 'webhook_secret', ...secret });
    if (!verifyWooCommerceWebhook(raw, h.signature, key)) return { status: 'REJECTED', httpStatus: 401, reason: 'INVALID_SIGNATURE' };
    const topic = h.topic as WooWebhookTopic;
    if (!WOOWEBHOOK_TOPICS.includes(topic)) return { status: 'IGNORED' };
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_JSON' }; }
    let payload: Record<string, unknown> = { topic };
    if (topic.startsWith('product.')) {
      const product = z.object({ id: z.number().int().positive().safe() }).safeParse(body);
      if (!product.success) return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_PAYLOAD' };
      payload = { productId: product.data.id };
    } else if (topic.startsWith('order.')) {
      const order = z.object({ id: z.number().int().positive().safe(), customer_id: z.number().int().nonnegative().safe().optional() }).safeParse(body);
      if (!order.success) return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_PAYLOAD' };
      payload = { orderId: order.data.id, ...(order.data.customer_id ? { customerId: order.data.customer_id } : {}) };
    } else if (topic.startsWith('customer.')) {
      const customer = z.object({ id: z.number().int().positive().safe() }).safeParse(body);
      if (!customer.success) return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_PAYLOAD' };
      payload = { customerId: customer.data.id };
    } else if (topic.startsWith('refund.')) {
      const refund = z.object({ id: z.number().int().positive().safe(), order_id: z.number().int().positive().safe() }).safeParse(body);
      if (!refund.success) return { status: 'REJECTED', httpStatus: 400, reason: 'INVALID_PAYLOAD' };
      payload = { refundId: refund.data.id, orderId: refund.data.order_id };
    }
    const digest = createHash('sha256').update(raw).digest('hex');
    const eventId = h.webhookId + ':' + h.deliveryId;
    const inserted = await client.query("INSERT INTO webhook_inbox(store_id,provider,provider_event_id,event_type,payload,status,attempts,body_sha256,outcome) VALUES($1,'woocommerce',$2,$3,$4,'received',0,$5,'PENDING') ON CONFLICT(store_id,provider,provider_event_id) DO NOTHING RETURNING inbox_id", [storeId, eventId, topic, JSON.stringify(payload), digest]);
    if (!inserted.rowCount) {
      const existing = (await client.query<{ inbox_id: string; body_sha256: string; event_type: string }>("SELECT inbox_id,body_sha256,event_type FROM webhook_inbox WHERE store_id=$1 AND provider='woocommerce' AND provider_event_id=$2", [storeId, eventId])).rows[0];
      if (!existing || existing.body_sha256 !== digest || existing.event_type !== topic) return { status: 'REJECTED', httpStatus: 400, reason: 'DELIVERY_CONFLICT' };
      return { status: 'DUPLICATE', storeId, inboxId: existing.inbox_id };
    }
    if (topic.startsWith('product.')) {
      await client.query("UPDATE catalog_imports SET last_webhook_at=clock_timestamp(), completed_at=CASE WHEN phase='complete' THEN NULL ELSE completed_at END WHERE store_id=$1 AND provider='woocommerce'", [storeId]);
    }
    return { status: 'ACCEPTED', storeId, inboxId: inserted.rows[0]!.inbox_id };
  });
}