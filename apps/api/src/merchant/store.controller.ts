import { Body, Controller, Delete, Get, Header, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  completeStoreOnboarding,
  deactivateStore,
  getStoreOnboarding,
  listStoreDomains,
  listStoreMarkets,
  addStoreDomain,
  readMerchantStore,
  removeStoreDomain,
  removeStoreMarket,
  updateStoreOnboardingStep,
  upsertStoreMarket,
  verifyStoreDomain,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard } from '../identity/permissions.guard.js';
import { assertMerchantMutation, handle, principalOf, uuidParam } from './merchant-http.js';

const marketSchema = z.strictObject({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
  currency: z.string().length(3).regex(/^[A-Z]{3}$/),
  isDefault: z.boolean().default(false),
});

/**
 * Store operations of the tenant the merchant session belongs to. Every
 * route is scoped to that store: the store id never comes from the request.
 */
@Controller('v1/merchant/stores')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class StoreController {
  constructor(@Inject(DatabaseClient) private readonly database: DatabaseClient) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() request: FastifyRequest) {
    return handle(async () => {
      const { principal } = principalOf(request);
      return { store: await readMerchantStore(this.database.getPool(), principal) };
    });
  }

  @Get('domains')
  @Header('Cache-Control', 'private, no-store')
  async listDomains(@Req() request: FastifyRequest) {
    return handle(async () => {
      const { principal } = principalOf(request);
      return listStoreDomains(this.database.getPool(), principal);
    });
  }

  @Post('domains')
  @Header('Cache-Control', 'private, no-store')
  async addDomain(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return { domain: await addStoreDomain(this.database.getPool(), principal, body) };
    });
  }

  @Post('domains/:domainId/verify')
  @Header('Cache-Control', 'private, no-store')
  async verifyDomain(
    @Req() request: FastifyRequest,
    @Param('domainId') domainId: string,
    @Body() body: unknown,
  ) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      const token = z.strictObject({ token: z.string().min(16).max(512) }).parse(body).token;
      return verifyStoreDomain(this.database.getPool(), principal, uuidParam(domainId), token);
    });
  }

  @Delete('domains/:domainId')
  @Header('Cache-Control', 'private, no-store')
  async removeDomain(@Req() request: FastifyRequest, @Param('domainId') domainId: string) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return removeStoreDomain(this.database.getPool(), principal, uuidParam(domainId));
    });
  }

  @Get('markets')
  @Header('Cache-Control', 'private, no-store')
  async listMarkets(@Req() request: FastifyRequest) {
    return handle(async () => {
      const { principal } = principalOf(request);
      return listStoreMarkets(this.database.getPool(), principal);
    });
  }

  @Post('markets')
  @Header('Cache-Control', 'private, no-store')
  async upsertMarket(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return upsertStoreMarket(this.database.getPool(), principal, marketSchema.parse(body));
    });
  }

  @Delete('markets/:marketId')
  @Header('Cache-Control', 'private, no-store')
  async removeMarket(@Req() request: FastifyRequest, @Param('marketId') marketId: string) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return removeStoreMarket(this.database.getPool(), principal, uuidParam(marketId));
    });
  }

  @Get('onboarding')
  @Header('Cache-Control', 'private, no-store')
  async onboarding(@Req() request: FastifyRequest) {
    return handle(async () => {
      const { principal } = principalOf(request);
      return { onboarding: await getStoreOnboarding(this.database.getPool(), principal) };
    });
  }

  @Post('onboarding/step')
  @Header('Cache-Control', 'private, no-store')
  async updateStep(@Req() request: FastifyRequest, @Body() body: unknown) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      const input = z
        .strictObject({ step: z.string().min(1).max(64), stepData: z.record(z.string(), z.unknown()).optional() })
        .parse(body);
      return {
        onboarding: await updateStoreOnboardingStep(
          this.database.getPool(),
          principal,
          input.step,
          input.stepData ?? {},
        ),
      };
    });
  }

  @Post('onboarding/complete')
  @Header('Cache-Control', 'private, no-store')
  async completeOnboarding(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return { onboarding: await completeStoreOnboarding(this.database.getPool(), principal) };
    });
  }

  @Post('deactivate')
  @Header('Cache-Control', 'private, no-store')
  async deactivate(@Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    return handle(async () => {
      const { principal } = principalOf(request);
      return deactivateStore(this.database.getPool(), principal);
    });
  }
}
