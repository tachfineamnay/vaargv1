import { BadRequestException, Controller, Get, Header, Inject, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { CatalogService } from '../catalog/catalog.service.js';
import { correlationIdOf, merchantCredential } from '../common/request-context.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { assertMerchantMutation, principalOf } from './merchant-http.js';

/** The merchant boundary uses the same market projection and sync engine as the storefront. */
@Controller('v1/merchant/catalog')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantCatalogController {
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService) {}

  @Get('products') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:read')
  products(@Req() request: FastifyRequest, @Query() query: unknown) {
    principalOf(request);
    return this.catalog.listProductsV1(request.headers.host, correlationIdOf(request), query);
  }

  @Get('products/:handle') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:read')
  product(@Req() request: FastifyRequest, @Param('handle') handle: string) {
    principalOf(request);
    if (!/^[a-z0-9][a-z0-9-]{0,254}$/i.test(handle)) throw new BadRequestException('Invalid product');
    return this.catalog.getProductV1(request.headers.host, correlationIdOf(request), handle);
  }

  @Get('collections') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:read')
  collections(@Req() request: FastifyRequest, @Query() query: unknown) {
    principalOf(request);
    return this.catalog.listCollectionsV1(request.headers.host, correlationIdOf(request), query);
  }

  @Get('status') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:read')
  status(@Req() request: FastifyRequest) {
    principalOf(request);
    return this.catalog.statusV1(request.headers.host, correlationIdOf(request));
  }

  @Get('sync') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:sync')
  syncStatus(@Req() request: FastifyRequest) { return this.sync(request, 'status'); }

  @Post('sync') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:sync')
  syncStart(@Req() request: FastifyRequest) { return this.sync(request, 'start'); }

  @Post('sync/step') @Header('Cache-Control', 'private, no-store') @RequirePermissions('catalog:sync')
  syncStep(@Req() request: FastifyRequest) { return this.sync(request, 'step'); }

  private sync(request: FastifyRequest, action: 'status' | 'start' | 'step') {
    principalOf(request);
    if (action !== 'status') assertMerchantMutation(request);
    // CatalogService revalidates the merchant session and tenant for every command.
    const credential = merchantCredential(request);
    return this.catalog.sync(request.headers.host, credential ? `Bearer ${credential.token}` : undefined, action);
  }
}
