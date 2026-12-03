import { Controller, HttpCode, Inject, Param, Post, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { WorkflowOrchestrationPort } from '@vaarg/shared';
import { ingestWooCommerceWebhook, loadCommerceCredentialVault } from '@vaarg/persistence';
import { CustomerContextService } from './customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';
import { correlationIdOf } from '../common/request-context.js';

@Controller('v1/webhooks/woocommerce')
export class WooCommerceWebhookController {
  constructor(
    @Inject(CustomerContextService) private readonly context: CustomerContextService,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
  ) {}

  @Post(':storeId')
  @HttpCode(200)
  async receive(@Param('storeId') storeId: string, @Req() request: RawBodyRequest<FastifyRequest>, @Res({ passthrough: true }) reply: FastifyReply) {
    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');
    const result = await ingestWooCommerceWebhook(this.context.pool(), vault, storeId, { rawBody: request.rawBody, headers: request.headers });
    if (result.status === 'REJECTED') {
      reply.status(result.httpStatus);
      return { ok: false };
    }
    if (result.status === 'ACCEPTED' || result.status === 'DUPLICATE') {
      try {
        await this.workflows.submitWorkflow('vaarg.woocommerce.webhook_reconciliation', {
          storeId: result.storeId,
          idempotencyKey: 'webhook:' + result.inboxId,
          correlationId: correlationIdOf(request),
          concurrencyKey: 'store:' + result.storeId + ':woocommerce-webhooks',
          webhookInboxId: result.inboxId,
        });
      } catch {
        // dispatch deferred, recovery sweep will re-drive
      }
    }
    return { ok: true, status: result.status };
  }
}