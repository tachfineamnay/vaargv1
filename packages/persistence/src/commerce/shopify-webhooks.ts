import { z } from 'zod';
import type { Pool } from 'pg';
import { ShopifyAdminError, type ShopifyAdminClient } from './shopify-admin.js';
import {
  SHOPIFY_WEBHOOK_TOPIC_MAP,
  type ShopifyGraphqlWebhookTopic,
  type ShopifyWebhookTopic,
} from './shopify-api.js';
import {
  listCommerceWebhookSubscriptions,
  markCommerceWebhookSubscriptionDeleted,
  upsertCommerceWebhookSubscription,
} from './integration-config.js';

/**
 * Shopify webhook management (GraphQL Admin API, 2026-10).
 *
 * VAARG only ever manages the subscriptions it created: every subscription is
 * recorded in commerce_webhook_subscriptions and a reconciliation run may only
 * delete a subscription that appears in that table. Webhooks created by the
 * merchant or by another tool are never touched.
 */

const LIST_QUERY = `query VaargWebhookSubscriptions {
  webhookSubscriptions(first: 100) {
    nodes { id topic uri }
  }
}`;

const CREATE_MUTATION = `mutation VaargWebhookCreate($topic: WebhookSubscriptionTopic!, $uri: URL!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: { uri: $uri, format: JSON }) {
    userErrors { field message }
    webhookSubscription { id topic uri }
  }
}`;

const DELETE_MUTATION = `mutation VaargWebhookDelete($id: ID!) {
  webhookSubscriptionDelete(id: $id) {
    userErrors { field message }
    deletedWebhookSubscriptionId
  }
}`;

const subscriptionSchema = z.object({
  id: z.string(),
  topic: z.string(),
  uri: z.string(),
});

