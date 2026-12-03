import { Body, Controller, Get, Header, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { acceptMerchantInvitation, createMerchantInvitation, listMerchantInvitations, revokeMerchantInvitation } from '@vaarg/persistence';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { DatabaseClient } from '../infra/database-client.js';
import { AbuseLimitService } from '../infra/abuse-limit.service.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { correlationIdOf } from '../common/request-context.js';
import { assertSafeCookieMutation } from '../common/csrf.js';
import { assertMerchantMutation, handle, principalOf, uuidParam } from './merchant-http.js';

@Controller('v1/merchant')
export class MerchantInvitationsController {
  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(AbuseLimitService) private readonly abuse: AbuseLimitService,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  @Get('settings/team/invitations')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(MerchantAuthGuard, PermissionsGuard)
  @RequirePermissions('settings:write')
  list(@Req() request: FastifyRequest) {
    return handle(() => listMerchantInvitations(this.database.getPool(), principalOf(request).principal));
  }

  @Post('settings/team/invitations/:id/revoke')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(MerchantAuthGuard, PermissionsGuard)
  @RequirePermissions('settings:write')
  revoke(@Req() request: FastifyRequest, @Param('id') id: string) {
    assertMerchantMutation(request);
    return handle(() => revokeMerchantInvitation(this.database.getPool(), principalOf(request).principal, uuidParam(id)));
  }

  @Post('settings/team/invitations')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(MerchantAuthGuard, PermissionsGuard)
  @RequirePermissions('settings:write')
  create(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    return handle(() => createMerchantInvitation(this.database.getPool(), principalOf(request).principal, body));
  }

  @Post('auth/invitations/accept')
  @Header('Cache-Control', 'private, no-store')
  async accept(@Req() request: FastifyRequest, @Body() body: unknown) {
    const tenant = await this.tenants.resolve(request.headers.host, correlationIdOf(request));
    assertSafeCookieMutation(request, tenant.host);
    // Fastify uses forwarded IPs only under the configured trusted proxy boundary.
    await this.abuse.enforce(tenant.storeId, 'merchant_login', `invite-ip:${request.ip}`);
    return handle(() => acceptMerchantInvitation(this.database.getPool(), tenant.storeId, body));
  }
}
