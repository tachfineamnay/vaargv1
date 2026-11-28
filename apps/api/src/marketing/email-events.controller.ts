import { Controller, HttpCode, Inject, Logger, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { DatabaseClient } from '../infra/database-client.js';
import { ingestProviderEvent, resolveEmailPortConfig, verifyProviderWebhookSignature } from '@vaarg/persistence';

/**
 * FL11 authenticated email-provider webhook receiver (Resend via Svix). The
 * raw body is captured BEFORE parsing and verified with the documented Svix
 * scheme (HMAC-SHA256 over `{id}.{timestamp}.{body}`, base64, `v1,`-prefixed,
 * 5-minute tolerance). Only after verification is the minimized event stored
 * durably (BEFORE the 200 ACK); a storage failure fails the ACK so the
 * provider retries. Replay is deduplicated per svix message id. Bodies and
 * secrets are never logged.
 */
@Controller('v1/marketing/email-events')
export class EmailEventsController {
  private readonly logger = new Logger(EmailEventsController.name);

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    private readonly tenants: TenantContextResolver,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() request: RawBodyRequest<FastifyRequest>, @Res({ passthrough: true }) reply: FastifyReply) {
    const config = resolveEmailPortConfig(process.env);
    const secret = config.webhookSecret;
    if (!secret) {
      this.logger.warn({ event: 'email_events_rejected', reason: 'WEBHOOK_SECRET_MISSING' });
      reply.status(503);
      return { ok: false, reason: 'WEBHOOK_NOT_CONFIGURED' };
    }
    const rawBody = request.rawBody?.toString('utf8') ?? '';
    const verification = await verifyProviderWebhookSignature(rawBody, {
      id: headerOf(request, 'svix-id'),
      timestamp: headerOf(request, 'svix-timestamp'),
      signature: headerOf(request, 'svix-signature'),
    }, secret);
    if (!verification.valid) {
      this.logger.warn({ event: 'email_events_rejected', reason: verification.reason });
      reply.status(401);
      return { ok: false, reason: verification.reason };
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      reply.status(400);
      return { ok: false, reason: 'MALFORMED_BODY' };
    }
    const tenant = await this.tenants
      .resolve(request.headers['x-forwarded-host'] ?? request.headers.host, request.headers['x-request-id'] ?? null)
      .catch(() => null);
    if (!tenant) {
      reply.status(404);
      return { ok: false, reason: 'UNKNOWN_STORE' };
    }
    try {
      const result = await ingestProviderEvent(this.pool(), {
        storeId: tenant.storeId,
        provider: 'resend',
        svixId: headerOf(request, 'svix-id') ?? '',
        payload: payload as never,
        rawPayload: payload,
      });
      return { ok: true, status: result.status };
    } catch (error) {
      // Fail the ACK: the provider retries; nothing was acknowledged without
      // a durable copy.
      this.logger.warn({ event: 'email_events_ingest_failed', reason: error instanceof Error ? error.message.slice(0, 120) : 'unknown' });
      reply.status(503);
      return { ok: false, reason: 'INGEST_TEMPORARILY_UNAVAILABLE' };
    }
  }

  private pool() {
    return this.database.getPool();
  }
}

function headerOf(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' && value.length > 0 && value.length < 512 ? value : null;
}
