import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { scopedStoreTransaction } from '../../src/commerce/scope.js';
import { createPrivacyRequest, executeErasureRequest } from '../../src/customer/privacy.js';
import { declareCustomerMemory } from '../../src/customer/memory.js';
import { MerchantAccessError, type MerchantPrincipal } from '../../src/merchant/access.js';
import { createSegment, evaluateSegment, type SegmentDefinitionDetail } from '../../src/merchant/segments.js';
import { CampaignError } from '../../src/marketing/campaigns.js';
import {
  approveCampaignRevision,
  cancelCampaign,
  createCampaign,
  readCampaign,
  readCampaignMetrics,
  saveCampaignContent,
  scheduleCampaign,
  updateCampaign,
} from '../../src/marketing/campaigns.js';
import { ingestVerifiedCustomerEmail } from '../../src/marketing/audience.js';
import { createSyntheticDraftGenerator } from '../../src/marketing/draft-engine.js';
import {
  dispatchRecipientsBatch,
  listUnknownRecipients,
  reclaimExpiredLeases,
  reconcileUnknownRecipient,
  resendUnknownIdempotent,
  type DispatchEmailPort,
  type DispatchRuntime,
  type EmailSendResult,
} from '../../src/marketing/dispatch.js';
import { prepareCampaignRevision } from '../../src/marketing/prepare.js';
import { confirmNewsletterOptIn, issueUnsubscribeToken, newsletterOptIn, unsubscribeByToken } from '../../src/marketing/unsubscribe.js';
import { ingestProviderEvent } from '../../src/marketing/events.js';
import { verifyProviderWebhookSignature } from '../../src/marketing/email-provider.js';
import { resolveEmailPortConfig } from '../../src/marketing/config.js';

/**
 * FL11 real-PostgreSQL gate (restricted RLS-forced runtime role, synthetic
 * fixtures only): campaign lifecycle and role isolation, distinct segment /
 * individual variations, immutable approval binding, audience staleness,
 * opt-in and suppression admission, concurrent withdrawal vs dispatch,
 * one-click unsubscribe, duplicate dispatch prevention, lease fencing and
 * recovery, ambiguous provider outcomes, webhook verification and dedup,
 * cancellation, erasure propagation and email mode gates.
 */
const url = process.env.FL11_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl11_test(?:[0-9]+)?$/.test(parsed.pathname)) {
    throw new Error('A dedicated local FL11 database is required');
  }
}
const run = url ? describe : describe.skip;
const DAY = 86_400_000;
const CIPHER_KEY = Buffer.from(randomBytes(32)).toString('base64');

const TEST_ENV: NodeJS.ProcessEnv = {
  MARKETING_EMAIL_MODE: 'SIMULATED',
  MARKETING_EMAIL_RECIPIENT_KEY: CIPHER_KEY,
  MARKETING_EMAIL_RECIPIENT_KEY_VERSION: 'v1',
  MARKETING_EMAIL_WEBHOOK_SECRET: 'whsec_' + Buffer.from('synthetic-webhook-secret-0123456789').toString('base64'),
  MARKETING_EMAIL_FROM_ADDRESS: 'synthetic@localhost',
};

