import {
  catalogV1ListSchema,
  catalogV1CollectionsResponseSchema,
  catalogV1ProductDetailResponseSchema,
  catalogV1StatusSchema,
  catalogSyncResponseSchema,
  customer360Schema,
  customerDirectoryResponseSchema,
  dashboardResponseSchema,
  marketingAudienceSummarySchema,
  merchantAuthResponseSchema,
  merchantDiagnosticsSchema,
  merchantLimitsSchema,
  merchantPolicyListResponseSchema,
  merchantPolicySchema,
  merchantSettingsResponseSchema,
  merchantSupportCaseViewSchema,
  merchantSupportInboxResponseSchema,
  merchantTeamResponseSchema,
  merchantWorkspaceSchema,
  storefrontBrandConfigSchema,
  crmNoteSchema,
  crmOrdersPageSchema,
  segmentCreateResponseSchema,
  segmentEvaluateResponseSchema,
  segmentReviseResponseSchema,
  segmentDetailSchema,
  segmentListResponseSchema,
  segmentPreviewResponseSchema,
  type SegmentGroup,
} from '@vaarg/shared';
import { StorefrontError, storefrontErrorFromResponse } from './errors';
import { z } from 'zod';

/**
 * Browser client for the FL10 merchant BFF (`/api/merchant/*`). Same-origin
 * only; the HttpOnly merchant session cookie is the only credential. Every
 * response is validated against the shared contract.
 */
export type MerchantCondition = 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'UNAVAILABLE' | 'ERROR';
export type MerchantResult<T> = { ok: true; data: T } | { ok: false; condition: MerchantCondition; error: StorefrontError };

export function merchantCondition(error: StorefrontError): MerchantCondition {
  switch (error.status) {
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 400:
    case 422:
      return 'INVALID';
    case 503:
      return 'UNAVAILABLE';
    default:
      return error.kind === 'network' || error.kind === 'timeout' ? 'UNAVAILABLE' : 'ERROR';
  }
}

