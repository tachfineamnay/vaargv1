import { BadRequestException, Body, Controller, Get, Header, Inject, Logger, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  campaignApproveRequestSchema,
  campaignCancelRequestSchema,
  campaignContentUpdateRequestSchema,
  campaignListResponseSchema,
  campaignPrepareResponseSchema,
  campaignScheduleRequestSchema,
  campaignTestSendRequestSchema,
  campaignTestSendResponseSchema,
  type CampaignDetail,
  type CampaignListResponse,
  type CampaignManualContentSaveResponse,
  type CampaignMetrics,
  type CampaignPrepareResponse,
  type CampaignRecipientPage,
  type CampaignTestSendResponse,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
import {
  createEmailPortForConfig,
  readCampaign,
  readCampaignMetrics,
  readCampaignRecipients,
  renderCampaignEmail,
  resolveEmailPortConfig,
  safeStorefrontOrigin,
  saveCampaignContent,
  triggerCampaignDispatch,
  approveCampaignRevision,
  cancelCampaign,
  createCampaign,
  listCampaigns,
  scheduleCampaign,
  updateCampaign,
} from '@vaarg/persistence';
import { MerchantAuthGuard } from '../identity/merchant-auth.guard.js';
import { PermissionsGuard, RequirePermissions } from '../identity/permissions.guard.js';
import { DatabaseClient } from '../infra/database-client.js';
import { assertMerchantMutation, handle, principalOf, uuidParam } from '../merchant/merchant-http.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';
import { marketingCampaignConcurrencyKey } from './marketing.tokens.js';

/**
 * FL11 Campaign Studio API (`/v1/marketing/campaigns`). Merchant-session
 * routes follow the FL10 guard model: route-level permission declaration
 * (`RequirePermissions`), persistence-level re-check (store + role + purpose),
 * CSRF on cookie mutations. Approval and dispatch are human-only: no agent
 * principal can reach these routes (merchant session guard) and the worker
 * binds every dispatch to the persisted approval signature.
 */
@Controller('v1/marketing/campaigns')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class CampaignController {
  private readonly logger = new Logger(CampaignController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
  ) {}

  private pool() {
    return this.database.getPool();
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read')
  list(@Req() request: FastifyRequest): Promise<CampaignListResponse> {
    const { principal } = principalOf(request);
    return handle(() => listCampaigns(this.pool(), principal, principal.storeId).then((list) => campaignListResponseSchema.parse(list)));
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:write')
  create(@Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(async () => {
      const { campaign } = await createCampaign(this.pool(), principal, principal.storeId, body);
      return campaign;
    });
  }

  @Get(':campaignId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read')
  detail(@Param('campaignId') campaignId: string, @Req() request: FastifyRequest): Promise<CampaignDetail> {
    const { principal } = principalOf(request);
    return handle(() => readCampaign(this.pool(), principal, principal.storeId, uuidParam(campaignId)));
  }

  @Post(':campaignId')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:write')
  update(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => updateCampaign(this.pool(), principal, principal.storeId, uuidParam(campaignId), body));
  }

  /** Manual content editing (independent from AI): persists a new immutable revision. */
  @Post(':campaignId/content')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:write')
  content(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest): Promise<CampaignManualContentSaveResponse> {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(async () => {
      const input = campaignContentUpdateRequestSchema.parse(body);
      const result = await saveCampaignContent(this.pool(), principal, principal.storeId, uuidParam(campaignId), input);
      return result;
    });
  }

  /** AI-assisted preparation through the controlled Hatchet workflow (no direct model calls here). */
  @Post(':campaignId/prepare')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:prepare')
  prepare(@Param('campaignId') campaignId: string, @Req() request: FastifyRequest): Promise<CampaignPrepareResponse> {
    assertMerchantMutation(request);
    const { principal, identity } = principalOf(request);
    return handle(async () => {
      const id = uuidParam(campaignId);
      const detail = await readCampaign(this.pool(), principal, principal.storeId, id);
      if (!['DRAFT', 'READY_FOR_REVIEW', 'PREPARING'].includes(detail.status)) {
        return campaignPrepareResponseSchema.parse({ status: 'CONFLICT', workflowQueued: false, reason: `status ${detail.status} is not preparable` });
      }
      try {
        await this.workflows.submitWorkflow('vaarg.marketing.campaign_preparation', {
          storeId: principal.storeId,
          idempotencyKey: `campaign-prep:${id}:${detail.updatedAt}`,
          correlationId: marketingCampaignConcurrencyKey(principal.storeId, id),
          concurrencyKey: marketingCampaignConcurrencyKey(principal.storeId, id),
          campaignId: id,
          merchantUserId: principal.merchantUserId,
        });
        return campaignPrepareResponseSchema.parse({ status: 'QUEUED', workflowQueued: true, reason: null });
      } catch (error) {
        this.logger.warn({ event: 'campaign_prepare_not_queued', reason: error instanceof Error ? error.message.slice(0, 120) : 'unknown' });
        const hermesEnabled = process.env.HERMES_ENABLED === 'true';
        return campaignPrepareResponseSchema.parse({
          status: hermesEnabled ? 'UNAVAILABLE' : 'NOT_CONFIGURED',
          workflowQueued: false,
          reason: identity.permissions.includes('campaigns:prepare') ? 'WORKFLOW_DISPATCH_UNAVAILABLE' : 'PERMISSION_DENIED',
        });
      }
    });
  }

  @Get(':campaignId/audience')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read', 'audience:marketing')
  audience(@Param('campaignId') campaignId: string, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => {
      const detail = await readCampaign(this.pool(), principal, principal.storeId, uuidParam(campaignId));
      return { snapshot: detail.audienceSnapshot, segmentStale: detail.segmentStale };
    });
  }

  @Get(':campaignId/recipients')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read')
  recipients(@Param('campaignId') campaignId: string, @Query('cursor') cursor: string | undefined, @Req() request: FastifyRequest): Promise<CampaignRecipientPage> {
    const { principal } = principalOf(request);
    return handle(() => readCampaignRecipients(this.pool(), principal, principal.storeId, uuidParam(campaignId), typeof cursor === 'string' && cursor.length <= 200 ? cursor : undefined));
  }

  @Get(':campaignId/metrics')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read')
  metrics(@Param('campaignId') campaignId: string, @Req() request: FastifyRequest): Promise<CampaignMetrics> {
    const { principal } = principalOf(request);
    const config = resolveEmailPortConfig(process.env);
    return handle(() => readCampaignMetrics(this.pool(), principal, principal.storeId, uuidParam(campaignId), { unitCostAmount: config.unitCostAmount, unitCostCurrency: config.unitCostCurrency }));
  }

  /** Human approval bound to the exact revision (content hash + ceilings + schedule). */
  @Post(':campaignId/approvals')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:approve')
  approve(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(async () => {
      const input = campaignApproveRequestSchema.parse(body);
      return approveCampaignRevision(this.pool(), principal, principal.storeId, uuidParam(campaignId), input);
    });
  }

  @Post(':campaignId/schedule')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:schedule')
  schedule(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => scheduleCampaign(this.pool(), principal, principal.storeId, uuidParam(campaignId), campaignScheduleRequestSchema.parse(body)));
  }

  @Post(':campaignId/cancel')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:cancel')
  cancel(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(() => cancelCampaign(this.pool(), principal, principal.storeId, uuidParam(campaignId), campaignCancelRequestSchema.parse(body)));
  }

  /** Trigger dispatch NOW (owner-only permission; the worker revalidates everything again). */
  @Post(':campaignId/dispatch')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:dispatch')
  dispatch(@Param('campaignId') campaignId: string, @Req() request: FastifyRequest) {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(async () => {
      const id = uuidParam(campaignId);
      const trigger = await triggerCampaignDispatch(this.pool(), principal, principal.storeId, id);
      await this.workflows.submitWorkflow('vaarg.marketing.campaign_dispatch', {
        storeId: principal.storeId,
        idempotencyKey: `campaign-dispatch:${id}:${trigger.revision}:${Date.now()}`,
        correlationId: marketingCampaignConcurrencyKey(principal.storeId, id),
        concurrencyKey: marketingCampaignConcurrencyKey(principal.storeId, id),
        campaignId: id,
        approvalSignature: trigger.approvalSignature,
        approvedByMerchantUserId: trigger.approvedBy,
        mode: 'DISPATCH',
        maxRecipientsPerRun: 200,
      });
      return { status: 'DISPATCH_QUEUED', revision: trigger.revision };
    });
  }

  /** Bounded test send: SIMULATED renders only; TEST_ALLOWLIST sends to configured test addresses. */
  @Post(':campaignId/test-send')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:schedule')
  testSend(@Param('campaignId') campaignId: string, @Body() body: unknown, @Req() request: FastifyRequest): Promise<CampaignTestSendResponse> {
    assertMerchantMutation(request);
    const { principal } = principalOf(request);
    return handle(async () => {
      const id = uuidParam(campaignId);
      const input = campaignTestSendRequestSchema.parse(body);
      const config = resolveEmailPortConfig(process.env);
      if (config.mode === 'DISABLED') {
        return campaignTestSendResponseSchema.parse({ status: 'EMAIL_MODE_DISABLED', detail: 'Marketing email mode is DISABLED; nothing was sent.' });
      }
      const detail = await readCampaign(this.pool(), principal, principal.storeId, id);
      const host = request.headers['x-forwarded-host'] ?? request.headers.host ?? '';
      const origin = safeStorefrontOrigin(String(host)) || 'https://localhost';
      if (!detail.revision || detail.revision.revision !== input.revision) throw new BadRequestException('REVISION_MISMATCH');
      const rendered = await renderCampaignEmail({
        subject: detail.revision.content.subject,
        preheader: detail.revision.content.preheader,
        blocks: detail.revision.content.blocks,
        productClaims: detail.revision.productClaims,
        language: detail.language === 'fr' ? 'fr' : detail.language === 'de' ? 'de' : 'en',
        storefrontOrigin: origin,
        unsubscribeUrl: `${origin}/api/marketing/unsubscribe`,
        previewRecipientLabel: `TEST SEND — ${input.recipientEmail}`,
      });
      if (config.mode === 'SIMULATED') {
        return campaignTestSendResponseSchema.parse({ status: 'SIMULATED', detail: `Simulated send rendered (${rendered.html.length} bytes HTML, ${rendered.text.length} bytes text); no email left the system.` });
      }
      const port = createEmailPortForConfig(config);
      const result = await port.send({
        idempotencyKey: `vaarg.testsend.v1.${principal.storeId}.${id}.${input.revision}`.slice(0, 256),
        from: config.fromAddress,
        to: input.recipientEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        headers: { listUnsubscribe: `<${origin}/api/marketing/unsubscribe>`, listUnsubscribePost: 'One-Click', extra: {} },
      });
      if (result.status === 'ACCEPTED') return campaignTestSendResponseSchema.parse({ status: 'ALLOWLIST_SENT', detail: `Accepted by provider (${result.providerMessageId.slice(0, 40)}).` });
      if (result.status === 'REJECTED') return campaignTestSendResponseSchema.parse({ status: 'REJECTED', detail: result.error.code });
      return campaignTestSendResponseSchema.parse({ status: 'EMAIL_MODE_DISABLED', detail: 'Send not permitted in the current mode.' });
    });
  }

  /** Sample recipient email preview (no address stored or sent). */
  @Get(':campaignId/preview')
  @Header('Cache-Control', 'private, no-store')
  @RequirePermissions('campaigns:read')
  preview(@Param('campaignId') campaignId: string, @Query('revision') revisionQuery: string | undefined, @Req() request: FastifyRequest) {
    const { principal } = principalOf(request);
    return handle(async () => {
      const id = uuidParam(campaignId);
      const detail = await readCampaign(this.pool(), principal, principal.storeId, id);
      const revision = detail.revision;
      if (!revision) throw new BadRequestException('NO_REVISION');
      const requested = revisionQuery ? Number.parseInt(revisionQuery, 10) : revision.revision;
      if (!Number.isInteger(requested) || requested !== revision.revision) throw new BadRequestException('REVISION_MISMATCH');
      const host = request.headers['x-forwarded-host'] ?? request.headers.host ?? '';
      const origin = safeStorefrontOrigin(String(host)) || 'https://localhost';
      const rendered = await renderCampaignEmail({
        subject: revision.content.subject,
        preheader: revision.content.preheader,
        blocks: revision.content.blocks,
        productClaims: revision.productClaims,
        language: detail.language === 'fr' ? 'fr' : detail.language === 'de' ? 'de' : 'en',
        storefrontOrigin: origin,
        unsubscribeUrl: `${origin}/api/marketing/unsubscribe`,
        previewRecipientLabel: 'PREVIEW — synthetic sample recipient',
      });
      return { subject: rendered.subject, html: rendered.html, text: rendered.text, revision: revision.revision, draftEngine: revision.draftEngine };
    });
  }
}

