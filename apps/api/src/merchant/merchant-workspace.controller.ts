import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { BadRequestException, Body, ConflictException, Controller, Get, Header, Inject, Logger, Param, Post, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { FastifyRequest } from 'fastify';
import {
  buildCrmConcurrencyKey,
  merchantPolicyListResponseSchema,
  merchantSettingsResponseSchema,
  merchantWorkspaceSchema,
  segmentListResponseSchema,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
import {
  addCustomerNote,
  addSupportInternalNote,
  readMerchantDiagnostics,
  readMerchantLimits,
  reconcileStaleWorkflowExecutions,
  updateMerchantLimits,
  archiveMerchantPolicy,
  archiveSegment,
  assignSupportCase,
  createSegment,
  draftMerchantPolicy,
  listCustomerOrdersPage,
  listCustomers,
  listMerchantPolicies,
  listMerchantTeam,
  manageMerchantTeam,
  setMerchantTeamStatus,
  listSegments,
  listSupportInbox,
  merchantCreateSupportCase,
  merchantReplySupportCase,
  previewSegment,
  readCustomer360,
  readMerchantDashboard,
  readMerchantStore,
  updateMerchantStore,
  readMerchantSupportCase,
  readSegment,
  resolveWebhookSecret,
  reviseSegment,
  summarizeMarketingAudience,
  supportClosedRetentionDays,
  transitionSupportCase,
  updateSupportCase,
  verifyMerchantPolicy,
  loadCommerceCredentialVault,
  buildInstallUrl,
  createShopifyAdminClient,
  createShopifyOAuthConfigFromEnv,
  disconnectShopifyInstallation,
  inspectShopifyInstallation,
  listCommerceWebhookSubscriptions,
  persistShopifyInstallState,
  readCatalogSnapshot,
  readFreshShopifyAdminCredentials,
  readShopifyAdminCredentials,
  readShopifyCustomerAccountCredentials,
  reconcileShopifyWebhooks,
  refreshShopifyAccessToken,
  rotateCommerceCredentials,
  saveShopifyAdminCredentials,
  saveShopifyCustomerAccountCredentials,
  saveShopifyStorefront,
  readShopifyStorefront,
  saveWooCommerceCredentials,
  readWooCommerceCredentials,
  readWooCommerceBridgeStatus,
  checkWooCommercePermissions,
  readWooCommerceDiagnostics,
  saveWooCommerceDiagnostics,
  WOO_BRIDGE_MIN_VERSION,
  WOO_BRIDGE_MIN_WC_VERSION,
  readWooCommercePage,
  normalizeWooCommerceWebsite,
  disconnectWooCommerce,
  getCommerceIntegration,
  putCommerceCredential,
  saveWordPressCredentials,
  readWordPressCredentials,
  disconnectWordPress,
  SHOPIFY_DEFAULT_WEBHOOK_TOPICS,
  SHOPIFY_REQUIRED_SCOPES,
  shopifyWebhookAddress,
} from '@vaarg/persistence';

import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { DatabaseClient } from '../infra/database-client.js';
import { CustomerContextService } from '../customer/customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';
import { assertMerchantMutation, handle, principalOf, uuidParam } from './merchant-http.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';

/**
 * FL10 merchant workspace API (`/v1/merchant/*`). Separate auth plane from
 * customer sessions: only a PostgreSQL-verified merchant session for the
 * Host-resolved store reaches these handlers. Each route declares the
 * permission it needs (route guard) and the persistence layer re-checks
 * store ownership, permission and data purpose. Cookie mutations are
 * CSRF-protected. Responses are private and never cached.
 */
@Controller('v1/merchant')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantWorkspaceController {
  private readonly logger = new Logger(MerchantWorkspaceController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(CustomerContextService) private readonly customers: CustomerContextService,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  private pool() {
    return this.database.getPool();
  }

  @Get('settings/woocommerce')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async wooSettings(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) return { status: 'VAULT_NOT_CONFIGURED' };
    const record = await readWooCommerceCredentials(this.pool(), vault, principal.storeId);
    if (!record) return { status: 'NOT_CONFIGURED' };
    const diagnostics = await readWooCommerceDiagnostics(this.pool(), principal.storeId);
    return {
      status: 'CONFIGURED',
      website: record.website,
      bridge: diagnostics?.bridge ?? null,
      permissions: diagnostics?.permissions ?? null,
      bridgeRequirements: { minBridgeVersion: WOO_BRIDGE_MIN_VERSION, minWooCommerceVersion: WOO_BRIDGE_MIN_WC_VERSION },
    };
  }

  /** Downloadable bridge package (when the deployment ships the artifact). */
  @Get('settings/woocommerce/bridge/plugin')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async wooBridgePlugin(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    principalOf(request);
    const directory = process.env.WOO_BRIDGE_PACKAGE_DIR ?? join(process.cwd(), 'integrations', 'wordpress', 'vaarg-woo-commerce-bridge');
    try {
      const archive = await readFile(join(directory, 'vaarg-woo-commerce-bridge.zip'));
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', 'attachment; filename="vaarg-woo-commerce-bridge.zip"');
      return archive;
    } catch {
      throw new ServiceUnavailableException('The WooCommerce bridge package is not available in this deployment');
    }
  }

  /** Bridge package manifest: version, compatibility and install guidance. */
  @Get('settings/woocommerce/bridge/manifest')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async wooBridgeManifest(@Req() request: FastifyRequest) {
    principalOf(request);
    const directory = process.env.WOO_BRIDGE_PACKAGE_DIR ?? join(process.cwd(), 'integrations', 'wordpress', 'vaarg-woo-commerce-bridge');
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'bridge-manifest.json'), 'utf8')) as Record<string, unknown>;
      return { ...manifest, available: true };
    } catch {
      return {
        available: false,
        slug: 'vaarg-woo-commerce-bridge',
        version: WOO_BRIDGE_MIN_VERSION,
        requiresWoo: WOO_BRIDGE_MIN_WC_VERSION,
        install: 'Download the plugin ZIP, then upload it from WordPress → Plugins → Add New → Upload Plugin.',
      };
    }
  }

  @Post('settings/woocommerce')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveWooSettings(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const input = z.strictObject({ website: z.string().max(2048), consumerKey: z.string().regex(/^ck_[A-Za-z0-9]+$/).max(256), consumerSecret: z.string().regex(/^cs_[A-Za-z0-9]+$/).max(256) }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid WooCommerce configuration');
    try { normalizeWooCommerceWebsite(input.data.website); } catch { throw new BadRequestException('Invalid WooCommerce website'); }
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    try {
      await saveWooCommerceCredentials(this.pool(), vault, principal.storeId, input.data.website, input.data.consumerKey, input.data.consumerSecret);
    } catch (error) {
      if (error instanceof Error && error.message === 'COMMERCE_PROVIDER_ALREADY_ACTIVE') throw new ConflictException('Disconnect the active commerce provider first');
      throw error;
    }
    return { status: 'CONFIGURED' };
  }

  /**
   * Verify the WooCommerce installation: provider reachability, the observed
   * permission set and the checkout bridge readiness. Checkout continuity is
   * only advertised when the bridge is present and compatible.
   */
  @Post('settings/woocommerce/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async verifyWooSettings(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const record = await readWooCommerceCredentials(this.pool(), vault, principal.storeId);
    if (!record) return { status: 'NOT_CONFIGURED' };
    const [bridge, permissions] = await Promise.all([
      readWooCommerceBridgeStatus(record),
      checkWooCommercePermissions(record),
    ]);
    await saveWooCommerceDiagnostics(this.pool(), principal.storeId, { bridge, permissions });
    let productsRead = false;
    try {
      await readWooCommercePage(record, 'products', 1, 1);
      productsRead = true;
    } catch {
      productsRead = false;
    }
    return {
      status: productsRead ? 'CONNECTED' : 'CONNECTION_FAILED',
      productsRead,
      bridge,
      permissions,
      checkoutReady: bridge.readiness === 'READY',
    };
  }

  @Post('settings/woocommerce/webhook-secret')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async rotateWooWebhookSecret(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const integration = await getCommerceIntegration(this.pool(), principal.storeId, 'woocommerce');
    if (!integration?.enabled) throw new ConflictException('WooCommerce is not configured');
    const secret = randomBytes(32).toString('base64url');
    await putCommerceCredential(this.pool(), vault, principal.storeId, 'woocommerce', 'webhook_secret', secret);
    return { secret, path: `/v1/webhooks/woocommerce/${principal.storeId}` };
  }

  @Post('settings/woocommerce/disconnect')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async disconnectWooSettings(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const disconnected = await disconnectWooCommerce(this.pool(), principal.storeId);
    return { status: disconnected ? 'DISCONNECTED' : 'NOT_CONFIGURED' };
  }

  @Get('settings/wordpress')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async wordpressSettings(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) return { status: 'VAULT_NOT_CONFIGURED' };
    const record = await readWordPressCredentials(this.pool(), vault, principal.storeId);
    return record ? { status: 'CONFIGURED', website: record.website } : { status: 'NOT_CONFIGURED' };
  }

  @Post('settings/wordpress')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveWordPressSettings(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const input = z.strictObject({ website: z.string().url().regex(/^https:\/\//).max(2048), username: z.string().min(1).max(256), password: z.string().min(1).max(256) }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid WordPress configuration');
    try { normalizeWooCommerceWebsite(input.data.website); } catch { throw new BadRequestException('Invalid WordPress website'); }
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    try {
      await saveWordPressCredentials(this.pool(), vault, principal.storeId, input.data.website, input.data.username, input.data.password);
    } catch (error) {
      if (error instanceof Error && error.message === 'COMMERCE_PROVIDER_ALREADY_ACTIVE') throw new ConflictException('Disconnect the active commerce provider first');
      throw error;
    }
    return { status: 'CONFIGURED' };
  }

  @Post('settings/wordpress/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async verifyWordPressSettings(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const record = await readWordPressCredentials(this.pool(), vault, principal.storeId);
    if (!record) return { status: 'NOT_CONFIGURED' };
    try {
      const response = await fetch(record.website + '/wp-json/wp/v2/', {
        method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { accept: 'application/json', authorization: 'Basic ' + Buffer.from(record.username + ':' + record.password).toString('base64') },
      });
      if (!response.ok) return { status: 'CONNECTION_FAILED' };
      return { status: 'CONNECTED', siteRead: true };
    } catch { return { status: 'CONNECTION_FAILED' }; }
  }

  @Post('settings/wordpress/disconnect')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async disconnectWordPress(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const disconnected = await disconnectWordPress(this.pool(), principal.storeId);
    return { status: disconnected ? 'DISCONNECTED' : 'NOT_CONFIGURED' };
  }

  /**
   * Start a Shopify installation. The server creates the single-use state, so
   * the browser never supplies one, and returns the merchant authorization URL.
   */
  @Post('settings/shopify/install')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async shopifyInstall(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const input = z.strictObject({ shopDomain: z.string().max(253).optional() }).safeParse(body ?? {});
    if (!input.success) throw new BadRequestException('Invalid Shopify installation request');
    const binding = await this.tenants.bindingFor(tenant);
    const domain = (input.data.shopDomain ?? binding?.shopifyDomain ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) throw new BadRequestException('Invalid shop domain');
    if (binding?.shopifyDomain && binding.shopifyDomain !== domain) {
      throw new BadRequestException('Shop domain does not match this storefront');
    }
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    let config: ReturnType<typeof createShopifyOAuthConfigFromEnv>;
    try {
      config = createShopifyOAuthConfigFromEnv();
    } catch {
      throw new ServiceUnavailableException('Shopify app credentials are not configured');
    }
    const { state, expiresAt } = await persistShopifyInstallState(this.pool(), vault, {
      storeId: principal.storeId,
      merchantUserId: principal.merchantUserId,
      shopDomain: domain,
      scopes: config.scopes,
    });
    const url = await buildInstallUrl(config, state, domain);
    return { url, expiresAt, shopDomain: domain };
  }



  /** Full installation state: credentials, permissions, webhooks and sync. */
  @Get('settings/shopify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async shopifySettings(@Req() request: FastifyRequest) {
    const { principal, tenant } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) {
      return {
        status: 'VAULT_NOT_CONFIGURED',
        capabilities: { catalog: false, cart: false, checkout: false, customers: false, orders: false, inventory: false, pricing: false, webhooks: false },
      };
    }
    const admin = await readShopifyAdminCredentials(this.pool(), vault, principal.storeId);
    const storefront = await readShopifyStorefront(this.pool(), vault, principal.storeId);
    const customerAccount = await readShopifyCustomerAccountCredentials(this.pool(), vault, principal.storeId);
    const subscriptions = await listCommerceWebhookSubscriptions(this.pool(), principal.storeId, 'shopify');
    const catalog = await readCatalogSnapshot(
      this.pool(),
      { storeId: principal.storeId, country: tenant.country, language: tenant.language },
      3600000,
    );
    const scopes = admin?.scopes ?? [];
    const granted = new Set(scopes);
    const has = (scope: string) => granted.has(scope) || granted.has(scope.replace(/^read_/, 'write_'));
    const status = admin
      ? admin.status
      : storefront?.token
        ? 'STOREFRONT_ONLY'
        : 'NOT_CONFIGURED';
    return {
      status,
      domain: admin?.domain ?? storefront?.domain ?? null,
      shopId: admin?.shopId ?? null,
      installedAt: admin?.installedAt ?? null,
      tokenKind: admin?.tokenKind ?? null,
      tokenExpiresAt: admin?.expiresAt ?? null,
      refreshTokenExpiresAt: admin?.refreshTokenExpiresAt ?? null,
      grantedScopes: scopes,
      requiredScopes: [...SHOPIFY_REQUIRED_SCOPES],
      storefront: { configured: Boolean(storefront?.token), tokenType: storefront?.storefrontTokenType ?? null },
      customerAccount: { configured: Boolean(customerAccount) },
      webhooks: {
        configured: subscriptions.length > 0,
        count: subscriptions.length,
        topics: subscriptions.map((subscription) => subscription.topic),
      },
      catalog: { status: catalog.freshness, completedAt: catalog.completedAt?.toISOString() ?? null },
      capabilities: {
        catalog: Boolean(admin) || Boolean(storefront?.token),
        cart: Boolean(storefront?.token) && storefront?.storefrontTokenType === 'public',
        checkout: Boolean(storefront?.token) && storefront?.storefrontTokenType === 'public',
        customers: has('read_customers'),
        orders: has('read_orders'),
        inventory: has('read_inventory'),
        pricing: has('read_products'),
        webhooks: subscriptions.length > 0,
      },
    };
  }

  @Post('settings/shopify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveShopifySettings(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const input = z.strictObject({ domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/), storefrontTokenType: z.enum(['public', 'private']), storefrontToken: z.string().min(1).max(4096).regex(/^[^\s]+$/) }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid Shopify configuration');
    const binding = await this.tenants.bindingFor(tenant);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const installed = await readShopifyAdminCredentials(this.pool(), vault, principal.storeId);
    const domain = installed?.domain ?? binding?.shopifyDomain;
    if (!domain || domain !== input.data.domain) throw new BadRequestException('Shop domain does not match this storefront');
    try {
      await saveShopifyStorefront(this.pool(), vault, principal.storeId, input.data.domain, input.data.storefrontTokenType, input.data.storefrontToken);
    } catch (error) {
      if (error instanceof Error && error.message === 'COMMERCE_PROVIDER_ALREADY_ACTIVE') throw new ConflictException('Disconnect the active commerce provider first');
      if (error instanceof Error && error.message === 'INVALID_STOREFRONT_TOKEN') throw new BadRequestException('Invalid Storefront token');
      throw error;
    }
    return { status: 'CONFIGURED' };
  }

  /** Customer Account API credentials (separate from the Admin token). */
  @Post('settings/shopify/customer-account')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveShopifyCustomerAccount(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const input = z.strictObject({ clientId: z.string().min(8).max(200), clientSecret: z.string().min(8).max(512) }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid Customer Account configuration');
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    try {
      await saveShopifyCustomerAccountCredentials(this.pool(), vault, principal.storeId, input.data.clientId, input.data.clientSecret);
    } catch (error) {
      if (error instanceof Error && error.message === 'SHOPIFY_NOT_INSTALLED') throw new ConflictException('Install Shopify before configuring Customer Account');
      throw error;
    }
    return { status: 'CONFIGURED' };
  }

  /** Live diagnostics: Admin identity, granted scopes, storefront and webhooks. */
  @Post('settings/shopify/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async verifyShopifySettings(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const inspection = await inspectShopifyInstallation({
      pool: this.pool(),
      vault,
      storeId: principal.storeId,
      deps: { fetcher: fetch },
    });
    const storefront = await readShopifyStorefront(this.pool(), vault, principal.storeId);
    const subscriptions = await listCommerceWebhookSubscriptions(this.pool(), principal.storeId, 'shopify');
    const granted = new Set(inspection.scopes);
    const has = (scope: string) => granted.has(scope) || granted.has(scope.replace(/^read_/, 'write_'));
    return {
      status: inspection.connected ? 'CONNECTED' : inspection.error === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'CONNECTION_FAILED',
      admin: {
        connected: inspection.connected,
        domain: inspection.domain,
        shopId: inspection.shopId,
        scopes: inspection.scopes,
        missingScopes: inspection.missingScopes,
        error: inspection.error,
      },
      storefront: { configured: Boolean(storefront?.token), tokenType: storefront?.storefrontTokenType ?? null },
      webhooks: { configured: subscriptions.length > 0, topics: subscriptions.map((subscription) => subscription.topic) },
      capabilities: {
        catalog: inspection.connected || Boolean(storefront?.token),
        cart: Boolean(storefront?.token) && storefront?.storefrontTokenType === 'public',
        checkout: Boolean(storefront?.token) && storefront?.storefrontTokenType === 'public',
        customers: has('read_customers'),
        orders: has('read_orders'),
        inventory: has('read_inventory'),
        pricing: has('read_products'),
        webhooks: subscriptions.length > 0,
      },
    };
  }

  /** Rotate the access token with the stored refresh token. */
  @Post('settings/shopify/refresh')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async refreshShopifyToken(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const credentials = await readShopifyAdminCredentials(this.pool(), vault, principal.storeId);
    if (!credentials) throw new BadRequestException('Shopify is not installed');
    if (!credentials.refreshToken || !credentials.shopId) throw new ConflictException('REAUTH_REQUIRED');
    let config: ReturnType<typeof createShopifyOAuthConfigFromEnv>;
    try {
      config = createShopifyOAuthConfigFromEnv();
    } catch {
      throw new ServiceUnavailableException('Shopify app credentials are not configured');
    }
    const now = Date.now();
    const tokens = await refreshShopifyAccessToken(config, credentials.domain, credentials.refreshToken, { fetcher: fetch });
    await saveShopifyAdminCredentials(this.pool(), vault, principal.storeId, {
      domain: credentials.domain,
      shopId: credentials.shopId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenKind: 'offline_expiring',
      expiresAt: tokens.expiresIn ? new Date(now + tokens.expiresIn * 1000).toISOString() : null,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresIn ? new Date(now + tokens.refreshTokenExpiresIn * 1000).toISOString() : null,
      scopes: tokens.scopes.length ? tokens.scopes : credentials.scopes,
    });
    return {
      status: 'REFRESHED',
      expiresAt: tokens.expiresIn ? new Date(now + tokens.expiresIn * 1000).toISOString() : null,
    };
  }

  /** Re-register the webhooks VAARG owns. Merchant webhooks are untouched. */
  @Post('settings/shopify/webhooks/reconcile')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async reconcileShopifyWebhookSubscriptions(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const credentials = await readFreshShopifyAdminCredentials({
      pool: this.pool(),
      vault,
      storeId: principal.storeId,
      deps: { fetcher: fetch },
    });
    if (!credentials) throw new BadRequestException('Shopify is not installed');
    const client = createShopifyAdminClient(
      { domain: credentials.domain, accessToken: credentials.accessToken },
      { fetcher: fetch },
    );
    const baseUrl = process.env.SHOPIFY_WEBHOOK_BASE_URL ?? `https://${tenant.host}`;
    const result = await reconcileShopifyWebhooks(this.pool(), client, {
      storeId: principal.storeId,
      address: shopifyWebhookAddress(baseUrl, principal.storeId),
      topics: SHOPIFY_DEFAULT_WEBHOOK_TOPICS,
    });
    return { status: 'RECONCILED', created: result.created, deleted: result.deleted, retained: result.retained, topics: result.topics };
  }

  /** Re-encrypt the Shopify credentials with the active vault key. */
  @Post('settings/shopify/rotate-vault')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async rotateShopifyVault(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const rotated = await rotateCommerceCredentials(this.pool(), vault, principal.storeId, 'shopify');
    return { status: 'ROTATED', credentials: rotated };
  }

  /** Disconnect: our webhooks and credentials go, merchant data stays. */
  @Post('settings/shopify/disconnect')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async disconnectShopify(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const result = await disconnectShopifyInstallation({
      pool: this.pool(),
      vault,
      storeId: principal.storeId,
      deps: { fetcher: fetch },
    });
    return { status: result.disconnected ? 'DISCONNECTED' : 'NOT_CONFIGURED', webhooksDeleted: result.webhooksDeleted };
  }

  @Get('workspace')
  @Header('Cache-Control', 'private, no-store')
  workspace(@Req() request: FastifyRequest) {
    const { principal, identity } = principalOf(request);
    return merchantWorkspaceSchema.parse({ merchantUserId: principal.merchantUserId, role: principal.role, permissions: identity.permissions, storeId: principal.storeId });
  }

  // ------------------------------------------------------------- dashboard

  @Get('dashboard')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('metrics:read')
  dashboard(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantDashboard(this.pool(), principal, principal.storeId, query, { hermesEnabled: process.env.HERMES_ENABLED === 'true' }));
  }

  // ------------------------------------------------------------------- CRM

  @Get('customers')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  customersList(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listCustomers(this.pool(), principal, principal.storeId, query));
  }

  @Get('customers/:customerId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  customer(@Param('customerId') customerId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readCustomer360(this.pool(), principal, principal.storeId, uuidParam(customerId)));
  }

  @Get('customers/:customerId/orders')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read', 'customers:orders')
  customerOrders(@Param('customerId') customerId: string, @Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    const cursor = typeof query.cursor === 'string' ? query.cursor : undefined;
    return handle(() => listCustomerOrdersPage(this.pool(), principal, principal.storeId, uuidParam(customerId), cursor));
  }

  @Post('customers/:customerId/notes')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  addNote(@Param('customerId') customerId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => addCustomerNote(this.pool(), principal, principal.storeId, uuidParam(customerId), body));
  }

  // -------------------------------------------------------------- segments

  @Get('segments')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read')
  async segments(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => segmentListResponseSchema.parse({ segments: await listSegments(this.pool(), principal, principal.storeId, query.archived === 'true') }));
  }

  @Post('segments/preview')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read', 'customers:read')
  preview(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => previewSegment(this.pool(), principal, principal.storeId, body));
  }

  @Post('segments')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async createSegment(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const result = await handle(() => createSegment(this.pool(), principal, principal.storeId, body));
    const execution = await this.enqueueRecompute(principal.storeId, result.segment.segmentId, result.segment.revision, tenant.correlationId);
    return { segment: result.segment, created: result.created, evaluation: execution };
  }

  @Get('segments/:segmentId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read')
  segment(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
  }

  @Post('segments/:segmentId/revisions')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async revise(@Param('segmentId') segmentId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const segment = await handle(() => reviseSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId), body));
    const evaluation = await this.enqueueRecompute(principal.storeId, segment.segmentId, segment.revision, tenant.correlationId);
    return { segment, evaluation };
  }

  @Post('segments/:segmentId/archive')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  archive(@Param('segmentId') segmentId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => archiveSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId), body));
  }

  @Post('segments/:segmentId/evaluate')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async evaluate(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const segment = await handle(() => readSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
    return { evaluation: await this.enqueueRecompute(principal.storeId, segment.segmentId, segment.revision, tenant.correlationId, `manual:${Date.now()}`) };
  }

  @Get('segments/:segmentId/audience')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('audience:marketing', 'segments:read')
  audience(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => summarizeMarketingAudience(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
  }

  /**
   * Durable recomputation through Hatchet; idempotent per segment revision.
   * Fail closed: if orchestration is unavailable the segment stays stale and
   * the scheduled sweep recomputes it later (never computed in-request).
   */
  private async enqueueRecompute(storeId: string, segmentId: string, revision: number, correlationId: string, suffix = 'definition') {
    try {
      const execution = await this.workflows.submitWorkflow('vaarg.cdp.customer_segmentation', {
        storeId,
        idempotencyKey: `segment:${segmentId}:rev:${revision}:${suffix}`,
        correlationId,
        concurrencyKey: buildCrmConcurrencyKey(storeId),
        segmentId,
        reason: suffix === 'definition' ? 'DEFINITION_CHANGED' : 'MANUAL',
        maxSegments: 1,
      });
      return { status: 'QUEUED' as const, executionId: execution.executionId };
    } catch {
      this.logger.warn({ event: 'segment_recompute_deferred', storeId });
      return { status: 'DEFERRED' as const, executionId: null };
    }
  }

  // --------------------------------------------------------------- support

  @Get('support/cases')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:read')
  inbox(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listSupportInbox(this.pool(), principal, principal.storeId, query));
  }

  @Post('support/cases')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  createCase(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => merchantCreateSupportCase(this.pool(), principal, principal.storeId, body));
  }

  @Get('support/cases/:caseId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:read')
  supportCase(@Param('caseId') caseId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId)));
  }

  @Post('support/cases/:caseId/replies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  reply(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => merchantReplySupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/notes')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:internal')
  internalNote(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => addSupportInternalNote(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/transition')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  transition(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => transitionSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/assign')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:assign')
  assign(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => assignSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/update')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  update(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => updateSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  // -------------------------------------------------------------- settings

  @Get('settings/store')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  store(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantStore(this.pool(), principal));
  }

  @Post('settings/store')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  updateStore(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => updateMerchantStore(this.pool(), principal, body));
  }

  @Get('settings')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async settings(@Req() request: FastifyRequest) {
    const { principal, identity } = principalOf(request);
    const binding = this.customers.binding(principal.storeId);
    let hatchet: string;
    try {
      hatchet = this.workflows.readiness().status;
    } catch {
      hatchet = 'NOT_READY';
    }
    return merchantSettingsResponseSchema.parse({
      workspace: { merchantUserId: principal.merchantUserId, role: principal.role, permissions: identity.permissions, storeId: principal.storeId },
      integrations: {
        customerAccount: (await this.customers.identityDeps(principal.storeId)) ? 'READY' : 'NOT_CONFIGURED',
        adminApi: (await this.customers.adminPort(principal.storeId)) ? 'READY' : 'NOT_CONFIGURED',
        webhooks: resolveWebhookSecret(binding, process.env) ? 'READY' : 'NOT_CONFIGURED',
        hatchet,
        hermes: process.env.HERMES_ENABLED === 'true' ? 'ENABLED' : 'DISABLED',
      },
      retention: { supportClosedDays: supportClosedRetentionDays() },
    });
  }

  /**
   * Operational diagnostics for this tenant only: provider health, catalog
   * freshness, webhook backlog, durable job failures, AI usage and the
   * actionable states a merchant can act on.
   */
  @Get('diagnostics')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('operations:read')
  async diagnostics(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantDiagnostics(this.pool(), principal, principal.storeId));
  }

  /**
   * Close the durable job receipts of this tenant whose execution lease
   * expired. The idempotency key is kept, so the same work can be resubmitted
   * safely instead of running twice.
   */
  @Post('diagnostics/reconcile')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('operations:read')
  async reconcile(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => reconcileStaleWorkflowExecutions(this.pool(), principal.storeId));
  }

  @Get('settings/limits')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async limits(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantLimits(this.pool(), principal, principal.storeId));
  }

  @Post('settings/limits')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveLimits(@Req() request: FastifyRequest, @Body() body: unknown) {
    const { principal } = principalOf(request);
    return handle(() => updateMerchantLimits(this.pool(), principal, principal.storeId, body));
  }

  @Get('settings/team')
  @Header('Cache-Control', 'private, no-store')
  team(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listMerchantTeam(this.pool(), principal, principal.storeId));
  }

  @Get('settings/team/manage')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  manageTeam(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => manageMerchantTeam(this.pool(), principal));
  }

  @Post('settings/team/:merchantUserId/status')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  setTeamStatus(@Param('merchantUserId') memberId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => setMerchantTeamStatus(this.pool(), principal, uuidParam(memberId), body));
  }

  @Get('settings/policies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async policies(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => merchantPolicyListResponseSchema.parse({ policies: await listMerchantPolicies(this.pool(), principal, principal.storeId) }));
  }

  @Post('settings/policies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  draftPolicy(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => draftMerchantPolicy(this.pool(), principal, principal.storeId, body));
  }

  @Post('settings/policies/:policyId/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  verifyPolicy(@Param('policyId') policyId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => verifyMerchantPolicy(this.pool(), principal, principal.storeId, uuidParam(policyId), body));
  }

  @Post('settings/policies/:policyId/archive')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  archivePolicy(@Param('policyId') policyId: string, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => archiveMerchantPolicy(this.pool(), principal, principal.storeId, uuidParam(policyId)));
  }
}
