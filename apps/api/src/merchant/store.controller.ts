
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Inject,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createStore,
  getStoreById,
  getMerchantStores,
  updateStore,
  addStoreDomain,
  verifyStoreDomain,
  addStoreMarket,
  getStoreMarkets,
  inviteMerchantToStore,
  acceptStoreInvitation,
  getOnboardingSession,
  updateOnboardingStep,
  completeOnboarding,
  getStoreConfig,
  type Store,
  type StoreDomain,
  type StoreMarket,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';

const createStoreSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/),
  domain: z.string().url().optional(),
  subdomain: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/).optional(),
  defaultCountry: z.string().length(2).optional(),
  defaultLanguage: z.string().min(2).max(3).optional(),
  defaultCurrency: z.string().length(3).optional(),
});

const updateStoreSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  defaultCountry: z.string().length(2).optional(),
  defaultLanguage: z.string().min(2).max(3).optional(),
  defaultCurrency: z.string().length(3).optional(),
  activationStatus: z.enum(['pending', 'active', 'deactivated']).optional(),
  storefrontUrl: z.string().url().optional(),
  adminUrl: z.string().url().optional(),
});

const domainSchema = z.strictObject({
  domain: z.string().min(1).max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/),
  domainType: z.enum(['primary', 'subdomain', 'custom']).default('custom'),
});

const marketSchema = z.strictObject({
  country: z.string().length(2).regex(/^[A-Z]{2}$/),
  language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
  currency: z.string().length(3).regex(/^[A-Z]{3}$/),
  isDefault: z.boolean().default(false),
});

const inviteSchema = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  role: z.enum(['owner', 'admin', 'manager', 'viewer']).default('admin'),
});

const onboardingStepSchema = z.strictObject({
  step: z.string().min(1),
  stepData: z.record(z.unknown()).optional(),
});

@Controller('v1/merchant/stores')
@UseGuards(MerchantAuthGuard)
export class StoreController {
  private readonly logger = new Logger(StoreController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
  ) {}

  private db() { return this.database.getDb(); }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async create(@Req() request: FastifyRequest, @Body() body: unknown) {
    const { merchant } = (request as any).merchantPrincipal;
    const input = z.strictObject({
      name: z.string().trim().min(1).max(200),
      slug: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/),
      domain: z.string().url().optional(),
      subdomain: z.string().trim().min(1).max(120).regex(/^[a-z0-9-]+$/).optional(),
      defaultCountry: z.string().length(2).optional(),
      defaultLanguage: z.string().min(2).max(3).optional(),
      defaultCurrency: z.string().length(3).optional(),
    }).parse(body);
    
