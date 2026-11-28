import { Body, Controller, Get, Header, Inject, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  buildCrmConcurrencyKey,
  merchantPolicyListResponseSchema,
  merchantSettingsResponseSchema,
  merchantWorkspaceSchema,
  segmentListResponseSchema,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
import {
  addCustomerNote,
  addSupportInternalNote,
  archiveMerchantPolicy,
  archiveSegment,
  assignSupportCase,
  createSegment,
  draftMerchantPolicy,
  listCustomerOrdersPage,
  listCustomers,
  listMerchantPolicies,
  listMerchantTeam,
  listSegments,
  listSupportInbox,
  merchantCreateSupportCase,
  merchantReplySupportCase,
  previewSegment,
  readCustomer360,
  readMerchantDashboard,
  readMerchantSupportCase,
  readSegment,
  resolveWebhookSecret,
  reviseSegment,
  summarizeMarketingAudience,
  supportClosedRetentionDays,
  transitionSupportCase,
  updateSupportCase,
  verifyMerchantPolicy,
} from '@vaarg/persistence';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { DatabaseClient } from '../infra/database-client.js';
import { CustomerContextService } from '../customer/customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';
import { assertMerchantMutation, handle, principalOf, uuidParam } from './merchant-http.js';

/**
 * FL10 merchant workspace API (`/v1/merchant/*`). Separate auth plane from
 * customer sessions: only a PostgreSQL-verified merchant session for the
 * Host-resolved store reaches these handlers. Each route declares the
 * permission it needs (route guard) and the persistence layer re-checks
 * store ownership, permission and data purpose. Cookie mutations are
 * CSRF-protected. Responses are private and never cached.
 */
@Controller('v1/merchant')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantWorkspaceController {
  private readonly logger = new Logger(MerchantWorkspaceController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(CustomerContextService) private readonly customers: CustomerContextService,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
  ) {}

  private pool() {
    return this.database.getPool();
  }

  @Get('workspace')
  @Header('Cache-Control', 'private, no-store')
  workspace(@Req() request: FastifyRequest) {
    const { principal, identity } = principalOf(request);
    return merchantWorkspaceSchema.parse({ merchantUserId: principal.merchantUserId, role: principal.role, permissions: identity.permissions, storeId: principal.storeId });
  }

  // ------------------------------------------------------------- dashboard

  @Get('dashboard')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('metrics:read')
  dashboard(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantDashboard(this.pool(), principal, principal.storeId, query, { hermesEnabled: process.env.HERMES_ENABLED === 'true' }));
  }

  // ------------------------------------------------------------------- CRM

  @Get('customers')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  customersList(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listCustomers(this.pool(), principal, principal.storeId, query));
  }

  @Get('customers/:customerId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  customer(@Param('customerId') customerId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readCustomer360(this.pool(), principal, principal.storeId, uuidParam(customerId)));
  }

  @Get('customers/:customerId/orders')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read', 'customers:orders')
  customerOrders(@Param('customerId') customerId: string, @Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    const cursor = typeof query.cursor === 'string' ? query.cursor : undefined;
    return handle(() => listCustomerOrdersPage(this.pool(), principal, principal.storeId, uuidParam(customerId), cursor));
  }

  @Post('customers/:customerId/notes')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('customers:read')
  addNote(@Param('customerId') customerId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => addCustomerNote(this.pool(), principal, principal.storeId, uuidParam(customerId), body));
  }

  // -------------------------------------------------------------- segments

  @Get('segments')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read')
  async segments(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => segmentListResponseSchema.parse({ segments: await listSegments(this.pool(), principal, principal.storeId, query.archived === 'true') }));
  }

  @Post('segments/preview')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read', 'customers:read')
  preview(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => previewSegment(this.pool(), principal, principal.storeId, body));
  }

  @Post('segments')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async createSegment(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const result = await handle(() => createSegment(this.pool(), principal, principal.storeId, body));
    const execution = await this.enqueueRecompute(principal.storeId, result.segment.segmentId, result.segment.revision, tenant.correlationId);
    return { segment: result.segment, created: result.created, evaluation: execution };
  }

  @Get('segments/:segmentId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:read')
  segment(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
  }

  @Post('segments/:segmentId/revisions')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async revise(@Param('segmentId') segmentId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const segment = await handle(() => reviseSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId), body));
    const evaluation = await this.enqueueRecompute(principal.storeId, segment.segmentId, segment.revision, tenant.correlationId);
    return { segment, evaluation };
  }

  @Post('segments/:segmentId/archive')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  archive(@Param('segmentId') segmentId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => archiveSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId), body));
  }

  @Post('segments/:segmentId/evaluate')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('segments:write')
  async evaluate(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal, tenant } = principalOf(request);
    const segment = await handle(() => readSegment(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
    return { evaluation: await this.enqueueRecompute(principal.storeId, segment.segmentId, segment.revision, tenant.correlationId, `manual:${Date.now()}`) };
  }

  @Get('segments/:segmentId/audience')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('audience:marketing', 'segments:read')
  audience(@Param('segmentId') segmentId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => summarizeMarketingAudience(this.pool(), principal, principal.storeId, uuidParam(segmentId)));
  }

  /**
   * Durable recomputation through Hatchet; idempotent per segment revision.
   * Fail closed: if orchestration is unavailable the segment stays stale and
   * the scheduled sweep recomputes it later (never computed in-request).
   */
  private async enqueueRecompute(storeId: string, segmentId: string, revision: number, correlationId: string, suffix = 'definition') {
    try {
      const execution = await this.workflows.submitWorkflow('vaarg.cdp.customer_segmentation', {
        storeId,
        idempotencyKey: `segment:${segmentId}:rev:${revision}:${suffix}`,
        correlationId,
        concurrencyKey: buildCrmConcurrencyKey(storeId),
        segmentId,
        reason: suffix === 'definition' ? 'DEFINITION_CHANGED' : 'MANUAL',
        maxSegments: 1,
      });
      return { status: 'QUEUED' as const, executionId: execution.executionId };
    } catch {
      this.logger.warn({ event: 'segment_recompute_deferred', storeId });
      return { status: 'DEFERRED' as const, executionId: null };
    }
  }

  // --------------------------------------------------------------- support

  @Get('support/cases')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:read')
  inbox(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listSupportInbox(this.pool(), principal, principal.storeId, query));
  }

  @Post('support/cases')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  createCase(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => merchantCreateSupportCase(this.pool(), principal, principal.storeId, body));
  }

  @Get('support/cases/:caseId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:read')
  supportCase(@Param('caseId') caseId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => readMerchantSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId)));
  }

  @Post('support/cases/:caseId/replies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  reply(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => merchantReplySupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/notes')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:internal')
  internalNote(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => addSupportInternalNote(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/transition')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  transition(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => transitionSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/assign')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:assign')
  assign(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => assignSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  @Post('support/cases/:caseId/update')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('support:write')
  update(@Param('caseId') caseId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => updateSupportCase(this.pool(), principal, principal.storeId, uuidParam(caseId), body));
  }

  // -------------------------------------------------------------- settings

  @Get('settings')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  settings(@Req() request: FastifyRequest) {
    const { principal, identity } = principalOf(request);
    const binding = this.customers.binding(principal.storeId);
    let hatchet: string;
    try {
      hatchet = this.workflows.readiness().status;
    } catch {
      hatchet = 'NOT_READY';
    }
    return merchantSettingsResponseSchema.parse({
      workspace: { merchantUserId: principal.merchantUserId, role: principal.role, permissions: identity.permissions, storeId: principal.storeId },
      integrations: {
        customerAccount: this.customers.identityDeps(principal.storeId) ? 'READY' : 'NOT_CONFIGURED',
        adminApi: this.customers.adminPort(principal.storeId) ? 'READY' : 'NOT_CONFIGURED',
        webhooks: resolveWebhookSecret(binding, process.env) ? 'READY' : 'NOT_CONFIGURED',
        hatchet,
        hermes: process.env.HERMES_ENABLED === 'true' ? 'ENABLED' : 'DISABLED',
      },
      retention: { supportClosedDays: supportClosedRetentionDays() },
    });
  }

  @Get('settings/team')
  @Header('Cache-Control', 'private, no-store')
  team(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(() => listMerchantTeam(this.pool(), principal, principal.storeId));
  }

  @Get('settings/policies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:read')
  async policies(@Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => merchantPolicyListResponseSchema.parse({ policies: await listMerchantPolicies(this.pool(), principal, principal.storeId) }));
  }

  @Post('settings/policies')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  draftPolicy(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => draftMerchantPolicy(this.pool(), principal, principal.storeId, body));
  }

  @Post('settings/policies/:policyId/verify')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  verifyPolicy(@Param('policyId') policyId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => verifyMerchantPolicy(this.pool(), principal, principal.storeId, uuidParam(policyId), body));
  }

  @Post('settings/policies/:policyId/archive')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('settings:write')
  archivePolicy(@Param('policyId') policyId: string, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => archiveMerchantPolicy(this.pool(), principal, principal.storeId, uuidParam(policyId)));
  }
}