async function call<T>(path: string, init: RequestInit, parse: (raw: unknown) => T): Promise<MerchantResult<T>> {
  const fail = (error: StorefrontError): MerchantResult<T> => ({ ok: false, error, condition: merchantCondition(error) });
  let response: Response;
  try {
    response = await fetch(`/api/merchant/${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch {
    return fail(new StorefrontError('network', 'Merchant service unreachable'));
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) return fail(storefrontErrorFromResponse(response.status, text));
  try {
    return { ok: true, data: parse(text ? JSON.parse(text) : null) };
  } catch {
    return fail(new StorefrontError('invalid_response', 'Merchant response failed contract validation', { status: response.status }));
  }
}

export const get = <T>(path: string, parse: (raw: unknown) => T) => call(path, { headers: { accept: 'application/json' } }, parse);
export const post = <T>(path: string, body: unknown, parse: (raw: unknown) => T) =>
  call(path, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }, parse);

export function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
}

/** Idempotency keys for create/reply actions (stable per user action). */
export function newIdempotencyKey(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

export const merchantLogin = (email: string, password: string) => post('auth/login', { email, password }, (raw) => merchantAuthResponseSchema.parse(raw));
export const merchantLogout = () => call('auth/logout', { method: 'POST', headers: { accept: 'application/json' } }, () => true);
export const getWorkspace = () => get('workspace', (raw) => merchantWorkspaceSchema.parse(raw));

// --- Brand Studio -----------------------------------------------------------
const storefrontRevisionSchema = z.object({
  id: z.string().uuid(),
  revision: z.number().int().positive(),
  status: z.string(),
  config: storefrontBrandConfigSchema,
  createdAt: z.string(),
});
const storefrontRevisionListSchema = z.object({ revisions: z.array(storefrontRevisionSchema) });
export const getStorefrontRevisions = () => get('storefront', (raw) => storefrontRevisionListSchema.parse(raw));
export const getStorefrontRevision = (revision: number) =>
  get(`storefront/revisions/${revision}`, (raw) => storefrontRevisionSchema.parse(raw));
export const saveStorefrontDraft = (config: unknown) =>
  post('storefront/drafts', config, (raw) => storefrontRevisionSchema.parse(raw));
export const publishStorefrontRevision = (revision: number) =>
  post(`storefront/${revision}/publish`, {}, (raw) => storefrontRevisionSchema.parse(raw));
export const getDashboard = (params: { from?: string; to?: string; currency?: string }) => get(`dashboard${qs(params)}`, (raw) => dashboardResponseSchema.parse(raw));
export const getMerchantDiagnostics = () => get('diagnostics', (raw) => merchantDiagnosticsSchema.parse(raw));
export const reconcileMerchantJobs = () =>
  post('diagnostics/reconcile', {}, (raw) =>
    z.strictObject({ reconciled: z.number().int().nonnegative(), executions: z.array(z.object({ executionId: z.string(), workflowName: z.string(), status: z.string() })) }).parse(raw),
  );
export const getMerchantLimits = () => get('settings/limits', (raw) => merchantLimitsSchema.parse(raw));
export const saveMerchantLimits = (limits: unknown) => post('settings/limits', limits, (raw) => merchantLimitsSchema.parse(raw));
export const listMerchantProducts = (params: { q?: string; cursor?: string; available?: string; collection?: string }) => get(`catalog/products${qs({ ...params, limit: 24 })}`, raw => catalogV1ListSchema.parse(raw));
export const listMerchantCollections = (params: { q?: string; cursor?: string }) => get(`catalog/collections${qs({ ...params, limit: 24 })}`, raw => catalogV1CollectionsResponseSchema.parse(raw));
export const getMerchantProduct = (handle: string) => get(`catalog/products/${encodeURIComponent(handle)}`, raw => catalogV1ProductDetailResponseSchema.parse(raw));
export const getMerchantCatalogStatus = () => get('catalog/status', raw => catalogV1StatusSchema.parse(raw));
export const syncMerchantCatalog = (action: 'start' | 'step') => post(action === 'start' ? 'catalog/sync' : 'catalog/sync/step', {}, raw => catalogSyncResponseSchema.parse(raw));

export const listCustomers = (params: Record<string, string | number | undefined>) => get(`customers${qs(params)}`, (raw) => customerDirectoryResponseSchema.parse(raw));
export const getCustomer = (id: string) => get(`customers/${encodeURIComponent(id)}`, (raw) => customer360Schema.parse(raw));
export const getCustomerOrders = (id: string, cursor: string) => get(`customers/${encodeURIComponent(id)}/orders${qs({ cursor })}`, (raw) => crmOrdersPageSchema.parse(raw));
export const addCustomerNote = (id: string, category: 'COMMERCIAL' | 'SERVICE', body: string) =>
  post(`customers/${encodeURIComponent(id)}/notes`, { category, body }, (raw) => crmNoteSchema.parse(raw));

export const listSegments = () => get('segments', (raw) => segmentListResponseSchema.parse(raw));
export const getSegment = (id: string) => get(`segments/${encodeURIComponent(id)}`, (raw) => segmentDetailSchema.parse(raw));
export const previewSegment = (definition: SegmentGroup) => post('segments/preview', { definition }, (raw) => segmentPreviewResponseSchema.parse(raw));
export const createSegment = (input: { name: string; description?: string; definition: SegmentGroup; idempotencyKey: string }) =>
  post('segments', input, (raw) => segmentCreateResponseSchema.parse(raw));
export const reviseSegment = (id: string, input: { name?: string; description?: string; definition: SegmentGroup; expectedRevision: number }) =>
  post(`segments/${encodeURIComponent(id)}/revisions`, input, (raw) => segmentReviseResponseSchema.parse(raw));
export const archiveSegment = (id: string, expectedRevision: number) => post(`segments/${encodeURIComponent(id)}/archive`, { expectedRevision }, (raw) => segmentDetailSchema.parse(raw));
export const evaluateSegment = (id: string) => post(`segments/${encodeURIComponent(id)}/evaluate`, {}, (raw) => segmentEvaluateResponseSchema.parse(raw));
export const getAudience = (id: string) => get(`segments/${encodeURIComponent(id)}/audience`, (raw) => marketingAudienceSummarySchema.parse(raw));

export const listSupportCases = (params: Record<string, string | number | undefined>) => get(`support/cases${qs(params)}`, (raw) => merchantSupportInboxResponseSchema.parse(raw));
export const getSupportCase = (id: string) => get(`support/cases/${encodeURIComponent(id)}`, (raw) => merchantSupportCaseViewSchema.parse(raw));
const caseAction = (id: string, action: 'replies' | 'notes' | 'transition' | 'assign' | 'update', body: unknown) =>
  post(`support/cases/${encodeURIComponent(id)}/${action}`, body, (raw) => merchantSupportCaseViewSchema.parse(raw));
export const replySupportCase = (id: string, body: string) => caseAction(id, 'replies', { body, idempotencyKey: newIdempotencyKey('reply') });
export const addSupportNote = (id: string, body: string) => caseAction(id, 'notes', { body, idempotencyKey: newIdempotencyKey('note') });
export const transitionSupportCase = (id: string, to: string, expectedVersion: number) => caseAction(id, 'transition', { to, expectedVersion });
export const assignSupportCase = (id: string, assigneeMerchantUserId: string | null, expectedVersion: number) => caseAction(id, 'assign', { assigneeMerchantUserId, expectedVersion });
export const updateSupportCase = (id: string, patch: { priority?: string; category?: string }, expectedVersion: number) => caseAction(id, 'update', { ...patch, expectedVersion });

export const getSettings = () => get('settings', (raw) => merchantSettingsResponseSchema.parse(raw));
const merchantStoreSchema = z.object({ storeId: z.string().uuid(), name: z.string(), slug: z.string(), status: z.enum(['active', 'suspended', 'archived']) });
export const getMerchantStore = () => get('settings/store', raw => merchantStoreSchema.parse(raw));
export const updateMerchantStore = (name: string) => post('settings/store', { name }, raw => merchantStoreSchema.parse(raw));
const wooBridgeSchema = z.object({
  readiness: z.enum(['READY', 'OUTDATED', 'INCOMPATIBLE', 'ABSENT', 'UNAUTHORIZED', 'UNREACHABLE']),
  bridgeVersion: z.string().nullable(),
  wooCommerceVersion: z.string().nullable(),
  minWooCommerceVersion: z.string(),
  cartLinkSupported: z.boolean(),
  checkedAt: z.string(),
  detail: z.string().nullable(),
});
const wooPermissionsSchema = z.object({
  resources: z.record(z.string(), z.enum(['READ', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'UNKNOWN'])),
  writable: z.enum(['UNKNOWN', 'LIKELY', 'NO']),
  checkedAt: z.string(),
});
const integrationStatusSchema = z.object({
  status: z.enum(['CONFIGURED', 'NOT_CONFIGURED', 'VAULT_NOT_CONFIGURED', 'DISCONNECTED']),
  domain: z.string().optional(),
  website: z.string().optional(),
  storefrontTokenType: z.enum(['public', 'private']).optional(),
  bridge: wooBridgeSchema.nullable().optional(),
  permissions: wooPermissionsSchema.nullable().optional(),
});
const integrationActionSchema = z.object({ status: z.enum(['CONFIGURED', 'CONNECTED', 'CONNECTION_FAILED', 'NOT_CONFIGURED', 'DISCONNECTED']) });
const wooVerificationSchema = z.object({
  status: z.enum(['CONNECTED', 'NOT_CONFIGURED', 'CONNECTION_FAILED']),
  productsRead: z.boolean(),
  bridge: wooBridgeSchema,
  permissions: wooPermissionsSchema,
  checkoutReady: z.boolean(),
});
export const getIntegration = (provider: 'woocommerce') => get(`settings/${provider}`, raw => integrationStatusSchema.parse(raw));
export const saveIntegration = (provider: 'woocommerce', body: unknown) => post(`settings/${provider}`, body, raw => integrationActionSchema.parse(raw));
export const verifyIntegration = (provider: 'woocommerce') => post(`settings/${provider}/verify`, {}, raw => integrationActionSchema.parse(raw));
export const disconnectWooCommerce = () => post('settings/woocommerce/disconnect', {}, raw => integrationActionSchema.parse(raw));
export const verifyWooCommerce = () => post('settings/woocommerce/verify', {}, raw => wooVerificationSchema.parse(raw));
export const getWooBridgeManifest = () =>
  get('settings/woocommerce/bridge/manifest', raw =>
    z.object({
      available: z.boolean(),
      name: z.string().optional(),
      version: z.string().optional(),
      requiresWoo: z.string().optional(),
      testedWoo: z.string().optional(),
      file: z.string().optional(),
      install: z.string().optional(),
    }).parse(raw),
  );
export const wooBridgeDownloadUrl = '/api/merchant/settings/woocommerce/bridge/plugin';

const shopifyCapabilitySchema = z.object({
  catalog: z.boolean(),
  cart: z.boolean(),
  checkout: z.boolean(),
  customers: z.boolean(),
  orders: z.boolean(),
  inventory: z.boolean(),
  pricing: z.boolean(),
  webhooks: z.boolean(),
});
const shopifyIntegrationSchema = z.object({
  status: z.enum(['CONNECTED', 'NOT_CONFIGURED', 'REAUTH_REQUIRED', 'DISCONNECTED', 'STOREFRONT_ONLY', 'VAULT_NOT_CONFIGURED']),
  domain: z.string().nullable().optional(),
  shopId: z.string().nullable().optional(),
  installedAt: z.string().nullable().optional(),
  tokenKind: z.string().nullable().optional(),
  tokenExpiresAt: z.string().nullable().optional(),
  refreshTokenExpiresAt: z.string().nullable().optional(),
  grantedScopes: z.array(z.string()).optional(),
  requiredScopes: z.array(z.string()).optional(),
  storefront: z.object({ configured: z.boolean(), tokenType: z.enum(['public', 'private']).nullable() }),
  customerAccount: z.object({ configured: z.boolean() }),
  webhooks: z.object({ configured: z.boolean(), count: z.number().optional(), topics: z.array(z.string()) }),
  catalog: z.object({ status: z.string(), completedAt: z.string().nullable() }).optional(),
  capabilities: shopifyCapabilitySchema,
});
const shopifyVerificationSchema = z.object({
  status: z.enum(['CONNECTED', 'NOT_CONFIGURED', 'CONNECTION_FAILED']),
  admin: z.object({
    connected: z.boolean(),
    domain: z.string().nullable(),
    shopId: z.string().nullable(),
    scopes: z.array(z.string()),
    missingScopes: z.array(z.string()),
    error: z.string().nullable(),
  }),
  storefront: z.object({ configured: z.boolean(), tokenType: z.enum(['public', 'private']).nullable() }),
  webhooks: z.object({ configured: z.boolean(), topics: z.array(z.string()) }),
  capabilities: shopifyCapabilitySchema,
});

export const getShopifyIntegration = () => get('settings/shopify', raw => shopifyIntegrationSchema.parse(raw));
export const installShopify = (shopDomain?: string) =>
  post('settings/shopify/install', shopDomain ? { shopDomain } : {}, raw =>
    z.object({ url: z.string().url(), expiresAt: z.string(), shopDomain: z.string() }).parse(raw),
  );
export const saveShopifyStorefront = (body: { domain: string; storefrontTokenType: 'public' | 'private'; storefrontToken: string }) =>
  post('settings/shopify', body, raw => integrationActionSchema.parse(raw));
export const saveShopifyCustomerAccount = (body: { clientId: string; clientSecret: string }) =>
  post('settings/shopify/customer-account', body, raw => integrationActionSchema.parse(raw));
export const verifyShopify = () => post('settings/shopify/verify', {}, raw => shopifyVerificationSchema.parse(raw));
export const refreshShopifyToken = () =>
  post('settings/shopify/refresh', {}, raw => z.object({ status: z.literal('REFRESHED'), expiresAt: z.string().nullable() }).parse(raw));
export const reconcileShopifyWebhooks = () =>
  post('settings/shopify/webhooks/reconcile', {}, raw =>
    z.object({ status: z.literal('RECONCILED'), created: z.number(), deleted: z.number(), retained: z.number(), topics: z.array(z.string()) }).parse(raw),
  );
export const disconnectShopify = () =>
  post('settings/shopify/disconnect', {}, raw =>
    z.object({ status: z.enum(['DISCONNECTED', 'NOT_CONFIGURED']), webhooksDeleted: z.number() }).parse(raw),
  );
export const getTeam = () => get('settings/team', (raw) => merchantTeamResponseSchema.parse(raw));
const manageableTeamSchema = z.object({ members: z.array(z.object({ merchantUserId: z.string().uuid(), displayName: z.string().nullable(), role: z.enum(['owner', 'marketing', 'support']), status: z.enum(['active', 'revoked']) })) });
export const getManageableTeam = () => get('settings/team/manage', raw => manageableTeamSchema.parse(raw));
export const setTeamMemberStatus = (id: string, status: 'active' | 'revoked') => post(`settings/team/${encodeURIComponent(id)}/status`, { status }, raw => z.object({ merchantUserId: z.string().uuid(), status: z.enum(['active', 'revoked']) }).parse(raw));
export const listPolicies = () => get('settings/policies', (raw) => merchantPolicyListResponseSchema.parse(raw));
export const draftPolicy = (input: { kind: string; locale: string; title: string; body: string }) => post('settings/policies', input, (raw) => merchantPolicySchema.parse(raw));
export const verifyPolicy = (id: string, expectedVersion: number) => post(`settings/policies/${encodeURIComponent(id)}/verify`, { expectedVersion }, (raw) => merchantPolicySchema.parse(raw));
export const archivePolicy = (id: string) => post(`settings/policies/${encodeURIComponent(id)}/archive`, {}, (raw) => merchantPolicySchema.parse(raw));

const storeSchema = z.object({ storeId: z.string().uuid(), name: z.string(), slug: z.string(), status: z.enum(['active', 'suspended', 'archived']) });
const storeDomainSchema = z.object({ domainId: z.string().uuid(), domain: z.string(), domainType: z.enum(['primary', 'subdomain', 'custom']), verificationStatus: z.enum(['pending', 'verified', 'failed']), sslStatus: z.string(), isPrimary: z.boolean(), createdAt: z.string() });
const storeMarketSchema = z.object({ marketId: z.string().uuid(), country: z.string().length(2), language: z.string(), currency: z.string().length(3), isDefault: z.boolean(), status: z.string() });
const storeOnboardingSchema = z.object({ sessionId: z.string().uuid(), currentStep: z.string(), completedSteps: z.array(z.string()), stepData: z.record(z.string(), z.unknown()), status: z.string(), updatedAt: z.string() });
export const registerStore = (input: { email: string; password: string; displayName?: string; name: string; slug: string; defaultMarket?: { country: string; language: string; currency: string } }) =>
  post('auth/register', input, raw => z.object({ storeId: z.string().uuid(), slug: z.string(), host: z.string(), email: z.string().email() }).parse(raw));
export const getStore = () => get('stores', raw => z.object({ store: storeSchema }).parse(raw).store);
export const listStoreDomains = () => get('stores/domains', raw => z.object({ domains: z.array(storeDomainSchema) }).parse(raw).domains);
export const addStoreDomain = (input: { domain: string; domainType?: 'primary' | 'subdomain' | 'custom' }) =>
  post('stores/domains', input, raw => z.object({ domain: storeDomainSchema.extend({ verificationHost: z.string(), verificationToken: z.string() }) }).parse(raw).domain);
export const verifyStoreDomain = (domainId: string, token: string) =>
  post('stores/domains/' + encodeURIComponent(domainId) + '/verify', { token }, raw => z.object({ domain: storeDomainSchema, verified: z.boolean() }).parse(raw));
export const listStoreMarkets = () => get('stores/markets', raw => z.object({ markets: z.array(storeMarketSchema) }).parse(raw).markets);
export const upsertStoreMarket = (input: { country: string; language: string; currency: string; isDefault?: boolean }) =>
  post('stores/markets', input, raw => z.object({ market: storeMarketSchema }).parse(raw).market);
export const getStoreOnboarding = () => get('stores/onboarding', raw => z.object({ onboarding: storeOnboardingSchema }).parse(raw).onboarding);
export const updateStoreOnboardingStep = (step: string, stepData?: Record<string, unknown>) =>
  post('stores/onboarding/step', { step, ...(stepData ? { stepData } : {}) }, raw => z.object({ onboarding: storeOnboardingSchema }).parse(raw).onboarding);
export const completeStoreOnboarding = () =>
  post('stores/onboarding/complete', {}, raw => z.object({ onboarding: storeOnboardingSchema }).parse(raw).onboarding);