    const store = await createStore(this.db(), merchant.merchantId, input);
    return { store };
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() request: FastifyRequest) {
    const { merchant } = (request as any).merchantPrincipal;
    const stores = await getMerchantStores(this.db(), merchant.merchantId);
    return { stores };
  }

  @Get(':storeId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Param('storeId') storeId: string, @Req() request: FastifyRequest) {
    const { merchant } = (request as any).merchantPrincipal;
    const store = await getStoreById(this.db(), storeId);
    if (!store) throw new NotFoundException('Store not found');
    
    // Verify merchant has access to this store
    // In a real implementation, check merchantStoreMemberships
    return { store };
  }

  @Put(':storeId')
  @Header('Cache-Control', 'private, no-store')
  async update(@Param('storeId') storeId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const input = z.strictObject({
      name: z.string().trim().min(1).max(200).optional(),
      defaultCountry: z.string().length(2).optional(),
      defaultLanguage: z.string().min(2).max(3).optional(),
      defaultCurrency: z.string().length(3).optional(),
      activationStatus: z.enum(['pending', 'active', 'deactivated']).optional(),
      storefrontUrl: z.string().url().optional(),
      adminUrl: z.string().url().optional(),
    }).parse(body);
    
    const store = await updateStore(this.db(), storeId, input);
    return { store };
  }

  @Delete(':storeId')
  @Header('Cache-Control', 'private, no-store')
  async delete(@Param('storeId') storeId: string, @Req() request: FastifyRequest) {
    // Implementation would check ownership and deactivate
    return { deleted: true };
  }

  // Domain management
  @Get(':storeId/domains')
  @Header('Cache-Control', 'private, no-store')
  async listDomains(@Param('storeId') storeId: string) {
    // Implementation
    return { domains: [] };
  }

  @Post(':storeId/domains')
  @Header('Cache-Control', 'private, no-store')
  async addDomain(@Param('storeId') storeId: string, @Body() body: unknown) {
    const input = z.strictObject({
      domain: z.string().min(1).max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/),
      domainType: z.enum(['primary', 'subdomain', 'custom']).default('custom'),
    }).parse(body);
    
    const domain = await addStoreDomain(this.db(), storeId, input);
    return { domain };
  }

  @Post(':storeId/domains/:domainId/verify')
  @Header('Cache-Control', 'private, no-store')
  async verifyDomain(@Param('storeId') storeId: string, @Param('domainId') domainId: string, @Body() body: unknown) {
    const input = z.strictObject({ token: z.string().min(1) }).parse(body);
    await verifyStoreDomain(this.db(), domainId, input.token);
    return { verified: true };
  }

  @Delete(':storeId/domains/:domainId')
  @Header('Cache-Control', 'private, no-store')
  async removeDomain(@Param('storeId') storeId: string, @Param('domainId') domainId: string) {
    // Implementation
    return { removed: true };
  }

  // Market management
  @Get(':storeId/markets')
  @Header('Cache-Control', 'private, no-store')
  async listMarkets(@Param('storeId') storeId: string) {
    const markets = await getStoreMarkets(this.db(), storeId);
    return { markets };
  }

  @Post(':storeId/markets')
  @Header('Cache-Control', 'private, no-store')
  async addMarket(@Param('storeId') storeId: string, @Body() body: unknown) {
    const input = z.strictObject({
      country: z.string().length(2).regex(/^[A-Z]{2}$/),
      language: z.string().min(2).max(3).regex(/^[A-Z]{2,3}$/),
      currency: z.string().length(3).regex(/^[A-Z]{3}$/),
      isDefault: z.boolean().default(false),
    }).parse(body);
    
    const market = await addStoreMarket(this.db(), storeId, input);
    return { market };
  }

  @Put(':storeId/markets/:marketId')
  @Header('Cache-Control', 'private, no-store')
  async updateMarket(@Param('storeId') storeId: string, @Param('marketId') marketId: string, @Body() body: unknown) {
    // Implementation
    return { updated: true };
  }

  @Delete(':storeId/markets/:marketId')
  @Header('Cache-Control', 'private, no-store')
  async removeMarket(@Param('storeId') storeId: string, @Param('marketId') marketId: string) {
    // Implementation
    return { removed: true };
  }

  // Onboarding flow
  @Get(':storeId/onboarding')
  @Header('Cache-Control', 'private, no-store')
  async getOnboarding(@Param('storeId') storeId: string) {
    const session = await getOnboardingSession(this.db(), storeId);
    return { session };
  }

  @Post(':storeId/onboarding/step')
  @Header('Cache-Control', 'private, no-store')
  async updateStep(@Param('storeId') storeId: string, @Body() body: unknown) {
    const input = z.strictObject({
      step: z.string().min(1),
      stepData: z.record(z.unknown()).optional(),
    }).parse(body);
    
    const session = await updateOnboardingStep(this.db(), storeId, input.step, input.stepData);
    return { session };
  }

  @Post(':storeId/onboarding/complete')
  @Header('Cache-Control', 'private, no-store')
  async complete(@Param('storeId') storeId: string) {
    const session = await completeOnboarding(this.db(), storeId);
    return { session };
  }

  // Team invitations
  @Get(':storeId/invitations')
  @Header('Cache-Control', 'private, no-store')
  async listInvitations(@Param('storeId') storeId: string) {
    // Implementation
    return { invitations: [] };
  }

  @Post(':storeId/invitations')
  @Header('Cache-Control', 'private, no-store')
  async invite(@Param('storeId') storeId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const { merchant } = (request as any).merchantPrincipal;
    const input = z.strictObject({
      email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
      role: z.enum(['owner', 'admin', 'manager', 'viewer']).default('admin'),
    }).parse(body);
    
    const membership = await inviteMerchantToStore(this.db(), storeId, merchant.merchantId, input);
    return { membership };
  }

  @Post(':storeId/invitations/:invitationId/accept')
  @Header('Cache-Control', 'private, no-store')
  async acceptInvitation(@Param('storeId') storeId: string, @Param('invitationId') invitationId: string) {
    // Implementation would verify token and accept
    return { accepted: true };
  }

  // Full store config
  @Get(':storeId/config')
  @Header('Cache-Control', 'private, no-store')
  async getConfig(@Param('storeId') storeId: string) {
    const config = await getStoreConfig(this.db(), storeId);
    return { config };
  }
}
