import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  checkWooCommercePermissions,
  createWooCommerceRefund,
  readWooCommerceBridgeStatus,
  updateWooCommerceOrder,
  updateWooCommerceProduct,
  type WooRestInput,
  type WooRestResponse,
} from '../src/commerce/woo-bridge.js';

const credentials = { website: 'https://shop.example.com', consumerKey: 'ck_key', consumerSecret: 'cs_secret' };

function transport(responses: Array<WooRestResponse | Error>) {
  const calls: WooRestInput[] = [];
  let index = 0;
  return {
    calls,
    transport: async (input: WooRestInput): Promise<WooRestResponse> => {
      calls.push(input);
      const response = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

const bridgeBody = (overrides: Record<string, unknown> = {}) => ({
  bridge_version: '1.1.0',
  wc_version: '11.3',
  php_version: '8.3',
  min_wc_version: '11.3',
  cart_link_supported: true,
  compatible: true,
  ...overrides,
});

describe('WooCommerce bridge readiness', () => {
  it('is ready when the bridge reports a compatible installation', async () => {
    const { transport: send } = transport([{ status: 200, body: bridgeBody() }]);
    const status = await readWooCommerceBridgeStatus(credentials, { transport: send });
    expect(status.readiness).toBe('READY');
    expect(status.wooCommerceVersion).toBe('11.3');
    expect(status.bridgeVersion).toBe('1.1.0');
  });

  it('reports an incompatible WooCommerce version', async () => {
    const { transport: send } = transport([{ status: 200, body: bridgeBody({ compatible: false, cart_link_supported: false }) }]);
    const status = await readWooCommerceBridgeStatus(credentials, { transport: send });
    expect(status.readiness).toBe('INCOMPATIBLE');
    expect(status.detail).toBe('WOOCOMMERCE_VERSION_UNSUPPORTED');
  });

  it('reports an outdated bridge', async () => {
    const { transport: send } = transport([{ status: 200, body: bridgeBody({ bridge_version: '1.0.0' }) }]);
    const status = await readWooCommerceBridgeStatus(credentials, { transport: send });
    expect(status.readiness).toBe('OUTDATED');
  });

  it('reports an absent bridge and rejected credentials', async () => {
    const absent = transport([{ status: 404, body: null }]);
    expect((await readWooCommerceBridgeStatus(credentials, { transport: absent.transport })).readiness).toBe('ABSENT');
    const forbidden = transport([{ status: 403, body: null }]);
    expect((await readWooCommerceBridgeStatus(credentials, { transport: forbidden.transport })).readiness).toBe('UNAUTHORIZED');
    const unreachable = transport([new Error('WOOCOMMERCE_REQUEST_FAILED')]);
    expect((await readWooCommerceBridgeStatus(credentials, { transport: unreachable.transport })).readiness).toBe('UNREACHABLE');
  });
});

describe('WooCommerce permission diagnostics', () => {
  it('reports the observed read access per resource', async () => {
    const { transport: send } = transport([
      { status: 200, body: [] },
      { status: 403, body: null },
      { status: 401, body: null },
      { status: 404, body: null },
    ]);
    const report = await checkWooCommercePermissions(credentials, { transport: send });
    expect(report.resources.products).toBe('READ');
    expect(report.resources['products/categories']).toBe('FORBIDDEN');
    expect(report.resources.customers).toBe('UNAUTHORIZED');
    expect(report.resources.orders).toBe('NOT_FOUND');
  });
});

describe('WooCommerce provider-owned writes', () => {
  it('updates the order status and adds a note', async () => {
    const { transport: send, calls } = transport([{ status: 200, body: { id: 42, status: 'completed' } }, { status: 201, body: { id: 7 } }]);
    const result = await updateWooCommerceOrder(credentials, 42, { status: 'completed', note: 'Shipped by VAARG' }, { transport: send });
    expect(result.updated).toBe(true);
    expect(calls[0]?.url.pathname).toBe('/wp-json/wc/v3/orders/42');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toMatchObject({ status: 'completed' });
    expect(calls[1]?.url.pathname).toBe('/wp-json/wc/v3/orders/42/notes');
  });

  it('creates a refund through the provider', async () => {
    const { transport: send, calls } = transport([{ status: 201, body: { id: 9, amount: '12.50' } }]);
    const refund = await createWooCommerceRefund(credentials, 42, { amount: '12.50', reason: 'Damaged' }, { transport: send });
    expect(refund.refundId).toBe(9);
    expect(calls[0]?.url.pathname).toBe('/wp-json/wc/v3/orders/42/refunds');
    expect(calls[0]?.method).toBe('POST');
  });

  it('updates provider pricing and stock', async () => {
    const { transport: send, calls } = transport([{ status: 200, body: { id: 5 } }]);
    const result = await updateWooCommerceProduct(credentials, 5, { regularPrice: '19.90', stockQuantity: 3, status: 'publish' }, { transport: send });
    expect(result.updated).toBe(true);
    expect(calls[0]?.body).toMatchObject({ regular_price: '19.90', stock_quantity: 3, status: 'publish' });
  });
});

describe('WooCommerce bridge package', () => {
  it('is packaged as a downloadable archive with the plugin inside', async () => {
    const archive = await readFile(join(process.cwd(), '..', '..', 'integrations', 'wordpress', 'vaarg-woo-commerce-bridge', 'vaarg-woo-commerce-bridge.zip'));
    expect(archive.subarray(0, 2).toString('latin1')).toBe('PK');
    expect(archive.toString('latin1')).toContain('vaarg-woo-commerce-bridge/vaarg-woo-commerce-bridge.php');
  });
});
