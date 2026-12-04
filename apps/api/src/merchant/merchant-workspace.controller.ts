import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { BadRequestException, Body, ConflictException, Controller, Get, Header, Inject, Logger, Param, Post, Query, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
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
  saveShopifyStorefront,
  readShopifyStorefront,
  disconnectShopifyStorefront,
  saveWooCommerceCredentials,
  readWooCommerceCredentials,
  readWooCommercePage,
  normalizeWooCommerceWebsite,
  disconnectWooCommerce,
  getCommerceIntegration,
  putCommerceCredential,
  saveWordPressCredentials,
  readWordPressCredentials,
  disconnectWordPress,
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
    return record ? { status: 'CONFIGURED', website: record.website } : { status: 'NOT_CONFIGURED' };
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
    try {
      await readWooCommercePage(record, 'products', 1, 1);
      return { status: 'CONNECTED', productsRead: true };
    } catch { return { status: 'CONNECTION_FAILED' }; }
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

  @Post('settings/shopify/oauth/url')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async shopifyOAuthUrl(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const input = z.strictObject({ shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/), state: z.string().optional() }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid shop domain');
    const binding = await this.tenants.bindingFor(tenant);
    if (!binding || binding.storeId !== principal.storeId || binding.shopifyDomain !== input.data.shopDomain) throw new BadRequestException('Shop domain does not match this storefront');
    const { buildInstallUrl, generateState, createShopifyOAuthConfigFromEnv } = await import('@vaarg/persistence');
    const config = createShopifyOAuthConfigFromEnv();
    const state = input.data.state ?? generateState();
    const url = await buildInstallUrl(config, state, input.data.shopDomain);
    return { url, state };
  }

  @Post('settings/shopify/oauth/callback')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async shopifyOAuthCallback(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const input = z.strictObject({ shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/), code: z.string().min(1), state: z.string().min(1) }).safeParse(body);
    if (!input.success) throw new BadRequestException('Invalid OAuth callback');
    const binding = await this.tenants.bindingFor(tenant);
    if (!binding || binding.storeId !== principal.storeId || binding.shopifyDomain !== input.data.shopDomain) throw new BadRequestException('Shop domain does not match this storefront');
    const { completeShopifyInstallation, createShopifyOAuthConfigFromEnv, verifyOAuthCallback } = await import('@vaarg/persistence');
    const config = createShopifyOAuthConfigFromEnv();
    const webhookBaseUrl = process.env.SHOPIFY_WEBHOOK_BASE_URL ?? `https://${tenant.host}`;
    const requiredTopics = ['orders/create', 'orders/updated', 'orders/deleted', 'customers/create', 'customers/update', 'customers/delete', 'app/uninstalled'];
    const { shop, code } = verifyOAuthCallback({ shop: input.data.shopDomain, code: input.data.code, state: input.data.state }, config.apiSecret);
    const result = await completeShopifyInstallation(this.pool(), config, code, shop, webhookBaseUrl, requiredTopics, principal.storeId, { fetcher: fetch });
    return { status: 'CONNECTED', shopDomain: result.shopDomain, scopes: result.scopes };
  }



  @Get('settings/shopify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async shopifySettings(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) return { status: 'VAULT_NOT_CONFIGURED' };
    const record = await readShopifyStorefront(this.pool(), vault, principal.storeId);
    return record ? { status: record.enabled ? 'CONFIGURED' : 'DISCONNECTED', domain: record.domain, storefrontTokenType: record.storefrontTokenType } : { status: 'NOT_CONFIGURED' };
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
    if (!binding || binding.storeId !== principal.storeId || binding.shopifyDomain !== input.data.domain) throw new BadRequestException('Shop domain does not match this storefront');
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    try {
      await saveShopifyStorefront(this.pool(), vault, principal.storeId, input.data.domain, input.data.storefrontTokenType, input.data.storefrontToken);
    } catch (error) {
      if (error instanceof Error && error.message === 'COMMERCE_PROVIDER_ALREADY_ACTIVE') throw new ConflictException('Disconnect the active commerce provider first');
      throw error;
    }
    return { status: 'CONFIGURED' };
  }

  @Post('settings/shopify/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async verifyShopifySettings(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const record = await readShopifyStorefront(this.pool(), vault, principal.storeId);
    if (!record?.enabled) return { status: 'NOT_CONFIGURED' };
    try {
      const response = await fetch(`https://${record.domain}/api/2026-10/graphql.json`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', [record.storefrontTokenType === 'private' ? 'Shopify-Storefront-Private-Token' : 'X-Shopify-Storefront-Access-Token']: record.token },
        body: JSON.stringify({ query: '{ shop { name } }' }),
      });
      if (!response.ok || response.headers.get('x-shopify-api-version') !== '2026-10') return { status: 'CONNECTION_FAILED' };
      const result = z.object({ data: z.object({ shop: z.object({ name: z.string().min(1) }) }), errors: z.array(z.unknown()).max(0).optional() }).safeParse(await response.json());
      return { status: result.success ? 'CONNECTED' : 'CONNECTION_FAILED' };
    } catch { return { status: 'CONNECTION_FAILED' }; }
  }

  @Post('settings/shopify/disconnect')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async disconnectShopify(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    if (!await readShopifyStorefront(this.pool(), vault, principal.storeId)) throw new BadRequestException('Shopify integration is not merchant configured');
    await disconnectShopifyStorefront(this.pool(), principal.storeId);
    return { status: 'DISCONNECTED' };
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
  settings(@Req() request: FastifyRequest) {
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
        customerAccount: this.customers.identityDeps(principal.storeId) ? 'READY' : 'NOT_CONFIGURED',
        adminApi: this.customers.adminPort(principal.storeId) ? 'READY' : 'NOT_CONFIGURED',
        webhooks: resolveWebhookSecret(binding, process.env) ? 'READY' : 'NOT_CONFIGURED',
        hatchet,
        hermes: process.env.HERMES_ENABLED === 'true' ? 'ENABLED' : 'DISABLED',
      },
      retention: { supportClosedDays: supportClosedRetentionDays() },
    });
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
