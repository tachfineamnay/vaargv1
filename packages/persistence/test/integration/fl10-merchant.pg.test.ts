import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { scopedStoreTransaction } from '../../src/commerce/scope.js';
import { recomputeCustomerMetrics } from '../../src/customer/cdp.js';
import { consolidateCustomerMemory, declareCustomerMemory, submitMemoryCandidates } from '../../src/customer/memory.js';
import { createPrivacyRequest, executeErasureRequest, grantCustomerPersonalization, withdrawCustomerPersonalization } from '../../src/customer/privacy.js';
import { MerchantAccessError, type MerchantPrincipal } from '../../src/merchant/access.js';
import { addCustomerNote, listCustomers, readCustomer360 } from '../../src/merchant/crm.js';
import { readMerchantDashboard } from '../../src/merchant/metrics.js';
import {
  archiveSegment,
  createMarketingAudiencePort,
  createSegment,
  evaluateSegment,
  listSegmentsNeedingEvaluation,
  previewSegment,
  recomputeSegments,
  reviseSegment,
  summarizeMarketingAudience,
} from '../../src/merchant/segments.js';
import {
  addSupportInternalNote,
  applySupportRetention,
  assignSupportCase,
  confirmSupportProposal,
  createCustomerSupportCase,
  customerEscalateSupportCase,
  customerReopenSupportCase,
  customerReplySupportCase,
  listCustomerSupportCases,
  listSupportInbox,
  listSupportProposals,
  merchantReplySupportCase,
  readCustomerSupportCase,
  readMerchantSupportCase,
  transitionSupportCase,
} from '../../src/merchant/support.js';
import { draftMerchantPolicy, verifyMerchantPolicy } from '../../src/merchant/policies.js';

/**
 * FL10 real-PostgreSQL gate (restricted RLS-forced runtime role, synthetic
 * fixtures only): merchant role isolation, cross-store rejection, CRM 360,
 * deterministic per-currency metrics, segmentation reproducibility and
 * invalidation, support lifecycle and privacy propagation.
 */
const url = process.env.FL10_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl10_test(?:[0-9]+)?$/.test(parsed.pathname)) {
    throw new Error('A dedicated local FL10 database is required');
  }
}
const run = url ? describe : describe.skip;
const DAY = 86_400_000;

