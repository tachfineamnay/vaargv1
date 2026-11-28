import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  confirmedConfigurationSchema,
  configurationOptionsRequestSchema,
  cartProposalConfirmationSchema,
  cartChangeRequestSchema,
  checkoutRequestSchema,
  checkoutResultSchema,
  cartAddRequestSchema,
  cartCreateRequestSchema,
  cartIdempotencyKeySchema,
  cartViewSchema,
  type TenantContext,
  type VisitorSession,
} from '@vaarg/shared';
import { CartService } from './cart.service.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { VisitorSessionService } from '../sessions/visitor-session.service.js';
import { assertSafeCookieMutation } from '../common/csrf.js';
import { correlationIdOf, visitorCredential } from '../common/request-context.js';

@Controller('v1/cart')
export class CartController {
  constructor(
    @Inject(CartService) private readonly cart: CartService,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
    @Inject(VisitorSessionService) private readonly sessions: VisitorSessionService,
  ) {}
  private async viewer(
    request: FastifyRequest,
  ): Promise<{ tenant: TenantContext; session: VisitorSession }> {
    const tenant = await this.tenants.resolve(request.headers.host, correlationIdOf(request));
    const credential = visitorCredential(request);
    if (!credential) throw new UnauthorizedException();
    const session = await this.sessions.current(tenant, credential.token);
    if (!session || session.status !== 'active') throw new UnauthorizedException();
    return { tenant, session };
  }
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async get(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    if (Object.keys(query ?? {}).length) throw new BadRequestException('Invalid request');
    const { tenant, session } = await this.viewer(request);
    return cartViewSchema.parse(await this.cart.get(tenant, session));
  }
  @Post()
  @Header('Cache-Control', 'private, no-store')
  async create(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    if (!cartCreateRequestSchema.safeParse(body ?? {}).success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid request');
    const key = cartIdempotencyKeySchema.safeParse(request.headers['idempotency-key']);
    if (!key.success) throw new BadRequestException('Idempotency key required');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return cartViewSchema.parse(await this.cart.create(tenant, session, key.data));
  }
  @Post('lines')
  @Header('Cache-Control', 'private, no-store')
  async add(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = cartAddRequestSchema.safeParse(body);
    if (!input.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid request');
    const key = cartIdempotencyKeySchema.safeParse(request.headers['idempotency-key']);
    if (!key.success) throw new BadRequestException('Idempotency key required');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return cartViewSchema.parse(await this.cart.add(tenant, session, key.data, input.data));
  }
  @Post('change')
  @Header('Cache-Control', 'private, no-store')
  async change(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = cartChangeRequestSchema.safeParse(body);
    const key = cartIdempotencyKeySchema.safeParse(request.headers['idempotency-key']);
    if (!input.success || !key.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid cart change');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return cartViewSchema.parse(await this.cart.change(tenant, session, key.data, input.data));
  }
  @Post('refresh')
  @Header('Cache-Control', 'private, no-store')
  async refresh(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    if (!cartCreateRequestSchema.safeParse(body ?? {}).success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid request');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return cartViewSchema.parse(await this.cart.refresh(tenant, session));
  }
  @Post('recover-creation')
  @Header('Cache-Control', 'private, no-store')
  async recoverCreation(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    if (!cartCreateRequestSchema.safeParse(body ?? {}).success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid request');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return cartViewSchema.parse(await this.cart.recoverCreation(tenant, session));
  }
  @Post('checkout')
  @Header('Cache-Control', 'private, no-store')
  async checkout(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = checkoutRequestSchema.safeParse(body);
    if (!input.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid checkout request');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return checkoutResultSchema.parse(await this.cart.checkout(tenant, session, input.data));
  }

  @Get('proposals')
  @Header('Cache-Control', 'private, no-store')
  async proposals(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    if (Object.keys(query ?? {}).length) throw new BadRequestException('Invalid request');
    const { tenant, session } = await this.viewer(request);
    return this.cart.proposals(tenant, session);
  }
  @Post('confirm-proposal')
  @Header('Cache-Control', 'private, no-store')
  async confirmProposal(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = cartProposalConfirmationSchema.safeParse(body);
    if (!input.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Explicit commercial confirmation required');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return this.cart.confirmProposal(tenant, session, input.data);
  }
  @Post('configuration-options')
  @Header('Cache-Control', 'private, no-store')
  async configurationOptions(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = configurationOptionsRequestSchema.safeParse(body);
    if (!input.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Invalid configuration lookup');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return this.cart.configurationOptions(tenant, session, input.data);
  }
  @Post('configure')
  @Header('Cache-Control', 'private, no-store')
  async configure(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() request: FastifyRequest,
  ) {
    const input = confirmedConfigurationSchema.safeParse(body);
    const key = cartIdempotencyKeySchema.safeParse(request.headers['idempotency-key']);
    if (!input.success || !key.success || Object.keys(query ?? {}).length)
      throw new BadRequestException('Explicit configuration confirmation required');
    const { tenant, session } = await this.viewer(request);
    if (visitorCredential(request)?.via === 'cookie')
      assertSafeCookieMutation(request, tenant.host);
    return this.cart.configure(tenant, session, key.data, input.data);
  }
}
