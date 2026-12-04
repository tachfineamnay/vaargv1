import { Controller, HttpCode, Inject, Logger, Param, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { WorkflowOrchestrationPort } from '@vaarg/shared';
import { ingestShopifyWebhook, type WebhookIngestResult } from '@vaarg/persistence';
import { CustomerContextService } from './customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';
import { correlationIdOf } from '../common/request-context.js';

/**
 * Shopify webhook receiver (FL09 + VAARG 01): customer / order / refund /
 * privacy / catalog / uninstall topics.
 *
 * HMAC is verified over the untouched raw bytes (Nest `rawBody`) with the
 * app client secret, the shop identity is bound to exactly one store, and the
 * minimized event is stored durably in `webhook_inbox` BEFORE the 200
 * acknowledgement. Processing happens asynchronously in Hatchet
 * (`vaarg.shopify.webhook_reconciliation`); dispatch failure never loses the
 * event (it stays due in the inbox and is re-driven by the sweep).
 * Request bodies and secrets are never logged.
 */
@Controller('v1/webhooks/shopify')
export class ShopifyWebhookController {
  private readonly logger = new Logger('ShopifyWebhook');

  constructor(
    @Inject(CustomerContextService) private readonly context: CustomerContextService,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
  ) {}

  /** Legacy endpoint kept for operator-configured stores. */
  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<FastifyRequest>, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.handle(request, reply, null);
  }

  /** Per-store endpoint: the subscription address carries the store id. */
  @Post(':storeId')
  @HttpCode(200)
  async receiveForStore(
    @Param('storeId') storeId: string,
    @Req() request: RawBodyRequest<FastifyRequest>,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.handle(request, reply, storeId);
  }

  private async handle(
    request: RawBodyRequest<FastifyRequest>,
    reply: FastifyReply,
    storeId: string | null,
  ) {
    const result = await ingestShopifyWebhook(
      this.context.pool(),
      this.context.storefrontBindings(),
      { rawBody: request.rawBody ?? null, headers: request.headers, storeId },
      process.env,
    );
    if (result.status === 'REJECTED') {
      this.logger.warn({ event: 'shopify_webhook_rejected', reason: result.reason });
      reply.status(result.httpStatus);
      return { ok: false, reason: result.reason };
    }
    if (result.status === 'ACCEPTED' || result.status === 'DUPLICATE') {
      await this.dispatch(result, correlationIdOf(request));
    }
    return { ok: true, status: result.status };
  }

  private async dispatch(result: Extract<WebhookIngestResult, { status: 'ACCEPTED' | 'DUPLICATE' }>, correlationId: string) {
    try {
      // Idempotent by inbox id: a duplicate delivery re-submits the same key.
      await this.workflows.submitWorkflow('vaarg.shopify.webhook_reconciliation', {
        storeId: result.storeId,
        idempotencyKey: `webhook:${result.inboxId}`,
        correlationId,
        concurrencyKey: `store:${result.storeId}:shopify-webhooks`,
        webhookInboxId: result.inboxId,
        topic: result.topic,
        shopifyWebhookId: result.inboxId,
      });
    } catch {
      this.logger.warn({ event: 'shopify_webhook_dispatch_deferred', storeId: result.storeId, topic: result.topic });
    }
  }
}