run('FL10 merchant CRM, segmentation and support (real PostgreSQL)', () => {
  let admin: Pool;
  let app: Pool;
  const role = `fl10_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  const otherStoreId = randomUUID();
  const now = new Date();
  const users: Record<'owner' | 'marketing' | 'support' | 'otherOwner', string> = { owner: '', marketing: '', support: '', otherOwner: '' };
  let owner: MerchantPrincipal;
  let marketing: MerchantPrincipal;
  let support: MerchantPrincipal;
  let foreignOwner: MerchantPrincipal;
  const customers: Record<'alice' | 'bob' | 'carol', string> = { alice: '', bob: '', carol: '' };
  let gidSeq = 9_100_000;

  async function merchant(store: string, roleName: 'owner' | 'marketing' | 'support', name: string): Promise<string> {
    const u = await admin.query<{ merchant_user_id: string }>(
      `INSERT INTO merchant_users (store_id, email, password_hash, display_name) VALUES ($1,$2,'synthetic-hash',$3) RETURNING merchant_user_id`,
      [store, `${name}-${randomUUID()}@synthetic.test`, name],
    );
    await admin.query(`INSERT INTO store_memberships (store_id, merchant_user_id, role) VALUES ($1,$2,$3)`, [store, u.rows[0]!.merchant_user_id, roleName]);
    return u.rows[0]!.merchant_user_id;
  }

  async function customer(locale: string): Promise<string> {
    gidSeq += 1;
    const c = await admin.query<{ customer_id: string }>(
      `INSERT INTO customers (store_id, external_id, status) VALUES ($1,$2,'active') RETURNING customer_id`,
      [storeId, `gid://shopify/Customer/${gidSeq}`],
    );
    const id = c.rows[0]!.customer_id;
    await admin.query(`INSERT INTO customer_profiles (store_id, customer_id, shopify_customer_gid, locale, last_seen_at) VALUES ($1,$2,$3,$4,now())`, [storeId, id, `gid://shopify/Customer/${gidSeq}`, locale]);
    await admin.query(`INSERT INTO customer_identities (store_id, customer_id, issuer, subject, verified) VALUES ($1,$2,'https://shopify.com/authentication/1',$3,true)`, [storeId, id, `sub-${gidSeq}`]);
    return id;
  }

  async function order(customerId: string | null, currency: string, total: string, refunded: string, daysAgo: number, options: { cancelled?: boolean; productGid?: string } = {}) {
    gidSeq += 1;
    const gid = `gid://shopify/Order/${gidSeq}`;
    const processed = new Date(now.getTime() - daysAgo * DAY);
    const custGid = customerId ? (await admin.query<{ external_id: string }>(`SELECT external_id FROM customers WHERE customer_id=$1`, [customerId])).rows[0]!.external_id : null;
    const o = await admin.query<{ order_id: string }>(
      `INSERT INTO customer_orders (store_id, shopify_order_gid, shopify_customer_gid, customer_id, name, currency, total_amount, total_refunded_amount,
         financial_status, fulfillment_status, cancelled_at, processed_at, provider_created_at, provider_updated_at, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PAID','FULFILLED',$9,$10,$10,$10,'ADMIN_API') RETURNING order_id`,
      [storeId, gid, custGid, customerId, `#${gidSeq}`, currency, total, refunded, options.cancelled ? processed : null, processed],
    );
    if (Number(refunded) > 0) {
      gidSeq += 1;
      await admin.query(`INSERT INTO customer_order_refunds (store_id, refund_gid, order_id, amount, currency, provider_created_at) VALUES ($1,$2,$3,$4,$5,$6)`, [storeId, `gid://shopify/Refund/${gidSeq}`, o.rows[0]!.order_id, refunded, currency, processed]);
    }
    if (options.productGid) {
      gidSeq += 1;
      await admin.query(
        `INSERT INTO customer_order_items (store_id, line_item_gid, order_id, product_gid, title, quantity, unit_amount, total_amount, currency) VALUES ($1,$2,$3,$4,'Synthetic item',1,$5,$5,$6)`,
        [storeId, `gid://shopify/LineItem/${gidSeq}`, o.rows[0]!.order_id, options.productGid, total, currency],
      );
    }
    return { orderId: o.rows[0]!.order_id, gid, numericId: String(gidSeq - (Number(refunded) > 0 ? 1 : 0) - (options.productGid ? 1 : 0)) };
  }

  const tx = <T>(fn: (client: PoolClient) => Promise<T>) => scopedStoreTransaction(app, storeId, fn);
  const declared = (key: string, value: string, extra: Record<string, unknown> = {}) => ({
    key, value, scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'DECLARED', confidence: 1, purpose: 'PERSONALIZATION',
    observedAt: new Date().toISOString(), expiresAt: null, evidence: { kind: 'ACCOUNT_FORM', ref: `form-${randomUUID()}`, excerpt: 'private excerpt never shown' }, correctsMemoryId: null, ...extra,
  }) as never;

  beforeAll(async () => {
    if (!url) throw new Error('test URL required');
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1,$2,$3),($4,$5,$3)', [storeId, `fl10-${storeId}`, 'Synthetic', otherStoreId, `fl10-${otherStoreId}`]);
    const appUrl = new URL(url);
    appUrl.username = role;
    appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 6 });
    users.owner = await merchant(storeId, 'owner', 'Owner');
    users.marketing = await merchant(storeId, 'marketing', 'Marketing');
    users.support = await merchant(storeId, 'support', 'Support');
    users.otherOwner = await merchant(otherStoreId, 'owner', 'Other');
    owner = { storeId, merchantUserId: users.owner, role: 'owner' };
    marketing = { storeId, merchantUserId: users.marketing, role: 'marketing' };
    support = { storeId, merchantUserId: users.support, role: 'support' };
    foreignOwner = { storeId: otherStoreId, merchantUserId: users.otherOwner, role: 'owner' };

    customers.alice = await customer('fr-FR');
    customers.bob = await customer('en-US');
    customers.carol = await customer('de-DE');
    // Alice: EUR 100 (20 refunded) + USD 50; Bob: EUR 30 + cancelled EUR 500; Carol: none.
    await order(customers.alice, 'EUR', '100.00', '20.00', 10, { productGid: 'gid://shopify/Product/777' });
    await order(customers.alice, 'USD', '50.00', '0', 40);
    await order(customers.bob, 'EUR', '30.00', '0', 5);
    await order(customers.bob, 'EUR', '500.00', '0', 3, { cancelled: true });
    await order(null, 'EUR', '12.00', '0', 2);
    for (const c of [customers.alice, customers.bob, customers.carol]) await tx((client) => recomputeCustomerMetrics(client, storeId, c, now));
    await admin.query(
      `INSERT INTO customer_sync_status (store_id, sync_key, status, window_days, read_all_orders, coverage_start, synced_at) VALUES ($1,'orders_history','COMPLETED',60,false,$2,now())`,
      [storeId, new Date(now.getTime() - 60 * DAY)],
    );
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    if (admin) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      await admin.end();
    }
  });

  it('enforces role permissions, data purposes and store ownership (negative authorization)', async () => {
    await expect(listCustomers(app, foreignOwner, storeId, {})).rejects.toMatchObject({ code: 'CROSS_STORE' });
    await expect(readCustomer360(app, foreignOwner, storeId, customers.alice)).rejects.toMatchObject({ code: 'CROSS_STORE' });
    await expect(listCustomers(app, support, storeId, { currency: 'EUR', minNet: '10' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(listSupportInbox(app, marketing, storeId, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(createSegment(app, support, storeId, { name: 'x', definition: { op: 'AND', rules: [{ field: 'lifecycle', value: 'NEW' }] }, idempotencyKey: 'support-seg-1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(readMerchantDashboard(app, support, storeId, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(addCustomerNote(app, marketing, storeId, customers.alice, { category: 'SERVICE', body: 'x' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(addCustomerNote(app, support, storeId, customers.alice, { category: 'COMMERCIAL', body: 'x' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A foreign store's owner reading within its own store cannot see this store's customers (RLS + store filter).
    expect((await listCustomers(app, foreignOwner, otherStoreId, {})).items).toEqual([]);
    await expect(readCustomer360(app, foreignOwner, otherStoreId, customers.alice)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Minimum necessary disclosure per role on Customer 360.
    await addCustomerNote(app, support, storeId, customers.alice, { category: 'SERVICE', body: 'Prefers phone follow-up' });
    await addCustomerNote(app, marketing, storeId, customers.alice, { category: 'COMMERCIAL', body: 'VIP launch list' });
    const asSupport = await readCustomer360(app, support, storeId, customers.alice);
    expect(asSupport.orders.access).toBe('GRANTED');
    expect(asSupport.value.access).toBe('RESTRICTED');
    expect(asSupport.memory.access).toBe('RESTRICTED');
    expect(asSupport.preferences.access).toBe('RESTRICTED');
    expect(asSupport.segments.access).toBe('RESTRICTED');
    expect(asSupport.commercialNotes.access).toBe('RESTRICTED');
    expect(asSupport.serviceNotes.access).toBe('GRANTED');
    const asMarketing = await readCustomer360(app, marketing, storeId, customers.alice);
    expect(asMarketing.supportCases.access).toBe('RESTRICTED');
    expect(asMarketing.serviceNotes.access).toBe('RESTRICTED');
    expect(asMarketing.value.access).toBe('GRANTED');
    expect(JSON.stringify(asMarketing)).not.toContain('Prefers phone follow-up');
    expect(JSON.stringify(asSupport)).not.toContain('VIP launch list');
    // Every 360 read is audited with ids only.
    const audit = await admin.query(`SELECT actor, action, metadata FROM audit_logs WHERE store_id=$1 AND action='crm.customer.viewed' AND target_id=$2`, [storeId, customers.alice]);
    expect(audit.rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit.rows)).not.toMatch(/phone|VIP/);
  });

  it('serves the directory with search, filters, keyset pagination and per-currency value; 360 keeps currencies, refunds, gift and consent boundaries', async () => {
    const page1 = await listCustomers(app, owner, storeId, { limit: 2, sort: 'last_order_desc' });
    expect(page1.items).toHaveLength(2);
    expect(page1.total.value).toBe(3);
    const page2 = await listCustomers(app, owner, storeId, { limit: 2, sort: 'last_order_desc', cursor: page1.nextCursor! });
    const ids = [...page1.items, ...page2.items].map((i) => i.customerId);
    expect(new Set(ids).size).toBe(3);
    expect(page2.nextCursor).toBeNull();
    // Search by Shopify customer id and by order name.
    const shopifyId = (await admin.query<{ external_id: string }>(`SELECT external_id FROM customers WHERE customer_id=$1`, [customers.bob])).rows[0]!.external_id.split('/').pop()!;
    expect((await listCustomers(app, support, storeId, { q: shopifyId })).items.map((i) => i.customerId)).toEqual([customers.bob]);
    const bobOrder = (await admin.query<{ name: string }>(`SELECT name FROM customer_orders WHERE customer_id=$1 AND cancelled_at IS NULL`, [customers.bob])).rows[0]!.name;
    expect((await listCustomers(app, support, storeId, { q: bobOrder })).items.map((i) => i.customerId)).toEqual([customers.bob]);
    expect((await listCustomers(app, owner, storeId, { lifecycle: 'PROSPECT' })).items.map((i) => i.customerId)).toEqual([customers.carol]);
    expect((await listCustomers(app, owner, storeId, { language: 'fr' })).items.map((i) => i.customerId)).toEqual([customers.alice]);
    // Net sort per currency (refund-adjusted, cancelled excluded): Alice EUR 80 > Bob EUR 30.
    const byNet = await listCustomers(app, marketing, storeId, { currency: 'EUR', sort: 'net_desc' });
    expect(byNet.items.slice(0, 2).map((i) => [i.customerId, i.net?.amount])).toEqual([[customers.alice, '80'], [customers.bob, '30']]);
    expect((await listCustomers(app, support, storeId, { currency: 'EUR' })).items.every((i) => i.net === null)).toBe(true);

    // 360: currencies never combined; refunds adjust net; gift separate; observed memory consent-gated.
    await declareCustomerMemory(app, storeId, customers.alice, declared('material', 'linen'));
    await declareCustomerMemory(app, storeId, customers.alice, declared('color', 'red', { subject: 'GIFT' }));
    await grantCustomerPersonalization(app, storeId, customers.alice);
    await submitMemoryCandidates(app, storeId, customers.alice, 'ORDER', [
      { key: 'style', value: 'minimal', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'OBSERVED', confidence: 0.7, purpose: 'PERSONALIZATION', observedAt: new Date().toISOString(), expiresAt: null, evidence: { kind: 'ORDER', ref: 'order:synthetic', excerpt: 'secret raw text' }, correctsMemoryId: null } as never,
    ]);
    await consolidateCustomerMemory(app, storeId, customers.alice, `fl10:${randomUUID()}`);
    const view = await readCustomer360(app, marketing, storeId, customers.alice);
    if (view.value.access !== 'GRANTED' || view.preferences.access !== 'GRANTED' || view.memory.access !== 'GRANTED' || view.lastPurchase.access !== 'GRANTED') throw new Error('sections');
    expect(view.value.data.map((v) => [v.currency, v.gross.amount, v.refunded.amount, v.net.amount])).toEqual([['EUR', '100', '20', '80'], ['USD', '50', '0', '50']]);
    expect(view.preferences.data.declared.map((p) => p.value)).toEqual(['linen']);
    expect(view.preferences.data.gift.map((p) => p.value)).toEqual(['red']);
    expect(view.memory.data.status).toBe('GRANTED');
    expect(view.memory.data.records.map((r) => r.value)).toEqual(['minimal']);
    expect(view.memory.data.records[0]!.evidence[0]!.kind).toBe('ORDER');
    expect(JSON.stringify(view)).not.toMatch(/secret raw text|private excerpt/);
    expect(view.lastPurchase.data?.total).toEqual({ amount: '100', currencyCode: 'EUR' });
    expect(view.coverage.orderHistory).toMatchObject({ status: 'COMPLETED', windowDays: 60, readAllOrders: false });
    await withdrawCustomerPersonalization(app, storeId, customers.alice, { client: null });
    const withdrawn = await readCustomer360(app, owner, storeId, customers.alice);
    if (withdrawn.memory.access !== 'GRANTED' || withdrawn.preferences.access !== 'GRANTED') throw new Error('sections');
    expect(withdrawn.memory.data).toEqual({ status: 'CONSENT_NOT_GRANTED', records: [] });
  });

  it('computes refund-adjusted per-currency metrics, separates checkout preparation from sales and reports coverage honestly', async () => {
    const win = { from: new Date(now.getTime() - 30 * DAY).toISOString(), to: new Date(now.getTime() + 1000).toISOString() };
    // Durable counters: a prepared checkout and two visitor sessions (rotation not counted).
    const s1 = await admin.query<{ session_id: string }>(`INSERT INTO visitor_sessions (store_id, token_hash, status, expires_at) VALUES ($1,$2,'active',now()+interval '1 hour') RETURNING session_id`, [storeId, randomUUID().replaceAll('-', '')]);
    await tx(async (client) => {
      await client.query(`INSERT INTO visitor_sessions (store_id, token_hash, status, expires_at) VALUES ($1,$2,'active',now()+interval '1 hour')`, [storeId, randomUUID().replaceAll('-', '')]);
      await client.query(`INSERT INTO visitor_sessions (store_id, token_hash, status, expires_at, rotated_from) VALUES ($1,$2,'active',now()+interval '1 hour',$3)`, [storeId, randomUUID().replaceAll('-', ''), s1.rows[0]!.session_id]);
      const link = await client.query<{ cart_link_id: string }>(`INSERT INTO cart_links (store_id, cart_link_id, session_id, country, language, currency, expires_at) VALUES ($1,gen_random_uuid(),$2,'FR','FR','EUR',now()+interval '1 day') RETURNING cart_link_id`, [storeId, s1.rows[0]!.session_id]);
      await client.query(`INSERT INTO checkout_attempts (store_id, checkout_attempt_id, session_id, cart_link_id, cart_version, status, expires_at) VALUES ($1,gen_random_uuid(),$2,$3,0,'PREPARED',now()+interval '5 minutes')`, [storeId, s1.rows[0]!.session_id, link.rows[0]!.cart_link_id]);
    });
    const dash = await readMerchantDashboard(app, owner, storeId, win, { now });
    const get = (key: string, currency: string | null) => dash.metrics.find((m) => m.key === key && m.currency === currency)!;
    expect(dash.currencies).toEqual(['EUR']);
    expect(get('verified_orders', 'EUR').value).toBe('3');
    expect(get('gross_revenue', 'EUR').value).toBe('142');
    expect(get('refunds', 'EUR').value).toBe('20');
    expect(get('net_revenue', 'EUR').value).toBe('122');
    expect(get('average_order_value', 'EUR').value).toBe('47.333333');
    expect(get('unlinked_orders', 'EUR').value).toBe('1');
    expect(get('confirmed_sales', null).value).toBe('3');
    expect(get('checkout_attempts', null)).toMatchObject({ value: '1', status: 'LIMITED_SCOPE', reason: 'COUNTERS_START_AFTER_WINDOW' });
    expect(get('checkout_attempts', null).value).not.toBe(get('confirmed_sales', null).value);
    expect(get('checkout_to_sale_conversion', null)).toMatchObject({ status: 'NOT_AVAILABLE', value: null, reason: 'NO_RELIABLE_CHECKOUT_ORDER_LINKAGE' });
    expect(get('checkout_preparation_rate', null).value).toBe('0.5');
    // Without read_all_orders, new-customer detection is limited.
    expect(get('new_customers', null).status).toBe('LIMITED_SCOPE');
    expect(dash.metrics.every((m) => m.definition.length > 0 && m.window.from === win.from)).toBe(true);
    // A window older than the synchronized history is LIMITED_SCOPE, never silently partial.
    const old = await readMerchantDashboard(app, owner, storeId, { from: new Date(now.getTime() - 200 * DAY).toISOString(), to: win.to }, { now });
    expect(old.metrics.find((m) => m.key === 'gross_revenue' && m.currency === 'EUR')).toMatchObject({ status: 'LIMITED_SCOPE', reason: 'HISTORY_WINDOW_SHORTER_THAN_REQUEST' });
    expect(old.currencies).toEqual(['EUR', 'USD']);
    // Marketing sees business metrics but not operations sections.
    const mk = await readMerchantDashboard(app, marketing, storeId, win, { now });
    expect([mk.sync.access, mk.webhooks.access, mk.ai.access]).toEqual(['RESTRICTED', 'RESTRICTED', 'RESTRICTED']);
    expect(dash.ai.access === 'GRANTED' && dash.ai.data.status).toBe('NOT_AVAILABLE');
  });

  it('evaluates versioned segments deterministically, invalidates on data change, separates the eligible marketing audience and honours erasure', async () => {
    const def = { op: 'AND', rules: [{ field: 'order_currency', value: 'EUR' }, { op: 'OR', rules: [{ field: 'net_amount', currency: 'EUR', cmp: 'gte', value: '50' }, { field: 'purchased_product', productGid: 'gid://shopify/Product/777' }] }] };
    const preview = await previewSegment(app, marketing, storeId, { definition: def }, now);
    expect(preview.count.value).toBe(1);
    expect(preview.sample.map((s) => s.customerId)).toEqual([customers.alice]);
    await expect(previewSegment(app, marketing, storeId, { definition: { op: 'AND', rules: [{ field: 'net_amount', currency: 'EUR', cmp: 'gte', value: "1; DROP TABLE customers" }] } })).rejects.toThrow();

    const { segment, created } = await createSegment(app, marketing, storeId, { name: 'EUR value', definition: def, idempotencyKey: 'seg-eur-value-1' });
    expect(created).toBe(true);
    expect((await createSegment(app, marketing, storeId, { name: 'EUR value', definition: def, idempotencyKey: 'seg-eur-value-1' })).created).toBe(false);
    expect(segment.stale).toBe(true);
    expect(segment.dependencies.sort()).toEqual(['METRICS', 'ORDERS']);
    const asOf = new Date(now.getTime() + 1000);
    const e1 = await evaluateSegment(app, storeId, segment.segmentId, { idempotencyKey: 'eval-1', asOf });
    const members1 = (await admin.query(`SELECT customer_id FROM segment_memberships WHERE store_id=$1 AND segment_id=$2 ORDER BY customer_id`, [storeId, segment.segmentId])).rows;
    const e2 = await evaluateSegment(app, storeId, segment.segmentId, { idempotencyKey: 'eval-2', asOf });
    const members2 = (await admin.query(`SELECT customer_id FROM segment_memberships WHERE store_id=$1 AND segment_id=$2 ORDER BY customer_id`, [storeId, segment.segmentId])).rows;
    expect(e1).toMatchObject({ status: 'COMPLETED', memberCount: 1 });
    expect(e2.memberCount).toBe(e1.memberCount);
    expect(members2).toEqual(members1);
    expect((await evaluateSegment(app, storeId, segment.segmentId, { idempotencyKey: 'eval-2', asOf })).status).toBe('ALREADY_COMPLETED');
    expect(await listSegmentsNeedingEvaluation(app, storeId)).toEqual([]);

    // A new purchase (order projection) marks the segment stale via trigger; recompute adds Bob.
    await tx(async (client) => {
      await client.query(`UPDATE customer_orders SET total_amount = 60 WHERE store_id=$1 AND customer_id=$2 AND cancelled_at IS NULL`, [storeId, customers.bob]);
      await recomputeCustomerMetrics(client, storeId, customers.bob, now);
    });
    expect((await listSegmentsNeedingEvaluation(app, storeId)).map((s) => s.segmentId)).toEqual([segment.segmentId]);
    const sweep = await recomputeSegments(app, storeId, { runKey: 'sweep-1' });
    expect(sweep.evaluated).toBe(1);
    expect(sweep.results[0]!.memberCount).toBe(2);

    // Revision is immutable history; archived segments are not evaluated.
    const revised = await reviseSegment(app, marketing, storeId, segment.segmentId, { definition: { op: 'AND', rules: [{ field: 'lifecycle', value: 'ACTIVE' }] }, expectedRevision: 1 });
    expect(revised.revision).toBe(2);
    expect(revised.revisions.map((r) => r.revision)).toEqual([2, 1]);
    await expect(reviseSegment(app, marketing, storeId, segment.segmentId, { definition: def, expectedRevision: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });

    // Consent-gated preference segment + separate eligible marketing audience.
    await grantCustomerPersonalization(app, storeId, customers.alice);
    const prefSeg = await createSegment(app, marketing, storeId, { name: 'Linen lovers', definition: { op: 'AND', rules: [{ field: 'preference', key: 'material', value: 'linen', polarity: 'POSITIVE' }] }, idempotencyKey: 'seg-linen-1' });
    await evaluateSegment(app, storeId, prefSeg.segment.segmentId, { idempotencyKey: 'eval-linen-1', asOf });
    expect(prefSeg.segment.dependencies.sort()).toEqual(['CONSENT', 'MEMORY']);
    await expect(summarizeMarketingAudience(app, support, storeId, prefSeg.segment.segmentId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    let audience = await summarizeMarketingAudience(app, marketing, storeId, prefSeg.segment.segmentId);
    expect(audience).toMatchObject({ members: 1, eligible: 0, excluded: { noPermission: 1 } });
    await admin.query(`INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted) VALUES ($1,$2,'marketing_email',true)`, [storeId, customers.alice]);
    audience = await summarizeMarketingAudience(app, marketing, storeId, prefSeg.segment.segmentId);
    expect(audience.eligible).toBe(1);
    const port = createMarketingAudiencePort(app);
    expect((await port.listEligibleCustomerIds(storeId, prefSeg.segment.segmentId, { limit: 10 })).customerIds).toEqual([customers.alice]);
    // Withdrawal of marketing permission is effective immediately (no recompute needed).
    await tx((client) => client.query(`UPDATE marketing_permissions SET granted=false WHERE store_id=$1 AND customer_id=$2 AND purpose='marketing_email'`, [storeId, customers.alice]));
    expect((await summarizeMarketingAudience(app, marketing, storeId, prefSeg.segment.segmentId)).excluded.withdrawn).toBe(1);
    expect((await port.listEligibleCustomerIds(storeId, prefSeg.segment.segmentId, { limit: 10 })).customerIds).toEqual([]);
    // Personalization withdrawal invalidates memory-based membership.
    await withdrawCustomerPersonalization(app, storeId, customers.alice, { client: null });
    expect((await listSegmentsNeedingEvaluation(app, storeId)).map((s) => s.segmentId)).toContain(prefSeg.segment.segmentId);
    expect((await evaluateSegment(app, storeId, prefSeg.segment.segmentId, { idempotencyKey: 'eval-linen-2' })).memberCount).toBe(0);

    const archived = await archiveSegment(app, marketing, storeId, revised.segmentId, { expectedRevision: 2 });
    expect(archived.status).toBe('ARCHIVED');
    expect((await evaluateSegment(app, storeId, revised.segmentId, { idempotencyKey: 'eval-archived' })).status).toBe('SKIPPED_ARCHIVED');
  });

  it('runs the support lifecycle: verified ownership, idempotent creation, policy escalation, internal-note isolation, strict transitions and agent confirmation', async () => {
    const aliceOrder = (await admin.query<{ shopify_order_gid: string }>(`SELECT shopify_order_gid FROM customer_orders WHERE customer_id=$1 AND currency='EUR'`, [customers.alice])).rows[0]!.shopify_order_gid;
    const aliceOrderId = aliceOrder.split('/').pop()!;
    const bobOrderId = (await admin.query<{ shopify_order_gid: string }>(`SELECT shopify_order_gid FROM customer_orders WHERE customer_id=$1 AND cancelled_at IS NULL`, [customers.bob])).rows[0]!.shopify_order_gid.split('/').pop()!;
    // Order association must come from the verified customer: Bob's order is refused for Alice.
    await expect(createCustomerSupportCase(app, storeId, customers.alice, { category: 'ORDER_STATUS', subject: 'Where is it', message: 'Hello', orderId: bobOrderId, idempotencyKey: 'alice-case-0' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', message: 'ORDER_NOT_AUTHORIZED' });

    // RETURN without a verified policy → escalated to a human, no eligibility statement.
    const ret = await createCustomerSupportCase(app, storeId, customers.alice, { category: 'RETURN', subject: 'Return request', message: 'I want to return this', orderId: aliceOrderId, idempotencyKey: 'alice-case-1' });
    expect(ret.case.status).toBe('ESCALATED');
    expect(ret.case.escalated).toBe(true);
    expect(ret.policy).toEqual({ status: 'MISSING', kind: 'RETURN', escalation: 'HUMAN_REQUIRED' });
    expect(ret.messages.map((m) => m.body)).toEqual(['I want to return this', 'system:policy_escalated']);
    expect(ret.order?.orderRef).toBe(aliceOrder);
    // Idempotent creation: same key → same case; different payload with the same key → conflict.
    const again = await createCustomerSupportCase(app, storeId, customers.alice, { category: 'RETURN', subject: 'Return request', message: 'I want to return this', orderId: aliceOrderId, idempotencyKey: 'alice-case-1' });
    expect(again.case.caseId).toBe(ret.case.caseId);
    await expect(createCustomerSupportCase(app, storeId, customers.alice, { category: 'RETURN', subject: 'Other', message: 'x', idempotencyKey: 'alice-case-1' })).rejects.toMatchObject({ code: 'CONFLICT' });
    // Bob cannot read Alice's case.
    await expect(readCustomerSupportCase(app, storeId, customers.bob, ret.case.caseId)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Verified policy → OPEN, verbatim policy attached; drafts are never shown.
    const draft = await draftMerchantPolicy(app, owner, storeId, { kind: 'REFUND', locale: 'fr', title: 'Remboursements', body: 'Texte vérifié par le marchand.' });
    await expect(draftMerchantPolicy(app, support, storeId, { kind: 'REFUND', locale: 'fr', title: 'x', body: 'y' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const refundUnverified = await createCustomerSupportCase(app, storeId, customers.alice, { category: 'REFUND', subject: 'Refund?', message: 'Please refund', idempotencyKey: 'alice-case-2' });
    expect(refundUnverified.policy?.status).toBe('MISSING');
    await verifyMerchantPolicy(app, owner, storeId, draft.policyId, { expectedVersion: 1 });
    const refund = await createCustomerSupportCase(app, storeId, customers.alice, { category: 'REFUND', subject: 'Refund 2', message: 'Please refund', idempotencyKey: 'alice-case-3' });
    expect(refund.case.status).toBe('OPEN');
    expect(refund.policy?.status === 'VERIFIED' && refund.policy.policy.body).toBe('Texte vérifié par le marchand.');

    // Merchant workspace: internal notes never reach customer payloads.
    await expect(addSupportInternalNote(app, marketing, storeId, refund.case.caseId, { body: 'x', idempotencyKey: 'note-mk-0001' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    let mview = await addSupportInternalNote(app, support, storeId, refund.case.caseId, { body: 'INTERNAL: check carrier claim', idempotencyKey: 'note-0001' });
    expect(mview.internalNotes.access === 'GRANTED' && mview.internalNotes.data.map((n) => n.body)).toEqual(['INTERNAL: check carrier claim']);
    mview = await merchantReplySupportCase(app, support, storeId, refund.case.caseId, { body: 'We are reviewing your request.', idempotencyKey: 'reply-0001' });
    const cview = await readCustomerSupportCase(app, storeId, customers.alice, refund.case.caseId);
    expect(JSON.stringify(cview)).not.toContain('INTERNAL: check carrier claim');
    expect(cview.messages.map((m) => m.authorKind)).toEqual(['CUSTOMER', 'MERCHANT']);
    expect(JSON.stringify(await listCustomerSupportCases(app, storeId, customers.alice))).not.toContain('INTERNAL');

    // Strict transitions + optimistic concurrency + assignment eligibility.
    const v = mview.case.version;
    await expect(transitionSupportCase(app, support, storeId, refund.case.caseId, { to: 'CLOSED', expectedVersion: v })).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    await expect(transitionSupportCase(app, support, storeId, refund.case.caseId, { to: 'RESOLVED', expectedVersion: v - 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(assignSupportCase(app, support, storeId, refund.case.caseId, { assigneeMerchantUserId: users.marketing, expectedVersion: v })).rejects.toMatchObject({ code: 'INVALID' });
    mview = await assignSupportCase(app, support, storeId, refund.case.caseId, { assigneeMerchantUserId: users.support, expectedVersion: v });
    mview = await transitionSupportCase(app, support, storeId, refund.case.caseId, { to: 'RESOLVED', expectedVersion: mview.case.version });
    expect(mview.allowedTransitions).toEqual(['OPEN', 'CLOSED']);
    // Customer reopen + escalation (human).
    let c2 = await customerReopenSupportCase(app, storeId, customers.alice, refund.case.caseId, { expectedVersion: mview.case.version });
    expect(c2.case.status).toBe('OPEN');
    c2 = await customerEscalateSupportCase(app, storeId, customers.alice, refund.case.caseId, { expectedVersion: c2.case.version, reason: 'Please have a person call me' });
    expect(c2.case.status).toBe('ESCALATED');
    c2 = await customerReplySupportCase(app, storeId, customers.alice, refund.case.caseId, { body: 'Any update?', idempotencyKey: 'cust-reply-01' });
    const audit = await readMerchantSupportCase(app, support, storeId, refund.case.caseId);
    expect(audit.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['CREATED', 'INTERNAL_NOTE_ADDED', 'MERCHANT_REPLIED', 'ASSIGNED', 'STATUS_CHANGED', 'REOPENED', 'ESCALATED', 'CUSTOMER_REPLIED']));
    // Inbox filters.
    const inbox = await listSupportInbox(app, support, storeId, { escalated: 'true' });
    expect(inbox.cases.map((c) => c.caseId)).toEqual(expect.arrayContaining([ret.case.caseId, refund.case.caseId]));
    expect((await listSupportInbox(app, support, storeId, { q: String(refund.case.caseNumber) })).cases.map((c) => c.caseId)).toEqual([refund.case.caseId]);

    // Agent proposal: created pending, confirmed only by the owning session + customer, payload must match.
    const session = await admin.query<{ session_id: string }>(`INSERT INTO visitor_sessions (store_id, token_hash, status, expires_at, customer_id) VALUES ($1,$2,'active',now()+interval '1 hour',$3) RETURNING session_id`, [storeId, randomUUID().replaceAll('-', ''), customers.alice]);
    const conv = await admin.query<{ conversation_id: string }>(`INSERT INTO conversations (store_id, conversation_id, session_id, hermes_session_id, retention_expires_at) VALUES ($1,gen_random_uuid(),$2,$3,now()+interval '1 day') RETURNING conversation_id`, [storeId, session.rows[0]!.session_id, `hermes-${randomUUID()}`]);
    const runId = randomUUID();
    await admin.query(
      `INSERT INTO agent_runs (store_id, run_id, root_run_id, conversation_id, session_id, role, depth, status, provider, model, prompt_version, policy_key,
         context_version, correlation_id, budget_max_tokens, budget_max_model_calls, budget_max_tool_calls, budget_max_cost_usd, deadline_at, retention_expires_at)
       VALUES ($1,$2,$2,$3,$4,'master',0,'running','gemini','synthetic-model','master@1.0.0','default',0,'corr-fl10-agent',1000,1,1,0.01,now()+interval '1 hour',now()+interval '1 day')`,
      [storeId, runId, conv.rows[0]!.conversation_id, session.rows[0]!.session_id],
    );
    const payload = { kind: 'CREATE_CASE', category: 'ORDER_STATUS', subject: 'Agent drafted', message: 'Customer asked where the parcel is.', orderRef: aliceOrder };
    const proposalId = randomUUID();
    await admin.query(
      `INSERT INTO action_proposals (store_id, proposal_id, run_id, conversation_id, session_id, customer_id, proposed_by_role, proposal_type, status, requires_confirmation, context_version, payload, correlation_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'support','support_case','pending_confirmation',true,0,$7::jsonb,'corr-fl10-agent',now()+interval '30 minutes')`,
      [storeId, proposalId, runId, conv.rows[0]!.conversation_id, session.rows[0]!.session_id, customers.alice, JSON.stringify(payload)],
    );
    const scope = { storeId, sessionId: session.rows[0]!.session_id, customerId: customers.alice };
    expect((await listSupportProposals(app, scope)).map((p) => p.proposalId)).toEqual([proposalId]);
    await expect(confirmSupportProposal(app, { ...scope, customerId: customers.bob }, { proposalId, payload })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(confirmSupportProposal(app, scope, { proposalId, payload: { ...payload, subject: 'tampered' } })).rejects.toMatchObject({ code: 'CONFLICT' });
    const confirmed = await confirmSupportProposal(app, scope, { proposalId, payload });
    expect(confirmed.case.origin).toBe('AGENT_CONFIRMED');
    expect((await confirmSupportProposal(app, scope, { proposalId, payload })).case.caseId).toBe(confirmed.case.caseId);
    expect(await listSupportProposals(app, scope)).toEqual([]);

    // Retention: resolved → auto-closed, closed past retention → redacted (content-free skeleton).
    await admin.query(`UPDATE support_cases SET status='RESOLVED', resolved_at=now()-interval '20 days' WHERE case_id=$1`, [confirmed.case.caseId]);
    expect((await applySupportRetention(app, storeId, now)).autoClosed).toBe(1);
    await admin.query(`UPDATE support_cases SET retention_expires_at=now()-interval '1 day' WHERE case_id=$1`, [confirmed.case.caseId]);
    expect((await applySupportRetention(app, storeId, now)).redacted).toBe(1);
    const redacted = await admin.query(`SELECT subject, customer_id, order_id FROM support_cases WHERE case_id=$1`, [confirmed.case.caseId]);
    expect(redacted.rows[0]).toEqual({ subject: '[redacted]', customer_id: null, order_id: null });
    expect((await admin.query(`SELECT count(*)::int AS n FROM support_case_messages WHERE case_id=$1`, [confirmed.case.caseId])).rows[0].n).toBe(0);
  });

  it('propagates erasure to CRM notes, segment memberships, support cases and audit references; keeps FORCE RLS isolation', async () => {
    const segment = await createSegment(app, owner, storeId, { name: 'All EUR buyers', definition: { op: 'AND', rules: [{ field: 'order_currency', value: 'EUR' }] }, idempotencyKey: 'seg-all-eur-1' });
    await evaluateSegment(app, storeId, segment.segment.segmentId, { idempotencyKey: 'eval-all-eur-1' });
    const before = await admin.query(`SELECT count(*)::int AS n FROM segment_memberships WHERE store_id=$1 AND customer_id=$2`, [storeId, customers.alice]);
    expect(before.rows[0].n).toBeGreaterThan(0);
    const req = await createPrivacyRequest(app, { storeId, type: 'erasure', origin: 'CUSTOMER', customerId: customers.alice, dedupeKey: `fl10:erasure:${customers.alice}` });
    const result = await executeErasureRequest(app, storeId, req.requestId, { client: null });
    expect(result.steps.map((s) => s.step)).toContain('CRM_SEGMENTS_SUPPORT_ERASED');
    const counts = await admin.query(
      `SELECT (SELECT count(*) FROM customer_notes WHERE store_id=$1 AND customer_id=$2)::int AS notes,
              (SELECT count(*) FROM segment_memberships WHERE store_id=$1 AND customer_id=$2)::int AS memberships,
              (SELECT count(*) FROM support_cases WHERE store_id=$1 AND customer_id=$2)::int AS cases,
              (SELECT count(*) FROM audit_logs WHERE store_id=$1 AND target_id=$2::text)::int AS audit`,
      [storeId, customers.alice],
    );
    expect(counts.rows[0]).toEqual({ notes: 0, memberships: 0, cases: 0, audit: 0 });
    const anonymized = await admin.query(`SELECT subject, status, redacted_at IS NOT NULL AS redacted FROM support_cases WHERE store_id=$1 AND customer_id IS NULL AND subject='[redacted]'`, [storeId]);
    expect(anonymized.rows.length).toBeGreaterThanOrEqual(3);
    expect((await admin.query(`SELECT count(*)::int AS n FROM support_case_internal_notes WHERE store_id=$1 AND body LIKE 'INTERNAL:%'`, [storeId])).rows[0].n).toBe(0);
    // Stale evaluation cannot resurrect the erased customer.
    expect((await evaluateSegment(app, storeId, segment.segment.segmentId, { idempotencyKey: 'eval-all-eur-2' })).memberCount).toBe(1);
    expect((await admin.query(`SELECT count(*)::int AS n FROM segment_memberships WHERE store_id=$1 AND customer_id=$2`, [storeId, customers.alice])).rows[0].n).toBe(0);
    await expect(readCustomer360(app, owner, storeId, customers.alice)).rejects.toBeInstanceOf(MerchantAccessError);

    // FORCE RLS: another store context sees none of these rows, and cannot insert into them.
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.store_id', $1, true)`, [otherStoreId]);
      for (const table of ['customer_notes', 'segment_definitions', 'segment_memberships', 'support_cases', 'support_case_messages', 'support_case_events', 'merchant_policies', 'commerce_daily_counters']) {
        const r = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE store_id=$1`, [storeId]);
        expect(r.rows[0].n, table).toBe(0);
      }
      await expect(client.query(`INSERT INTO customer_notes (store_id, customer_id, category, body) VALUES ($1,$2,'SERVICE','x')`, [storeId, customers.bob])).rejects.toThrow();
      await client.query('ROLLBACK');
      // Runtime role cannot rewrite the support audit trail.
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.store_id', $1, true)`, [storeId]);
      await expect(client.query(`DELETE FROM support_case_events WHERE store_id=$1`, [storeId])).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
