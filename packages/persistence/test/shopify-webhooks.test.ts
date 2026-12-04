import { describe, expect, it } from 'vitest';
import {
  planShopifyWebhookReconciliation,
  shopifyWebhookAddress,
} from '../src/commerce/shopify-webhooks.js';
import {
  SHOPIFY_DEFAULT_WEBHOOK_TOPICS,
  SHOPIFY_WEBHOOK_TOPIC_MAP,
} from '../src/commerce/shopify-api.js';

const storeId = '11111111-1111-4111-8111-111111111111';

describe('Shopify webhook endpoint', () => {
  it('is a per-store https endpoint', () => {
    expect(shopifyWebhookAddress('https://shop.example.com/', storeId)).toBe(`https://shop.example.com/v1/webhooks/shopify/${storeId}`);
  });

  it('refuses an insecure endpoint', () => {
    expect(() => shopifyWebhookAddress('http://shop.example.com', storeId)).toThrow();
  });
});

describe('Shopify webhook topic contract', () => {
  it('maps every default topic to a GraphQL enum', () => {
    for (const topic of SHOPIFY_DEFAULT_WEBHOOK_TOPICS) {
      expect(SHOPIFY_WEBHOOK_TOPIC_MAP[topic]).toMatch(/^[A-Z_]+$/);
    }
  });
});

describe('Shopify webhook reconciliation', () => {
  it('keeps live subscriptions VAARG owns', () => {
    const plan = planShopifyWebhookReconciliation({
      owned: [{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/1' }],
      remote: [{ id: 'gid://shopify/WebhookSubscription/1', topic: 'ORDERS_CREATE', uri: 'https://shop.example.com/v1/webhooks/shopify/x' }],
      requiredTopics: ['orders/create'],
    });
    expect(plan.keep).toEqual([{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/1' }]);
    expect(plan.create).toEqual([]);
    expect(plan.remove).toEqual([]);
  });

  it('creates a missing topic and replaces a stale record', () => {
    const plan = planShopifyWebhookReconciliation({
      owned: [{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/gone' }],
      remote: [],
      requiredTopics: ['orders/create', 'customers/create'],
    });
    expect(plan.create).toEqual(['orders/create', 'customers/create']);
    expect(plan.keep).toEqual([]);
  });

  it('never deletes a subscription VAARG does not own', () => {
    const plan = planShopifyWebhookReconciliation({
      owned: [{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/1' }],
      remote: [
        { id: 'gid://shopify/WebhookSubscription/1', topic: 'ORDERS_CREATE', uri: 'https://shop.example.com/v1/webhooks/shopify/x' },
        { id: 'gid://shopify/WebhookSubscription/2', topic: 'ORDERS_UPDATED', uri: 'https://merchant.example.com/webhook' },
      ],
      requiredTopics: ['orders/create'],
    });
    expect(plan.remove).toEqual([]);
    expect(plan.create).toEqual([]);
  });

  it('removes only its own subscription when a topic is no longer required', () => {
    const plan = planShopifyWebhookReconciliation({
      owned: [{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/1' }],
      remote: [
        { id: 'gid://shopify/WebhookSubscription/1', topic: 'ORDERS_CREATE', uri: 'https://shop.example.com/v1/webhooks/shopify/x' },
        { id: 'gid://shopify/WebhookSubscription/2', topic: 'ORDERS_UPDATED', uri: 'https://merchant.example.com/webhook' },
      ],
      requiredTopics: [],
    });
    expect(plan.remove).toEqual([{ topic: 'orders/create', providerSubscriptionId: 'gid://shopify/WebhookSubscription/1' }]);
  });
});
