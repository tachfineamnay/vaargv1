import { Controller, Get, Header, Inject, NotFoundException, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { correlationIdOf } from '../common/request-context.js';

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

/** Authenticated storefront config (merchant workspace access). */
@Controller('v1/merchant/storefront')
export class MerchantStorefrontController {
  constructor(@Inject(TenantContextResolver) private readonly tenants: TenantContextResolver) {}

  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  async config(@Req() request: FastifyRequest) {
    return storefrontConfig(this.tenants, request);
  }
}

/** Public storefront config (storefront access, no auth). */
@Controller('v1/storefront')
export class PublicStorefrontController {
  constructor(@Inject(TenantContextResolver) private readonly tenants: TenantContextResolver) {}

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
}
