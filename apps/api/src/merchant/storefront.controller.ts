import { Body, Controller, Get, Header, Inject, NotFoundException, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { correlationIdOf } from '../common/request-context.js';
import { DatabaseClient } from '../infra/database-client.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { principalOf } from './merchant-http.js';
import {
  listStorefrontRevisions,
  publishStorefrontRevision,
  readPublishedStorefront,
  readStorefrontRevision,
  saveStorefrontDraft,
} from '@vaarg/persistence';
import { DEFAULT_BRAND_CONFIG } from '@vaarg/shared';

/**
 * Storefront configuration. The tenant is resolved from the request host
 * (verified domain registry first, static bindings as fallback) and the
 * provider configuration comes from the store's own commerce integration.
 */
async function storefrontConfig(tenants: TenantContextResolver, request: FastifyRequest) {
  const host = request.headers.host;
  if (!host) throw new NotFoundException('Host header required');
  const tenant = await tenants.resolve(host, correlationIdOf(request));
  const binding = await tenants.bindingFor(tenant);
  return {
    storeId: tenant.storeId,
    country: tenant.country,
    language: tenant.language,
    currency: tenant.currency,
    shopifyDomain: binding?.shopifyDomain,
    checkoutHosts: binding?.checkoutHosts ?? [],
    metafields: binding?.metafields ?? [],
  };
}

/**
 * Merchant Brand Studio (authenticated). Revisions, drafts and publication
 * live behind the merchant session and the settings permissions; a draft is
 * never readable by the public storefront.
 */
@Controller('v1/merchant/storefront')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantStorefrontController {
  constructor(
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
  ) {}

  /** Revision history: published revisions and unpublished drafts. */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async revisions(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return listStorefrontRevisions(this.database.getPool(), principal);
  }

  /** Tenant configuration (merchant scoped). */
  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async config(@Req() request: FastifyRequest) {
    return storefrontConfig(this.tenants, request);
  }

  /** One revision, including an unpublished draft, for the Studio preview. */
  @Get('revisions/:revision')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async revision(@Req() request: FastifyRequest, @Param('revision') revision: string) {
    const { principal } = principalOf(request);
    const parsed = Number.parseInt(revision, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new NotFoundException('Invalid revision');
    return readStorefrontRevision(this.database.getPool(), principal, parsed);
  }

  /** Save a new draft revision. Publishing is a separate, explicit action. */
  @Post('drafts')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async saveDraft(@Req() request: FastifyRequest, @Body() body: unknown) {
    const { principal } = principalOf(request);
    return saveStorefrontDraft(this.database.getPool(), principal, body);
  }

  /** Publish a revision atomically; publishing an earlier revision rolls back. */
  @Post(':revision/publish')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  async publish(@Req() request: FastifyRequest, @Param('revision') revision: string) {
    const { principal } = principalOf(request);
    const parsed = Number.parseInt(revision, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new NotFoundException('Invalid revision');
    return publishStorefrontRevision(this.database.getPool(), principal, parsed);
  }
}

/**
 * Public storefront config (storefront access, no auth). The presentation is
 * the published revision only: drafts never reach a shopper.
 */
@Controller('v1/storefront')
export class PublicStorefrontController {
  constructor(
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
  ) {}

  @Get('resolve')
  @Header('Cache-Control', 'private, no-store')
  async resolve(@Req() request: FastifyRequest) {
    return storefrontConfig(this.tenants, request);
  }

  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  async config(@Req() request: FastifyRequest) {
    return storefrontConfig(this.tenants, request);
  }

  /** The published brand configuration of the storefront behind this host. */
  @Get('presentation')
  @Header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  async presentation(@Req() request: FastifyRequest) {
    const host = request.headers.host;
    if (!host) throw new NotFoundException('Host header required');
    const tenant = await this.tenants.resolve(host, correlationIdOf(request));
    const published = await readPublishedStorefront(this.database.getPool(), tenant.storeId);
    return { presentation: published ?? DEFAULT_BRAND_CONFIG };
  }
}