/** Per-store endpoint. The store id makes every subscription unambiguous. */
export function shopifyWebhookAddress(baseUrl: string, storeId: string): string {
  const base = z.string().url().regex(/^https:\/\//).max(2048).parse(baseUrl.replace(/\/+$/, ''));
  const store = z.uuid().parse(storeId);
  return `${base}/v1/webhooks/shopify/${store}`;
}

export async function listShopifyWebhookSubscriptions(
  client: ShopifyAdminClient,
  signal?: AbortSignal,
): Promise<Array<{ id: string; topic: string; uri: string }>> {
  const data = z
    .object({ webhookSubscriptions: z.object({ nodes: z.array(subscriptionSchema) }) })
    .safeParse(await client.call(LIST_QUERY, {}, signal));
  if (!data.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  return data.data.webhookSubscriptions.nodes;
}

export async function createShopifyWebhookSubscription(
  client: ShopifyAdminClient,
  topic: ShopifyGraphqlWebhookTopic,
  uri: string,
  signal?: AbortSignal,
): Promise<{ id: string; topic: string; uri: string }> {
  const data = z
    .object({
      webhookSubscriptionCreate: z.object({
        userErrors: z.array(z.object({ field: z.array(z.string()).nullable().optional(), message: z.string() })),
        webhookSubscription: subscriptionSchema.nullable().optional(),
      }),
    })
    .safeParse(
      await client.call(CREATE_MUTATION, { topic, uri: z.string().url().regex(/^https:\/\//).parse(uri) }, signal),
    );
  if (!data.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  const errors = data.data.webhookSubscriptionCreate.userErrors;
  if (errors.length) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  const subscription = data.data.webhookSubscriptionCreate.webhookSubscription;
  if (!subscription) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  return subscription;
}

export async function deleteShopifyWebhookSubscription(
  client: ShopifyAdminClient,
  id: string,
  signal?: AbortSignal,
): Promise<void> {
  const data = z
    .object({
      webhookSubscriptionDelete: z.object({
        userErrors: z.array(z.object({ field: z.array(z.string()).nullable().optional(), message: z.string() })),
        deletedWebhookSubscriptionId: z.string().nullable().optional(),
      }),
    })
    .safeParse(await client.call(DELETE_MUTATION, { id: z.string().min(1).parse(id) }, signal));
  if (!data.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  if (data.data.webhookSubscriptionDelete.userErrors.length) {
    throw new ShopifyAdminError('INVALID_RESPONSE', false);
  }
}

export interface ShopifyWebhookReconcileResult {
  created: number;
  deleted: number;
  retained: number;
  topics: string[];
}

export interface ShopifyWebhookPlan {
  /** Topics without a live subscription: they must be created. */
  create: string[];
  /** Topics whose recorded subscription is still live. */
  keep: Array<{ topic: string; providerSubscriptionId: string }>;
  /** Recorded subscriptions VAARG owns that are no longer required. */
  remove: Array<{ topic: string; providerSubscriptionId: string | null }>;
}

/**
 * Pure reconciliation plan. A subscription is only deleted when VAARG
 * created it (it is recorded) and the topic is no longer required; every
 * other subscription in the shop is left untouched.
 */
export function planShopifyWebhookReconciliation(input: {
  owned: readonly { topic: string; providerSubscriptionId: string }[];
  remote: readonly { id: string; topic: string; uri: string }[];
  requiredTopics: readonly string[];
}): ShopifyWebhookPlan {
  const required = new Set(input.requiredTopics);
  const remoteById = new Map(input.remote.map((subscription) => [subscription.id, subscription]));
  const ownedByTopic = new Map(input.owned.map((subscription) => [subscription.topic, subscription]));
  const create: string[] = [];
  const keep: ShopifyWebhookPlan['keep'] = [];
  const remove: ShopifyWebhookPlan['remove'] = [];
  for (const topic of required) {
    const record = ownedByTopic.get(topic);
    const live = record ? remoteById.get(record.providerSubscriptionId) : undefined;
    if (record && live) {
      keep.push({ topic, providerSubscriptionId: live.id });
      continue;
    }
    create.push(topic);
  }
  for (const [topic, record] of ownedByTopic) {
    if (required.has(topic)) continue;
    remove.push({ topic, providerSubscriptionId: remoteById.has(record.providerSubscriptionId) ? record.providerSubscriptionId : null });
  }
  return { create, keep, remove };
}

/**
 * Reconcile the required topics with the subscriptions VAARG owns.
 *
 * A subscription is created when the topic is missing, kept when it is still
 * active, and deleted only when VAARG created it and the topic is no longer
 * required.
 */
export async function reconcileShopifyWebhooks(
  pool: Pool,
  client: ShopifyAdminClient,
  input: { storeId: string; address: string; topics: readonly ShopifyWebhookTopic[] },
  signal?: AbortSignal,
): Promise<ShopifyWebhookReconcileResult> {
  const storeId = z.uuid().parse(input.storeId);
  const address = z.string().url().regex(/^https:\/\//).max(2048).parse(input.address);
  const required = new Map<string, ShopifyGraphqlWebhookTopic>();
  for (const topic of input.topics) {
    const mapped = SHOPIFY_WEBHOOK_TOPIC_MAP[topic];
    if (mapped) required.set(topic, mapped);
  }
  const [remote, owned] = await Promise.all([
    listShopifyWebhookSubscriptions(client, signal),
    listCommerceWebhookSubscriptions(pool, storeId, 'shopify'),
  ]);
  const plan = planShopifyWebhookReconciliation({
    owned: owned.map((subscription) => ({ topic: subscription.topic, providerSubscriptionId: subscription.providerSubscriptionId })),
    remote,
    requiredTopics: [...required.keys()],
  });

  let created = 0;
  let deleted = 0;

  for (const kept of plan.keep) {
    const live = remote.find((subscription) => subscription.id === kept.providerSubscriptionId);
    await upsertCommerceWebhookSubscription(pool, storeId, 'shopify', {
      topic: kept.topic,
      providerSubscriptionId: kept.providerSubscriptionId,
      address: live?.uri || address,
    });
  }

  for (const topic of plan.create) {
    const graphqlTopic = required.get(topic)!;
    const subscription = await createShopifyWebhookSubscription(client, graphqlTopic, address, signal);
    await upsertCommerceWebhookSubscription(pool, storeId, 'shopify', {
      topic,
      providerSubscriptionId: subscription.id,
      address: subscription.uri || address,
    });
    created++;
  }

  for (const removal of plan.remove) {
    if (removal.providerSubscriptionId) {
      await deleteShopifyWebhookSubscription(client, removal.providerSubscriptionId, signal);
    }
    await markCommerceWebhookSubscriptionDeleted(pool, storeId, 'shopify', removal.topic);
    deleted++;
  }

  return { created, deleted, retained: plan.keep.length, topics: [...required.keys()] };
}

/** Delete every webhook VAARG owns for a store (disconnect path). */
export async function deleteOwnedShopifyWebhooks(
  pool: Pool,
  client: ShopifyAdminClient,
  storeId: string,
  signal?: AbortSignal,
): Promise<number> {
  const owned = await listCommerceWebhookSubscriptions(pool, storeId, 'shopify');
  if (!owned.length) return 0;
  const remote = await listShopifyWebhookSubscriptions(client, signal);
  const remoteById = new Map(remote.map((subscription) => [subscription.id, subscription]));
  let deleted = 0;
  for (const subscription of owned) {
    if (remoteById.has(subscription.providerSubscriptionId)) {
      await deleteShopifyWebhookSubscription(client, subscription.providerSubscriptionId, signal);
    }
    await markCommerceWebhookSubscriptionDeleted(pool, storeId, 'shopify', subscription.topic);
    deleted++;
  }
  return deleted;
}
