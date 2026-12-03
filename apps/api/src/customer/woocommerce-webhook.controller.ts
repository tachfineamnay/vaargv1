import { Controller, HttpCode, Inject, Param, Post, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ingestWooCommerceWebhook, loadCommerceCredentialVault } from '@vaarg/persistence';
import { CustomerContextService } from './customer-context.service.js';

@Controller('v1/webhooks/woocommerce')
export class WooCommerceWebhookController {
  constructor(@Inject(CustomerContextService) private readonly context: CustomerContextService) {}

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
    return { ok: true, status: result.status };
  }
}
