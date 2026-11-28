import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  AppError,
  accountCallbackRequestSchema,
  accountCallbackResponseSchema,
  accountCorrectMemoryRequestSchema,
  accountDeclarePreferenceRequestSchema,
  accountLoginRequestSchema,
  accountLoginStartResponseSchema,
  accountMemoryIdParamSchema,
  accountOrderIdParamSchema,
  accountOrdersQuerySchema,
  accountLogoutResponseSchema,
  accountPersonalizationRequestSchema,
  accountPrivacyRequestSchema,
  type TenantContext,
  type VisitorSession,
} from '@vaarg/shared';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { VisitorSessionService } from '../sessions/visitor-session.service.js';
import { VISITOR_SESSION_COOKIE, clearSessionCookie, setSessionCookie } from '../common/cookies.js';
import { assertSafeCookieMutation } from '../common/csrf.js';
import { correlationIdOf, visitorCredential, type RequestCredential } from '../common/request-context.js';
import { CustomerAccountService } from './customer-account.service.js';
import { CustomerContextService, type VerifiedCustomer } from './customer-context.service.js';

const loginRequestSchema = accountLoginRequestSchema;
const ordersQuerySchema = accountOrdersQuerySchema;
const orderIdSchema = accountOrderIdParamSchema;
const memoryIdSchema = accountMemoryIdParamSchema;

interface AccountRequestContext {
  tenant: TenantContext;
  credential: RequestCredential | null;
  session: VisitorSession | null;
}

/**
 * Customer account HTTP surface (FL09). The tenant comes from the Host
 * header; the customer comes only from the verified account session bound
 * to the caller's visitor session (PostgreSQL authority). Cookie-
 * authenticated mutations are CSRF-protected. Merchant credentials are
 * never accepted here (separate auth planes).
 */
@Controller('v1/account')
export class CustomerAccountController {
  constructor(
    @Inject(CustomerAccountService) private readonly account: CustomerAccountService,
    @Inject(CustomerContextService) private readonly context: CustomerContextService,
    @Inject(VisitorSessionService) private readonly sessions: VisitorSessionService,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async overview(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const ctx = await this.resolve(request);
    return this.account.overview(ctx.tenant, ctx.session?.sessionId ?? null);
  }

  @Post('login')
  @Header('Cache-Control', 'private, no-store')
  async login(@Body() body: unknown, @Req() request: FastifyRequest) {
    const parsed = loginRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException('Invalid login request');
    const ctx = await this.resolveMutation(request);
    const session = requireSession(ctx);
    return accountLoginStartResponseSchema.parse(
      await this.account.startLogin(ctx.tenant, session.sessionId, parsed.data.returnPath),
    );
  }

  /**
   * OAuth callback relay: the storefront callback page forwards `code` and
   * `state`; the flow is bound to this exact visitor session. On success the
   * visitor session is rotated (fixation prevention) and the new token is
   * written as the HttpOnly cookie.
   */
  @Post('callback')
  @Header('Cache-Control', 'private, no-store')
  async callback(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const parsed = accountCallbackRequestSchema.safeParse(body);
    if (!parsed.success) throw AppError.badRequest('STATE_INVALID');
    const ctx = await this.resolveMutation(request);
    const session = requireSession(ctx);
    const done = await this.account.completeLogin(ctx.tenant, session.sessionId, parsed.data.code, parsed.data.state);
    if (ctx.credential) await this.sessions.forget(ctx.tenant, ctx.credential.token);
    setSessionCookie(reply, VISITOR_SESSION_COOKIE, done.sessionToken, Math.max(1000, done.sessionExpiresAt.getTime() - Date.now()));
    return accountCallbackResponseSchema.parse({ authenticated: true, returnPath: done.returnPath, linkedOrders: done.linkedOrders });
  }

  @Post('logout')
  @Header('Cache-Control', 'private, no-store')
  async logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const ctx = await this.resolveMutation(request);
    const session = requireSession(ctx);
    const scheme = process.env.NODE_ENV === 'production' ? 'https' : process.env.CUSTOMER_ACCOUNT_STOREFRONT_SCHEME === 'http' ? 'http' : 'https';
    const result = await this.account.logout(ctx.tenant, session.sessionId, `${scheme}://${ctx.tenant.host}`);
    if (ctx.credential) await this.sessions.forget(ctx.tenant, ctx.credential.token);
    clearSessionCookie(reply, VISITOR_SESSION_COOKIE);
    return accountLogoutResponseSchema.parse(result);
  }

  @Get('orders')
  @Header('Cache-Control', 'private, no-store')
  async orders(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const parsed = ordersQuerySchema.safeParse(query);
    if (!parsed.success) throw new BadRequestException('Invalid request');
    const ctx = await this.resolve(request);
    return this.account.orders(ctx.tenant, requireSession(ctx).sessionId, parsed.data.after ?? null);
  }

  @Get('orders/:orderId')
  @Header('Cache-Control', 'private, no-store')
  async order(@Param('orderId') orderId: string, @Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const id = orderIdSchema.safeParse(orderId);
    if (!id.success) throw AppError.notFound('ORDER_NOT_FOUND');
    const ctx = await this.resolve(request);
    return this.account.order(ctx.tenant, requireSession(ctx).sessionId, `gid://shopify/Order/${id.data}`);
  }

