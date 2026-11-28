import { BadRequestException, Body, Controller, Get, Header, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AppError, supportProposalListResponseSchema, type TenantContext, type VisitorSession } from '@vaarg/shared';
import {
  confirmSupportProposal,
  createCustomerSupportCase,
  customerEscalateSupportCase,
  customerReopenSupportCase,
  customerReplySupportCase,
  listCustomerSupportCases,
  listSupportProposals,
  readCustomerSupportCase,
} from '@vaarg/persistence';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { VisitorSessionService } from '../sessions/visitor-session.service.js';
import { assertSafeCookieMutation } from '../common/csrf.js';
import { correlationIdOf, visitorCredential, type RequestCredential } from '../common/request-context.js';
import { CustomerContextService } from './customer-context.service.js';
import { handle, uuidParam } from '../merchant/merchant-http.js';

interface SupportRequestContext {
  tenant: TenantContext;
  credential: RequestCredential | null;
  session: VisitorSession | null;
}

/**
 * FL10 customer support (`/v1/account/support`). Access derives ONLY from
 * the verified customer bound to the caller's AUTHENTICATED account session
 * (FL09); an order number or email never authorizes anything. Customer
 * payloads never contain internal notes, assignees or audit actors.
 * Agent proposals are only executed through explicit confirmation here.
 */
@Controller('v1/account/support')
export class CustomerSupportController {
  constructor(
    @Inject(CustomerContextService) private readonly context: CustomerContextService,
    @Inject(VisitorSessionService) private readonly sessions: VisitorSessionService,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    rejectQuery(query);
    const { tenant, customerId } = await this.customer(request, false);
    return handle(() => listCustomerSupportCases(this.context.pool(), tenant.storeId, customerId));
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async create(@Body() body: unknown, @Req() request: FastifyRequest) {
    const { tenant, customerId } = await this.customer(request, true);
    return handle(() => createCustomerSupportCase(this.context.pool(), tenant.storeId, customerId, body));
  }

  @Get('proposals')
  @Header('Cache-Control', 'private, no-store')
  async proposals(@Req() request: FastifyRequest) {
    const { tenant, customerId, sessionId } = await this.customer(request, false);
    return handle(async () =>
      supportProposalListResponseSchema.parse({ proposals: await listSupportProposals(this.context.pool(), { storeId: tenant.storeId, sessionId, customerId }) }),
    );
  }

  @Post('proposals/confirm')
  @Header('Cache-Control', 'private, no-store')
  async confirm(@Body() body: unknown, @Req() request: FastifyRequest) {
    const { tenant, customerId, sessionId } = await this.customer(request, true);
    return handle(() => confirmSupportProposal(this.context.pool(), { storeId: tenant.storeId, sessionId, customerId }, body));
  }

  @Get(':caseId')
  @Header('Cache-Control', 'private, no-store')
  async read(@Param('caseId') caseId: string, @Req() request: FastifyRequest) {
    const { tenant, customerId } = await this.customer(request, false);
    return handle(() => readCustomerSupportCase(this.context.pool(), tenant.storeId, customerId, uuidParam(caseId)));
  }

  @Post(':caseId/replies')
  @Header('Cache-Control', 'private, no-store')
  async reply(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const { tenant, customerId } = await this.customer(request, true);
    return handle(() => customerReplySupportCase(this.context.pool(), tenant.storeId, customerId, uuidParam(caseId), body));
  }

  @Post(':caseId/escalate')
  @Header('Cache-Control', 'private, no-store')
  async escalate(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const { tenant, customerId } = await this.customer(request, true);
    return handle(() => customerEscalateSupportCase(this.context.pool(), tenant.storeId, customerId, uuidParam(caseId), body));
  }

  @Post(':caseId/reopen')
  @Header('Cache-Control', 'private, no-store')
  async reopen(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    const { tenant, customerId } = await this.customer(request, true);
    return handle(() => customerReopenSupportCase(this.context.pool(), tenant.storeId, customerId, uuidParam(caseId), body));
  }

  private async customer(request: FastifyRequest, mutation: boolean): Promise<{ tenant: TenantContext; customerId: string; sessionId: string }> {
    const ctx = await this.resolve(request);
    if (mutation && ctx.credential?.via === 'cookie') assertSafeCookieMutation(request, ctx.tenant.host);
    if (!ctx.session) throw AppError.unauthorized('SESSION_REQUIRED');
    const verified = await this.context.verifiedCustomer(ctx.tenant.storeId, ctx.session.sessionId);
    if (verified.state === 'ANONYMOUS') throw AppError.unauthorized('ANONYMOUS');
    if (verified.state === 'REAUTH_REQUIRED') throw AppError.unauthorized('REAUTH_REQUIRED');
    return { tenant: ctx.tenant, customerId: verified.customer.customerId, sessionId: ctx.session.sessionId };
  }

  private async resolve(request: FastifyRequest): Promise<SupportRequestContext> {
    const tenant = await this.tenants.resolve(request.headers.host, correlationIdOf(request));
    request.vaarg = { ...request.vaarg, tenant };
    const credential = visitorCredential(request);
    const session = credential ? await this.sessions.current(tenant, credential.token) : null;
    return { tenant, credential, session };
  }
}

function rejectQuery(query: Record<string, unknown>): void {
  if (Object.keys(query).length) throw new BadRequestException('Invalid request');
}