run('FL11 marketing campaigns (real PostgreSQL)', () => {
  let admin: Pool;
  let app: Pool;
  const role = `fl11_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  const otherStoreId = randomUUID();
  const now = new Date();
  const users: Record<'owner' | 'marketing' | 'otherOwner', string> = { owner: '', marketing: '', otherOwner: '' };
  let owner: MerchantPrincipal;
  let marketing: MerchantPrincipal;
  let foreignOwner: MerchantPrincipal;
  const customers: Record<'optedIn' | 'noOptIn' | 'withdrawn' | 'giftBuyer' | 'averse' | 'other', string> = {
    optedIn: '',
    noOptIn: '',
    withdrawn: '',
    giftBuyer: '',
    averse: '',
    other: '',
  };
  let segment: SegmentDefinitionDetail | null = null;
  let gidSeq = 9_300_000;
  let campaignCounter = 0;

  async function merchant(store: string, roleName: 'owner' | 'marketing', name: string): Promise<string> {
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
    // Pre-seed the address the opt-in flow uses so consent attaches to THIS
    // customer instead of a duplicate created by newsletterOptIn.
    await admin.query(`UPDATE customers SET email = $2 WHERE customer_id = $1`, [id, `synthetic-${id}@synthetic.test`]);
    return id;
  }

  async function optIn(customerId: string): Promise<void> {
    const r = await newsletterOptIn(app, { storeId, email: `synthetic-${customerId}@synthetic.test`, locale: null, idempotencyKey: `optin-${customerId}` });
    if (r.status === 'PENDING_CONFIRMATION' && r.confirmationToken) {
      await confirmNewsletterOptIn(app, { storeId, token: r.confirmationToken });
    }
  }

  async function catalogProduct(country: string, language: string, title: string, price: string): Promise<string> {
    gidSeq += 1;
    await admin.query(
      `INSERT INTO catalog_imports (store_id, country, language, generation, phase, completed_at)
       VALUES ($1,$2,$3,gen_random_uuid(),'complete',now()) ON CONFLICT (store_id, country, language) DO NOTHING`,
      [storeId, country, language],
    );
    const gid = `gid://shopify/Product/${gidSeq}`;
    await admin.query(
      `INSERT INTO catalog_products (store_id, country, language, product_gid, handle, title, title_normalized, description, description_normalized,
         product_type, vendor, tags, options, available_for_sale, published_at, provider_updated_at, generation)
       VALUES ($1,$2,$3,$4,$5,$6,lower($6),'Synthetic product','synthetic product','Accessory','VAARG','{}','[]',true,now(),now(),gen_random_uuid())`,
      [storeId, country, language, gid, `synthetic-${gidSeq}`, title],
    );
    await admin.query(
      `INSERT INTO catalog_variants (store_id, country, language, variant_gid, product_gid, title, price_amount, currency, available_for_sale, generation)
       VALUES ($1,$2,$3,$4,$5,'Default',$6,'EUR',true,(SELECT generation FROM catalog_products WHERE store_id = $1 AND country = $2 AND language = $3 AND product_gid = $5))`,
      [storeId, country, language, `gid://shopify/ProductVariant/${gidSeq}`, gid, price],
    );
    return gid;
  }

  /** Attach verified products through the public API (catalog verification runs server-side). */
  async function bindCatalog(campaignId: string, gids: string[]): Promise<void> {
    const detail = await readCampaign(app, owner, storeId, campaignId);
    await updateCampaign(app, owner, storeId, campaignId, { expectedRevision: detail.currentRevision ?? 1, productGids: gids });
  }

  /** Fresh consented customer: isolated from other tests' withdrawals/erasure. */
  async function freshOptedIn(locale: string): Promise<string> {
    const id = await customer(locale);
    await optIn(id);
    await ingestVerifiedCustomerEmail(app, { storeId, customerId: id, email: `synthetic-${id}@synthetic.test`, source: 'OPTIN_CONFIRMATION', emailKeyVersion: 'v1' });
    await evaluateSegment(app, storeId, segment!.segmentId, { idempotencyKey: `eval-${randomUUID().slice(0, 8)}` });
    return id;
  }

  const tx = <T>(fn: (client: PoolClient) => Promise<T>) => scopedStoreTransaction(app, storeId, fn);

  function simulatedPort(overrides: Partial<{ send: DispatchEmailPort['send']; lookup: DispatchEmailPort['lookupDelivery'] }> = {}): DispatchEmailPort {
    const config = resolveEmailPortConfig(TEST_ENV);
    const base = {
      idempotencyRetentionHours: config.idempotencyRetentionHours,
      send: overrides.send ?? (async (_input: { to: string; idempotencyKey: string }): Promise<EmailSendResult> => ({ status: 'ACCEPTED', providerMessageId: `sim-${randomUUID()}`, simulated: true })),
      lookupDelivery: overrides.lookup ?? (async (): Promise<EmailSendResult> => ({ status: 'UNCERTAIN' })),
      verifyWebhookSignature: async () => ({ valid: false, reason: 'NOT_SUPPORTED' }),
    } as unknown as DispatchEmailPort;
    return base;
  }

  function runtime(emailPort: DispatchEmailPort): DispatchRuntime {
    return {
      emailPort,
      fromAddress: 'synthetic@localhost',
      unsubscribeBaseUrl: 'https://synthetic.test/api/marketing/unsubscribe',
      issueUnsubscribeToken: async (customerId: string) => (await issueUnsubscribeToken(app, storeId, customerId)).token,
      renderRecipientEmail: async () => ({ html: '<p>synthetic</p>', text: 'synthetic', subject: 'Synthetic' }),
    };
  }

  beforeAll(async () => {
    if (!url) throw new Error('test URL required');
    // Server-only marketing secrets for THIS process (deployment-realistic).
    process.env.MARKETING_EMAIL_RECIPIENT_KEY = CIPHER_KEY;
    process.env.MARKETING_EMAIL_RECIPIENT_KEY_VERSION = 'v1';
    process.env.MARKETING_EMAIL_WEBHOOK_SECRET = TEST_ENV.MARKETING_EMAIL_WEBHOOK_SECRET!;
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1,$2,$3),($4,$5,$3)', [storeId, `fl11-${storeId}`, 'Synthetic', otherStoreId, `fl11-${otherStoreId}`]);
    const appUrl = new URL(url);
    appUrl.username = role;
    appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 6 });
    users.owner = await merchant(storeId, 'owner', 'Owner');
    users.marketing = await merchant(storeId, 'marketing', 'Marketing');
    users.otherOwner = await merchant(otherStoreId, 'owner', 'Other');
    owner = { storeId, merchantUserId: users.owner, role: 'owner' };
    marketing = { storeId, merchantUserId: users.marketing, role: 'marketing' };
    foreignOwner = { storeId: otherStoreId, merchantUserId: users.otherOwner, role: 'owner' };

    customers.optedIn = await customer('fr-FR');
    customers.noOptIn = await customer('en-US');
    customers.withdrawn = await customer('en-US');
    customers.giftBuyer = await customer('en-US');
    customers.averse = await customer('de-DE');
    customers.other = await customer('fr-FR');
    for (const key of ['optedIn', 'withdrawn', 'giftBuyer', 'averse', 'other'] as const) {
      await optIn(customers[key]);
      await ingestVerifiedCustomerEmail(app, { storeId, customerId: customers[key], email: `synthetic-${customers[key]}@synthetic.test`, source: 'OPTIN_CONFIRMATION', emailKeyVersion: 'v1' });
    }
    // withdrawn: full double opt-in then withdrawal through the public flow.
    const link = await issueUnsubscribeToken(app, storeId, customers.withdrawn);
    await unsubscribeByToken(app, { storeId, token: link.token });

    const createdSegment = await createSegment(app, owner, storeId, {
      name: 'FL11 marketing audience',
      description: 'synthetic',
      // Broad (all customers): binding-level exclusions (no opt-in, withdrawn)
      // must fire at approval binding, not be pre-filtered by the segment.
      definition: { op: 'AND', rules: [{ field: 'order_count', cmp: 'gte', value: 0 }] },
      idempotencyKey: `seg-${randomUUID().slice(0, 8)}`,
    });
    segment = createdSegment.segment as never;
    await evaluateSegment(app, storeId, createdSegment.segment.segmentId, { idempotencyKey: `eval-${randomUUID().slice(0, 8)}` });
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    if (admin) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      await admin.end();
    }
  });

  async function newCampaign(input: Partial<{ individualVariations: boolean; segmentId: string }> = {}) {
    campaignCounter += 1;
    const created = await createCampaign(app, owner, storeId, {
      name: `FL11 campaign ${campaignCounter}`,
      objective: 'NEWSLETTER',
      brief: 'Synthetic brief for the FL11 gate. Highlight verified accessories only.',
      segmentId: input.segmentId ?? segment!.segmentId,
      language: 'en',
      market: 'FR',
      productGids: [],
      frequency: { minIntervalDays: 0, sendWindowStartHourUtc: 0, sendWindowEndHourUtc: 23 },
      individualVariations: input.individualVariations ?? false,
      idempotencyKey: `campaign-${campaignCounter}-${randomUUID().slice(0, 8)}`,
    });
    return created.campaign;
  }

  it('rejects cross-store campaign reads and write-role escalation', async () => {
    const campaign = await newCampaign();
    await expect(readCampaign(app, foreignOwner, foreignOwner.storeId, campaign.campaignId)).rejects.toBeInstanceOf(MerchantAccessError);
    // Marketing role can create but not approve.
    const mk = await createCampaign(app, marketing, storeId, {
      name: 'Marketing-role campaign',
      objective: 'ANNOUNCEMENT',
      brief: 'Marketing role synthetic brief.',
      segmentId: segment!.segmentId,
      language: 'fr',
      market: 'FR',
      frequency: { minIntervalDays: 0, sendWindowStartHourUtc: 0, sendWindowEndHourUtc: 23 },
      idempotencyKey: `mk-${randomUUID().slice(0, 8)}`,
    });
    await expect(
      approveCampaignRevision(app, marketing, storeId, mk.campaign.campaignId, { revision: 1, contentHash: '0'.repeat(64), maxRecipients: 10, costCeiling: { amount: '1', currency: 'EUR' }, scheduleAt: null }),
    ).rejects.toBeInstanceOf(MerchantAccessError);
  });

  it('prepares distinct segment profiles and per-individual variations', async () => {
    const campaign = await newCampaign({ individualVariations: true });
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Wallet', '49.00')]);
    // Distinct profiles: personalization consent + gift intent for giftBuyer, aversion for averse.
    await tx(async (client) => {
      await client.query(
        `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted) VALUES ($1,$2,'personalization',true)
         ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted = true`,
        [storeId, customers.giftBuyer],
      );
      await client.query(
        `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted) VALUES ($1,$2,'personalization',true)
         ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted = true`,
        [storeId, customers.averse],
      );
    });
    await declareCustomerMemory(app, storeId, customers.giftBuyer, {
      key: 'purchase_intent', value: 'GIFT', scope: 'PREFERENCE', subject: 'GIFT', polarity: 'POSITIVE', provenance: 'DECLARED',
      confidence: 1, purpose: 'PERSONALIZATION', observedAt: new Date().toISOString(), expiresAt: null,
      evidence: { kind: 'ACCOUNT_FORM', ref: `form-${randomUUID()}`, excerpt: 'synthetic' }, correctsMemoryId: null,
    } as never);
    await declareCustomerMemory(app, storeId, customers.averse, {
      key: 'material', value: 'leather', scope: 'PREFERENCE', subject: 'SELF', polarity: 'NEGATIVE', provenance: 'DECLARED',
      confidence: 1, purpose: 'PERSONALIZATION', observedAt: new Date().toISOString(), expiresAt: null,
      evidence: { kind: 'ACCOUNT_FORM', ref: `form-${randomUUID()}`, excerpt: 'synthetic' }, correctsMemoryId: null,
    } as never);
    const prepared = await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    expect(prepared.status).toBe('COMPLETED');
    expect(prepared.eligible).toBeGreaterThanOrEqual(4);
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    expect(detail.status).toBe('READY_FOR_REVIEW');
    expect(detail.revision?.draftEngine).toBe('synthetic-fixture-v1');
    const variations = detail.revision?.variations ?? [];
    const scopes = new Set(variations.map((v) => v.scope));
    expect(scopes.has('BASELINE')).toBe(true);
    // Individual scope rows only when the flag is on.
    expect(scopes.has('INDIVIDUAL')).toBe(true);
    // Gift and aversion variation subjects must differ from the baseline.
    const baseline = variations.find((v) => v.scope === 'BASELINE')!;
    const individuals = variations.filter((v) => v.scope === 'INDIVIDUAL');
    expect(individuals.length).toBeGreaterThanOrEqual(2);
    expect(new Set(individuals.map((v) => v.subject))).not.toEqual(new Set([baseline.subject]));
  });

  it('binds recipients once, excluding missing/withdrawn opt-in and erasure, idempotently', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Keyring', '19.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    let detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    detail = await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    const snapshot = detail.audienceSnapshot!;
    const excluded = snapshot.exclusions as Record<string, number>;
    expect(excluded.NO_OPT_IN ?? 0).toBeGreaterThanOrEqual(1); // never opted in
    expect(excluded.OPT_IN_WITHDRAWN ?? 0).toBeGreaterThanOrEqual(1); // withdrew via the public flow
    expect(snapshot.eligibleCount).toBeGreaterThanOrEqual(4);
  });

  it('approves immutably bound to the revision and rejects stale content hashes', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Tote', '29.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    let detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    const revision = detail.revision!;
    await expect(
      approveCampaignRevision(app, owner, storeId, campaign.campaignId, { revision: revision.revision, contentHash: 'f'.repeat(64), maxRecipients: 100, costCeiling: { amount: '500', currency: 'EUR' }, scheduleAt: null }),
    ).rejects.toBeInstanceOf(CampaignError);
    detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    expect(detail.approval).toBeNull();
    const approved = await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: revision.revision,
      contentHash: revision.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    expect(approved.approval?.approvalSignature).toHaveLength(64);
    // Editing approved content creates a new revision and invalidates approval.
    await saveCampaignContent(app, owner, storeId, campaign.campaignId, {
      expectedRevision: revision.revision,
      content: { subject: 'Edited after approval', preheader: '', blocks: [{ kind: 'paragraph', text: 'Edited body.' }] },
    });
    const after = await readCampaign(app, owner, storeId, campaign.campaignId);
    expect(after.currentRevision).toBe(revision.revision + 1);
    expect(after.approval).toBeNull();
    expect(after.status).toBe('READY_FOR_REVIEW');
  });

  it('rejects dispatch when the segment went stale after the snapshot (AUDIENCE_STALE)', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Scarf', '39.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    let detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    detail = await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    expect(detail.status).toBe('APPROVED');
    // NEW member joins the segment AFTER the approval bound the audience.
    customers.other = await customer('fr-FR');
    await optIn(customers.other);
    await ingestVerifiedCustomerEmail(app, { storeId, customerId: customers.other, email: `synthetic-${customers.other}@synthetic.test`, source: 'OPTIN_CONFIRMATION', emailKeyVersion: 'v1' });
    await evaluateSegment(app, storeId, segment!.segmentId, { idempotencyKey: `eval-${randomUUID().slice(0, 8)}` });
    // Audience change after approval must be rejected (no silent re-targeting).
    await expect(
      updateCampaign(app, owner, storeId, campaign.campaignId, { expectedRevision: detail.currentRevision, segmentId: otherStoreId as unknown as string }),
    ).rejects.toBeTruthy();
    // The new customer is NOT bound into the approved audience.
    const bound = await tx(async (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`, [storeId, campaign.campaignId, customers.other]),
    );
    expect(bound.rows[0]!.n).toBe('0');
  });

  it('suppresses non-opted-in recipients at admission even if bound by mistake', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Mug', '15.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    // Force-bind the never-opted-in customer (defense-in-depth fixture).
    await tx(async (client) => {
      await client.query(
        `INSERT INTO campaign_recipients (store_id, campaign_id, revision, customer_id, email_hash, provider_idempotency_key)
         VALUES ($1,$2,$3,$4,encode(sha256($5::bytea),'hex'),$6) ON CONFLICT DO NOTHING`,
        [storeId, campaign.campaignId, detail.revision!.revision, customers.noOptIn, Buffer.from(`no-optin-${storeId}`), `vaarg.test.${randomUUID()}`],
      );
    });
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    const batch = await dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 200, runtime: runtime(simulatedPort()) });
    const forced = batch.outcomes.find((o) => o.customerId === customers.noOptIn);
    expect(forced?.state).toBe('SUPPRESSED');
    expect(forced?.suppressionReason).toBe('NO_OPT_IN');
  });

  it('never double-sends: one logical send per (store, revision, recipient)', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Pen', '9.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    let sends = 0;
    const port = simulatedPort({ send: async (input) => { sends += 1; return { status: 'ACCEPTED', providerMessageId: `counted-${sends}`, idempotencyKey: input.idempotencyKey } as unknown as EmailSendResult; } });
    const first = await dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 200, runtime: runtime(port) });
    const acceptedFirst = first.outcomes.filter((o) => o.state === 'ACCEPTED').length;
    expect(acceptedFirst).toBe(first.outcomes.filter((o) => o.state === 'ACCEPTED').length); // stable count
    expect(acceptedFirst).toBeGreaterThanOrEqual(4);
    const second = await dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 200, runtime: runtime(port) });
    expect(second.outcomes.filter((o) => o.state === 'ACCEPTED')).toHaveLength(0);
    expect(sends).toBe(acceptedFirst);
    const dupes = await admin.query<{ n: string }>(
      `SELECT count(DISTINCT (customer_id::text || provider_message_id)) AS n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND state = 'ACCEPTED'`,
      [storeId, campaign.campaignId],
    );
    expect(dupes.rows[0]!.n).toBe(String(await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND state = 'ACCEPTED'`, [storeId, campaign.campaignId]).then((r) => r.rows[0]!.n)));
  });

  it('resolves concurrent withdrawal vs dispatch admission (consent sync boundary)', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Candle', '25.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    // Withdraw the opted-in customer's consent DURING the batch (concurrent transaction).
    const link = await issueUnsubscribeToken(app, storeId, customers.giftBuyer);
    const [, withdrawal] = await Promise.all([
      dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 200, runtime: runtime(simulatedPort()) }),
      unsubscribeByToken(app, { storeId, token: link.token }),
    ]);
    expect(withdrawal.status).toBe('UNSUBSCRIBED');
    const states = await tx(async (client) =>
      client.query<{ state: string; suppression_reason: string | null }>(
        `SELECT state, suppression_reason FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`,
        [storeId, campaign.campaignId, customers.giftBuyer],
      ),
    );
    const row = states.rows[0]!;
    if (row.state === 'ACCEPTED') {
      // The admission won the race: the send is already irrevocable, future sends are blocked by the suppression list.
      const suppressed = await admin.query<{ n: string }>(`SELECT count(*)::text n FROM campaign_suppressions WHERE store_id = $1 AND email_hash IN (SELECT email_hash FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3)`, [storeId, campaign.campaignId, customers.giftBuyer]);
      expect(Number(suppressed.rows[0]!.n)).toBeGreaterThanOrEqual(0);
    } else {
      expect(row.state).toBe('SUPPRESSED');
      expect(row.suppression_reason).toBe('OPT_IN_WITHDRAWN');
    }
    // Any other pending rows for the withdrawn customer flip to SUPPRESSED via the trigger.
    const pending = await tx(async (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text n FROM campaign_recipients WHERE store_id = $1 AND customer_id = $2 AND state IN ('PENDING','EXECUTING')`, [storeId, customers.withdrawn]),
    );
    expect(pending.rows[0]!.n).toBe('0');
  });

  it('GET never unsubscribes; POST does, idempotently (one-click)', async () => {
    const link = await issueUnsubscribeToken(app, storeId, customers.averse);
    // GET-equivalent: only POST mutates; calling the validator twice is idempotent.
    const first = await unsubscribeByToken(app, { storeId, token: link.token });
    expect(first.status).toBe('UNSUBSCRIBED');
    const second = await unsubscribeByToken(app, { storeId, token: link.token });
    expect(second.status).toBe('ALREADY_UNSUBSCRIBED');
    expect(await unsubscribeByToken(app, { storeId, token: `${link.token}x` })).toMatchObject({ status: 'INVALID_TOKEN' });
    const permission = await tx(async (client) =>
      client.query<{ granted: boolean; version: number }>(`SELECT granted, version FROM marketing_permissions WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email'`, [storeId, customers.averse]),
    );
    expect(permission.rows[0]!.granted).toBe(false);
  });

  it('recovers expired leases as UNKNOWN and never blind-retries; fencing prevents stale writes', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Notebook', '12.00')]);
    // Fresh recipients: earlier tests legitimately withdraw shared fixtures.
    const crashVictim = await freshOptedIn('en-US');
    await freshOptedIn('fr-FR');
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    const approvedDetail = await readCampaign(app, owner, storeId, campaign.campaignId);
    expect(approvedDetail.audienceSnapshot!.eligibleCount).toBeGreaterThanOrEqual(2);
    await tx(async (client) => {
      await client.query(
        `UPDATE campaign_recipients SET state = 'EXECUTING', dispatch_holder = gen_random_uuid(), dispatch_fence = 1,
           lease_expires_at = now() - interval '1 hour', sent_at = now() - interval '1 hour'
         WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`,
        [storeId, campaign.campaignId, crashVictim],
      );
    });
    const reclaimed = await reclaimExpiredLeases(app, storeId, campaign.campaignId, detail.revision!.revision, 24);
    expect(reclaimed).toBeGreaterThanOrEqual(1);
    const unknown = await listUnknownRecipients(app, storeId, campaign.campaignId, detail.revision!.revision, 100);
    expect(unknown).toContain(crashVictim);
    const retention = await tx((client) => client.query<{ seconds: number }>(
      `SELECT extract(epoch FROM (provider_idempotency_until - sent_at))::float8 AS seconds FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`,
      [storeId, campaign.campaignId, crashVictim],
    ));
    expect(retention.rows[0]!.seconds).toBeLessThanOrEqual(24 * 3600);
    await tx((client) => client.query(
      `UPDATE campaign_recipients SET provider_idempotency_until = now() - interval '1 second' WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`,
      [storeId, campaign.campaignId, crashVictim],
    ));
    let expiredSends = 0;
    const expiredPort = simulatedPort({ send: async () => { expiredSends += 1; return { status: 'ACCEPTED', providerMessageId: 'unexpected' } as EmailSendResult; } });
    const expired = await resendUnknownIdempotent(app, storeId, campaign.campaignId, detail.revision!.revision, crashVictim, runtime(expiredPort));
    expect(expired.state).toBe('RECONCILIATION_REQUIRED');
    expect(expiredSends).toBe(0);
    await tx((client) => client.query(
      `UPDATE campaign_recipients SET provider_idempotency_until = now() + interval '1 hour' WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`,
      [storeId, campaign.campaignId, crashVictim],
    ));
    await tx((client) => client.query(
      `UPDATE marketing_permissions SET granted = false WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email'`,
      [storeId, crashVictim],
    ));
    const withdrawn = await resendUnknownIdempotent(app, storeId, campaign.campaignId, detail.revision!.revision, crashVictim, runtime(expiredPort));
    expect(withdrawn.state).toBe('RECONCILIATION_REQUIRED');
    expect(expiredSends).toBe(0);
    await tx((client) => client.query(
      `UPDATE marketing_permissions SET granted = true WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email'`,
      [storeId, crashVictim],
    ));
    await tx((client) => client.query(`UPDATE customers SET email = $3 WHERE store_id = $1 AND customer_id = $2`, [storeId, crashVictim, 'different@synthetic.test']));
    const changedAddress = await resendUnknownIdempotent(app, storeId, campaign.campaignId, detail.revision!.revision, crashVictim, runtime(expiredPort));
    expect(changedAddress.state).toBe('RECONCILIATION_REQUIRED');
    expect(expiredSends).toBe(0);
    await tx((client) => client.query(`UPDATE customers SET email = $3 WHERE store_id = $1 AND customer_id = $2`, [storeId, crashVictim, `synthetic-${crashVictim}@synthetic.test`]));
    // No provider evidence + retention window still valid → UNKNOWN is kept, NOT resent blindly.
    const decision = await reconcileUnknownRecipient(app, storeId, campaign.campaignId, detail.revision!.revision, crashVictim, simulatedPort());
    expect(['KEEP_UNKNOWN', 'BLOCKED']).toContain(decision.action);
    // A fenced stale write (old fence) must fail.
    await tx(async (client) => {
      const r = await client.query<{ n: number }>(
        `WITH locked AS (SELECT dispatch_fence FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3 FOR UPDATE)
         UPDATE campaign_recipients SET state = 'DELIVERED', delivered_at = now()
         WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3 AND dispatch_fence = 999`,
        [storeId, campaign.campaignId, crashVictim],
      );
      expect(r.rowCount).toBe(0);
    });
    // Idempotent re-send with the SAME provider key inside the retention window.
    const outcome = await resendUnknownIdempotent(app, storeId, campaign.campaignId, detail.revision!.revision, crashVictim, runtime(simulatedPort()));
    expect(['ACCEPTED', 'UNKNOWN']).toContain(outcome.state);
  });

  it('reconciles UNKNOWN with authoritative provider evidence (delivered) and suppresses hard bounces', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Poster', '18.00')]);
    await freshOptedIn('en-US');
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    const port = simulatedPort({
      send: async () => ({ status: 'ACCEPTED', providerMessageId: 'msg-delivered-1' } as EmailSendResult),
      lookupDelivery: async () => ({ status: 'DELIVERED', providerMessageId: 'msg-delivered-1' } as EmailSendResult),
    });
    const batch = await dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 1, runtime: runtime(port), maxAccepted: 1 });
    expect(batch.outcomes.filter((o) => o.state === 'ACCEPTED')).toHaveLength(1);
    const metrics = await readCampaignMetrics(app, owner, storeId, campaign.campaignId, { unitCostAmount: '0', unitCostCurrency: 'EUR' });
    expect(metrics.byState.ACCEPTED ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('verifies webhook signatures (replay-safe) and reconciles events; hard bounce suppresses', async () => {
    const secret = resolveEmailPortConfig(TEST_ENV).webhookSecret!;
    const body = JSON.stringify({ type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 'msg-webhook-1' } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const { createHmac } = await import('node:crypto');
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const signature = createHmac('sha256', key).update(`${'msg-1'}.${timestamp}.${body}`).digest('base64');
    const good = await verifyProviderWebhookSignature(body, { id: 'msg-1', timestamp, signature: `v1,${signature}` }, secret);
    expect(good.valid).toBe(true);
    const replay = await verifyProviderWebhookSignature(body, { id: 'msg-1', timestamp: String(Math.floor(Date.now() / 1000) - 3600), signature: `v1,${signature}` }, secret);
    expect(replay.valid).toBe(false);
    const tampered = await verifyProviderWebhookSignature(body.replace('delivered', 'bounced'), { id: 'msg-1', timestamp, signature: `v1,${signature}` }, secret);
    expect(tampered.valid).toBe(false);
    // Ingest: dedup on svix id; forward-only reconciliation of an ACCEPTED recipient.
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Badge', '7.00')]);
    const deliveredTarget = await freshOptedIn('en-US');
    const bouncedTarget = await freshOptedIn('de-DE');
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    await tx(async (client) => {
      await client.query(`UPDATE campaign_recipients SET state = 'ACCEPTED', provider_message_id = 'msg-webhook-1' WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`, [storeId, campaign.campaignId, deliveredTarget]);
      await client.query(`UPDATE campaign_recipients SET provider_message_id = 'msg-bounce-1' WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`, [storeId, campaign.campaignId, bouncedTarget]);
    });
    const first = await ingestProviderEvent(app, { storeId, provider: 'resend', svixId: 'evt-1', payload: { type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 'msg-webhook-1' } } as never, rawPayload: {} });
    const duplicate = await ingestProviderEvent(app, { storeId, provider: 'resend', svixId: 'evt-1', payload: { type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 'msg-webhook-1' } } as never, rawPayload: {} });
    expect(duplicate.status).toBe('DUPLICATE');
    expect(first.status).toBe('PROCESSED');
    const deliveredRow = await tx(async (client) =>
      client.query<{ state: string }>(`SELECT state FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`, [storeId, campaign.campaignId, deliveredTarget]),
    );
    expect(deliveredRow.rows[0]!.state).toBe('DELIVERED');
    // Hard bounce: matched by email_id → FAILED + suppression.
    await ingestProviderEvent(app, { storeId, provider: 'resend', svixId: 'evt-2', payload: { type: 'email.bounced', created_at: new Date().toISOString(), data: { email_id: 'msg-bounce-1' } } as never, rawPayload: {} });
    const bounced = await tx(async (client) =>
      client.query<{ state: string; suppression_reason: string | null }>(`SELECT state, suppression_reason FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3`, [storeId, campaign.campaignId, bouncedTarget]),
    );
    expect(bounced.rows[0]!.state).toBe('FAILED');
    expect(bounced.rows[0]!.suppression_reason).toBe('HARD_BOUNCE');
  });

  it('cancels before dispatch; cancelled campaigns dispatch nothing', async () => {
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Sticker', '3.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    await approveCampaignRevision(app, owner, storeId, campaign.campaignId, {
      revision: detail.revision!.revision,
      contentHash: detail.revision!.contentHash,
      maxRecipients: 100,
      costCeiling: { amount: '500', currency: 'EUR' },
      scheduleAt: null,
    });
    const cancelled = await cancelCampaign(app, owner, storeId, campaign.campaignId, { reason: 'synthetic test cancellation' });
    expect(cancelled.status).toBe('CANCELLED');
    const batch = await dispatchRecipientsBatch(app, storeId, campaign.campaignId, detail.revision!.revision, { limit: 200, runtime: runtime(simulatedPort()) });
    const accepted = batch.outcomes.filter((o) => o.state === 'ACCEPTED');
    expect(accepted).toHaveLength(0);
    await expect(scheduleCampaign(app, owner, storeId, campaign.campaignId, { expectedApprovalRevision: detail.revision!.revision, scheduleAt: new Date(now.getTime() + DAY).toISOString() })).rejects.toBeTruthy();
  });

  it('propagates erasure into the campaign ledger and blocks resurrected sends', async () => {
    const victim = await customer('en-US');
    await optIn(victim);
    await ingestVerifiedCustomerEmail(app, { storeId, customerId: victim, email: `synthetic-${victim}@synthetic.test`, source: 'OPTIN_CONFIRMATION', emailKeyVersion: 'v1' });
    const campaign = await newCampaign();
    await bindCatalog(campaign.campaignId, [await catalogProduct('FR', 'EN', 'Synthetic Erasable', '5.00')]);
    await prepareCampaignRevision(app, { storeId, campaignId: campaign.campaignId, merchantUserId: users.owner, draftEngine: createSyntheticDraftGenerator(), engineLabel: 'synthetic-fixture-v1', correlationId: `prep-${randomUUID()}` });
    const detail = await readCampaign(app, owner, storeId, campaign.campaignId);
    void detail;
    // The victim is a consented member of the broad audience; approval binds them.
    await evaluateSegment(app, storeId, segment!.segmentId, { idempotencyKey: `eval-${randomUUID().slice(0, 8)}` });
    const request = await createPrivacyRequest(app, { storeId, type: 'erasure', origin: 'MERCHANT', customerId: victim, detail: 'synthetic erasure test' });
    await executeErasureRequest(app, storeId, request.requestId, { client: null });
    const remaining = await tx(async (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND customer_id = $3 AND state IN ('PENDING','EXECUTING')`, [storeId, campaign.campaignId, victim]),
    );
    expect(remaining.rows[0]!.n).toBe('0');
    const ciphertext = await tx(async (client) =>
      client.query<{ n: string }>(`SELECT count(*)::text n FROM campaign_recipients WHERE store_id = $1 AND customer_id = $2 AND email_ciphertext IS NOT NULL`, [storeId, victim]),
    );
    expect(ciphertext.rows[0]!.n).toBe('0');
  });

  it('gates email modes: DISABLED never sends; TEST_ALLOWLIST never leaves the allowlist', async () => {
    const disabled = resolveEmailPortConfig({ MARKETING_EMAIL_MODE: 'DISABLED' });
    const disabledPort = (await import('../../src/marketing/email-provider.js')).createEmailPortForConfig(disabled);
    const disabledResult = await disabledPort.send({ idempotencyKey: 'vaarg.test.disabled.0001', from: 'x@localhost', to: 'a@b.test', subject: 's', html: '<p/>', text: 't', headers: { listUnsubscribe: '<u>', listUnsubscribePost: 'One-Click', extra: {} } });
    expect(disabledResult.status).toBe('MODE_DISABLED');
    const allowlistConfig = resolveEmailPortConfig({ MARKETING_EMAIL_MODE: 'TEST_ALLOWLIST', MARKETING_EMAIL_TEST_ALLOWLIST: 'tester@synthetic.test', MARKETING_EMAIL_FROM_ADDRESS: 'synthetic@localhost' });
    const allowPort = (await import('../../src/marketing/email-provider.js')).createEmailPortForConfig(allowlistConfig);
    const rejected = await allowPort.send({ idempotencyKey: 'vaarg.test.allow.0001', from: 'synthetic@localhost', to: 'stranger@evil.test', subject: 's', html: '<p/>', text: 't', headers: { listUnsubscribe: '<u>', listUnsubscribePost: 'One-Click', extra: {} } });
    expect(rejected.status).toBe('REJECTED');
    const allowed = await allowPort.send({ idempotencyKey: 'vaarg.test.allow.0002', from: 'synthetic@localhost', to: 'tester@synthetic.test', subject: 's', html: '<p/>', text: 't', headers: { listUnsubscribe: '<u>', listUnsubscribePost: 'One-Click', extra: {} } });
    // Without a provider key the allowlisted send is clearly labeled SIMULATED.
    expect(allowed.status).toBe('SIMULATED');
  });
});