  @Get('addresses')
  @Header('Cache-Control', 'private, no-store')
  async addresses(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const ctx = await this.resolve(request);
    return this.account.addresses(ctx.tenant, requireSession(ctx).sessionId);
  }

  @Get('memory')
  @Header('Cache-Control', 'private, no-store')
  async memory(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const ctx = await this.resolve(request);
    return this.account.listMemory(ctx.tenant, await this.requireCustomer(ctx));
  }

  @Post('memory')
  @Header('Cache-Control', 'private, no-store')
  async declare(@Body() body: unknown, @Req() request: FastifyRequest) {
    const parsed = accountDeclarePreferenceRequestSchema.safeParse(body);
    if (!parsed.success) throw AppError.unprocessable(parsed.error.issues[0]?.message ?? 'INVALID_PREFERENCE');
    const ctx = await this.resolveMutation(request);
    return this.account.declarePreference(ctx.tenant, await this.requireCustomer(ctx), parsed.data);
  }

  @Post('memory/:memoryId/correct')
  @Header('Cache-Control', 'private, no-store')
  async correct(@Param('memoryId') memoryId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const id = memoryIdSchema.safeParse(memoryId);
    if (!id.success) throw AppError.notFound('MEMORY_NOT_FOUND');
    const parsed = accountCorrectMemoryRequestSchema.safeParse(body);
    if (!parsed.success) throw AppError.unprocessable(parsed.error.issues[0]?.message ?? 'INVALID_CORRECTION');
    const ctx = await this.resolveMutation(request);
    return this.account.correctMemory(ctx.tenant, await this.requireCustomer(ctx), id.data, parsed.data);
  }

  @Delete('memory/:memoryId')
  @Header('Cache-Control', 'private, no-store')
  async deleteMemory(@Param('memoryId') memoryId: string, @Req() request: FastifyRequest) {
    const id = memoryIdSchema.safeParse(memoryId);
    if (!id.success) throw AppError.notFound('MEMORY_NOT_FOUND');
    const ctx = await this.resolveMutation(request);
    return this.account.deleteMemory(ctx.tenant, await this.requireCustomer(ctx), id.data);
  }

  @Post('personalization')
  @Header('Cache-Control', 'private, no-store')
  async personalization(@Body() body: unknown, @Req() request: FastifyRequest) {
    const parsed = accountPersonalizationRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid personalization request');
    const ctx = await this.resolveMutation(request);
    return this.account.setPersonalization(ctx.tenant, await this.requireCustomer(ctx), parsed.data.granted);
  }

  @Get('export')
  @Header('Cache-Control', 'private, no-store')
  async exportData(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const ctx = await this.resolve(request);
    return this.account.exportData(ctx.tenant, await this.requireCustomer(ctx));
  }

  @Get('privacy-requests')
  @Header('Cache-Control', 'private, no-store')
  async privacyRequests(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const ctx = await this.resolve(request);
    return this.account.listPrivacyRequests(ctx.tenant, await this.requireCustomer(ctx));
  }

  @Post('privacy-requests')
  @Header('Cache-Control', 'private, no-store')
  async createPrivacyRequest(@Body() body: unknown, @Req() request: FastifyRequest) {
    const parsed = accountPrivacyRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid privacy request');
    const ctx = await this.resolveMutation(request);
    return this.account.requestPrivacyAction(ctx.tenant, await this.requireCustomer(ctx), parsed.data);
  }

  // -------------------------------------------------------------------------

  private async resolve(request: FastifyRequest): Promise<AccountRequestContext> {
    const tenant = await this.tenants.resolve(request.headers.host, correlationIdOf(request));
    request.vaarg = { ...request.vaarg, tenant };
    const credential = visitorCredential(request);
    const session = credential ? await this.sessions.current(tenant, credential.token) : null;
    return { tenant, credential, session };
  }

  private async resolveMutation(request: FastifyRequest): Promise<AccountRequestContext> {
    const ctx = await this.resolve(request);
    if (ctx.credential?.via === 'cookie') assertSafeCookieMutation(request, ctx.tenant.host);
    return ctx;
  }

  private async requireCustomer(ctx: AccountRequestContext): Promise<VerifiedCustomer> {
    const session = requireSession(ctx);
    const verified = await this.context.verifiedCustomer(ctx.tenant.storeId, session.sessionId);
    if (verified.state === 'ANONYMOUS') throw AppError.unauthorized('ANONYMOUS');
    if (verified.state === 'REAUTH_REQUIRED') throw AppError.unauthorized('REAUTH_REQUIRED');
    return verified.customer;
  }
}

function requireSession(ctx: AccountRequestContext): VisitorSession {
  if (!ctx.session) throw AppError.unauthorized('SESSION_REQUIRED');
  return ctx.session;
}

function rejectQuery(query: Record<string, unknown>): void {
  if (Object.keys(query).length) throw new BadRequestException('Invalid request');
}
