import {
  Controller,
  Get,
  Header,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Query,
  Req,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  resolveStorefront,
  loadStorefrontBindings,
  type StorefrontBinding,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';

/**
 * Authenticated storefront config (merchant workspace access).
 */
@Controller('v1/merchant/storefront')
export class MerchantStorefrontController {
  private readonly logger = new Logger(MerchantStorefrontController.name);

  constructor(
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  private readonly bindings = loadStorefrontBindings();

  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  async config(@Req() request: FastifyRequest) {
    const host = request.headers.host;
    if (!host) throw new NotFoundException('Host header required');
    
    const binding = resolveStorefront(this.bindings, host);
    if (!binding) throw new NotFoundException('Storefront not found');
    
    return {
      storeId: binding.storeId,
      country: binding.country,
      language: binding.language,
      currency: binding.currency,
      shopifyDomain: binding.shopifyDomain,
      checkoutHosts: binding.checkoutHosts,
      metafields: binding.metafields,
    };
  }
}

/**
 * Public storefront config (storefront access, no auth).
 */
@Controller('v1/storefront')
export class PublicStorefrontController {
  private readonly logger = new Logger(PublicStorefrontController.name);

  constructor(
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  private readonly bindings = loadStorefrontBindings();

  @Get('resolve')
  @Header('Cache-Control', 'private, no-store')
  async resolve(@Req() request: FastifyRequest) {
    const host = request.headers.host;
    if (!host) throw new NotFoundException('Host header required');
    
    const binding = resolveStorefront(this.bindings, host);
    if (!binding) throw new NotFoundException('Storefront not found');
    
    return {
      storeId: binding.storeId,
      country: binding.country,
      language: binding.language,
      currency: binding.currency,
      shopifyDomain: binding.shopifyDomain,
      checkoutHosts: binding.checkoutHosts,
      metafields: binding.metafields,
    };
  }

  @Get('config')
  @Header('Cache-Control', 'private, no-store')
  async config(@Req() request: FastifyRequest) {
    const host = request.headers.host;
    if (!host) throw new NotFoundException('Host header required');
    
    const binding = resolveStorefront(this.bindings, host);
    if (!binding) throw new NotFoundException('Storefront not found');
    
    return {
      storeId: binding.storeId,
      country: binding.country,
      language: binding.language,
      currency: binding.currency,
      shopifyDomain: binding.shopifyDomain,
      checkoutHosts: binding.checkoutHosts,
      metafields: binding.metafields,
    };
  }
}
