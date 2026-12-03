import { Body, Controller, Get, Header, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { listStorefrontRevisions, publishStorefrontRevision, readPublishedStorefront, saveStorefrontDraft } from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { correlationIdOf } from '../common/request-context.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { assertMerchantMutation, handle, principalOf } from './merchant-http.js';
import { AppError } from '@vaarg/shared';

@Controller('v1/merchant/storefront')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantStorefrontController {
  constructor(@Inject(DatabaseClient) private readonly db: DatabaseClient) {}

  @Get() @Header('Cache-Control', 'private, no-store') @RequirePermissions('settings:read')
  list(@Req() request: FastifyRequest) {
    return handle(() => listStorefrontRevisions(this.db.getPool(), principalOf(request).principal));
  }

  @Post('drafts') @Header('Cache-Control', 'private, no-store') @RequirePermissions('settings:write')
  draft(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    return handle(() => saveStorefrontDraft(this.db.getPool(), principalOf(request).principal, body));
  }

  @Post(':revision/publish') @Header('Cache-Control', 'private, no-store') @RequirePermissions('settings:write')
  publish(@Req() request: FastifyRequest, @Param('revision') revision: string) {
    assertMerchantMutation(request);
    if (!/^[1-9]\d{0,8}$/.test(revision)) throw AppError.badRequest('Invalid revision');
    return handle(() => publishStorefrontRevision(this.db.getPool(), principalOf(request).principal, Number(revision)));
  }
}

@Controller('v1/storefront')
export class PublicStorefrontController {
  constructor(@Inject(DatabaseClient) private readonly db: DatabaseClient, @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver) {}

  @Get('presentation') @Header('Cache-Control', 'no-store')
  async presentation(@Req() request: FastifyRequest) {
    const tenant = await this.tenants.resolve(request.headers.host, correlationIdOf(request));
    return { presentation: await readPublishedStorefront(this.db.getPool(), tenant.storeId) };
  }
}
