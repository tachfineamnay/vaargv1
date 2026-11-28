import { randomUUID } from 'node:crypto';
import {
  emailSendRequestSchema,
  type EmailDeliveryLookup,
  type EmailPort,
  type EmailPortConfig,
  type EmailSendRequest,
  type EmailSendResult,
} from '@vaarg/shared';

/**
 * FL11 EmailPort implementations. No email is ever sent by default
 * (DISABLED); every adapter enforces bounded timeouts and maps failures to
 * structured results: definitive rejections, transport-level uncertainty or
 * simulated acceptance. Marketing email is strictly separate from
 * transactional Shopify communications; no open/click tracking headers are
 * ever set by VAARG.
 */

const RESEND_API_ORIGIN = 'https://api.resend.com';

/** Structured transport classification per Resend's documented error semantics. */
function classifyHttpError(status: number, body: string): { definitive: boolean; uncertain: boolean; code: string; message: string } {
  const detail = body.slice(0, 400) || `http_${status}`;
  if (status === 408 || status === 429 || status >= 500) {
    return { definitive: false, uncertain: true, code: `PROVIDER_HTTP_${status}`, message: detail };
  }
  if (status === 409) {
    return { definitive: true, uncertain: false, code: 'PROVIDER_IDEMPOTENCY_CONFLICT', message: detail };
  }
  return { definitive: true, uncertain: false, code: `PROVIDER_HTTP_${status}`, message: detail };
}

export interface ResendEmailPortOptions {
  /** Dependency injection for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  apiOrigin?: string;
}

/**
 * Resend adapter built on the verified official REST contract:
 * `POST /emails` with `Authorization: Bearer`, JSON body and the
 * `Idempotency-Key` header (≤256 chars, 24h retention, same key+payload →
 * original response); `GET /emails/:id` for authoritative delivery lookup.
 */
export function createResendEmailPort(config: EmailPortConfig, options: ResendEmailPortOptions = {}): EmailPort {
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = options.apiOrigin ?? RESEND_API_ORIGIN;
  const providerFetch = async (path: string, init: RequestInit & { idempotencyKey?: string }): Promise<Response> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
      ...Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)])),
    };
    if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
    return fetchImpl(`${origin}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  };

  return {
    mode: config.mode,
    provider: 'resend',
    async send(rawRequest: EmailSendRequest): Promise<EmailSendResult> {
      const request = emailSendRequestSchema.parse(rawRequest);
      if (!config.apiKey) {
        return { status: 'MODE_DISABLED', detail: 'MARKETING_EMAIL_API_KEY_MISSING' };
      }
      let response: Response;
      try {
        response = await providerFetch('/emails', {
          method: 'POST',
          idempotencyKey: request.idempotencyKey,
          body: JSON.stringify({
            from: request.from,
            to: [request.to],
            subject: request.subject,
            html: request.html,
            text: request.text,
            ...(config.replyTo ? { reply_to: config.replyTo } : {}),
            headers: { ...request.headers.extra, 'List-Unsubscribe': request.headers.listUnsubscribe, 'List-Unsubscribe-Post': request.headers.listUnsubscribePost },
            ...(request.scheduledAt ? { scheduled_at: request.scheduledAt } : {}),
          }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 400) : 'transport_error';
        const timedOut = /timeout|abort/i.test(message);
        return {
          status: 'UNCERTAIN',
          error: { code: timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR', message, definitive: false, uncertain: true },
        };
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        const classified = classifyHttpError(response.status, body);
        return classified.uncertain
          ? { status: 'UNCERTAIN', error: classified }
          : { status: 'REJECTED', error: classified };
      }
      const payload = (await response.json().catch(() => null)) as { id?: string; data?: { id?: string } } | null;
      const id = payload?.id ?? payload?.data?.id;
      if (!id || typeof id !== 'string') {
        return {
          status: 'UNCERTAIN',
          error: { code: 'PROVIDER_RESPONSE_MALFORMED', message: 'missing provider message id', definitive: false, uncertain: true },
        };
      }
      return { status: 'ACCEPTED', providerMessageId: id };
    },
    async lookupDelivery(providerMessageId: string): Promise<EmailDeliveryLookup> {
      if (!config.apiKey) return { status: 'UNAVAILABLE', reason: 'MARKETING_EMAIL_API_KEY_MISSING' };
      let response: Response;
      try {
        response = await providerFetch(`/emails/${encodeURIComponent(providerMessageId)}`, { method: 'GET' });
      } catch (error) {
        return { status: 'UNAVAILABLE', reason: error instanceof Error ? error.message.slice(0, 200) : 'transport_error' };
      }
      if (response.status === 404) return { status: 'NOT_FOUND', providerMessageId };
      if (!response.ok) return { status: 'UNAVAILABLE', reason: `PROVIDER_HTTP_${response.status}` };
      const payload = (await response.json().catch(() => null)) as { last_event?: string; created_at?: string } | null;
      const event = payload?.last_event;
      const observedAt = payload?.created_at && typeof payload.created_at === 'string' ? payload.created_at : new Date().toISOString();
      switch (event) {
        case 'email.sent':
          return { status: 'FOUND', delivery: 'SENT', observedAt, providerMessageId };
        case 'email.delivered':
          return { status: 'FOUND', delivery: 'DELIVERED', observedAt, providerMessageId };
        case 'email.bounced':
          return { status: 'FOUND', delivery: 'BOUNCED', observedAt, providerMessageId };
        case 'email.complained':
          return { status: 'FOUND', delivery: 'COMPLAINED', observedAt, providerMessageId };
        case 'email.failed':
          return { status: 'FOUND', delivery: 'FAILED', observedAt, providerMessageId };
        default:
          return { status: 'UNAVAILABLE', reason: 'PROVIDER_EVENT_UNMAPPED' };
      }
    },
  };
}

/**
 * Simulated transport: records an acceptance locally (no network) so the full
 * dispatch pipeline is exercisable in development and tests. The result is
 * explicitly `simulated`; it must never be presented as provider evidence.
 */
export function createSimulatedEmailPort(mode: EmailPortConfig['mode'] = 'SIMULATED'): EmailPort {
  return {
    mode,
    provider: 'simulated',
    async send(request: EmailSendRequest): Promise<EmailSendResult> {
      emailSendRequestSchema.parse(request);
      return { status: 'SIMULATED', providerMessageId: `sim_${randomUUID()}`, simulated: true };
    },
    async lookupDelivery(): Promise<EmailDeliveryLookup> {
      return { status: 'UNAVAILABLE', reason: 'SIMULATED_PROVIDER_HAS_NO_DELIVERY_EVIDENCE' };
    },
  };
}

/** Disabled port: every send attempt is a structured no-op (fail closed). */
export function createDisabledEmailPort(): EmailPort {
  return {
    mode: 'DISABLED',
    provider: 'disabled',
    async send(): Promise<EmailSendResult> {
      return { status: 'MODE_DISABLED', detail: 'MARKETING_EMAIL_MODE_DISABLED' };
    },
    async lookupDelivery(): Promise<EmailDeliveryLookup> {
      return { status: 'UNAVAILABLE', reason: 'MARKETING_EMAIL_MODE_DISABLED' };
    },
  };
}

/**
 * Test-allowlist wrapper: a recipient outside the configured allowlist is
 * rejected BEFORE any provider call. The allowlist can never be bypassed by
 * recipient content or workflow paths.
 */
export function wrapTestAllowlist(port: EmailPort, config: EmailPortConfig): EmailPort {
  const allowlist = new Set(config.testAllowlist.map((entry) => entry.trim().toLowerCase()));
  return {
    mode: port.mode,
    provider: port.provider,
    async send(request: EmailSendRequest): Promise<EmailSendResult> {
      if (!allowlist.has(request.to.trim().toLowerCase())) {
        return {
          status: 'REJECTED',
          error: { code: 'RECIPIENT_NOT_IN_TEST_ALLOWLIST', message: 'TEST_ALLOWLIST only permits configured test addresses', definitive: true, uncertain: false },
        };
      }
      return port.send(request);
    },
    lookupDelivery: (id) => port.lookupDelivery(id),
  };
}

/** Resolves the configured EmailPort for the environment (server-only). */
export function createEmailPortForConfig(config: EmailPortConfig, options: ResendEmailPortOptions = {}): EmailPort {
  switch (config.mode) {
    case 'DISABLED':
      return createDisabledEmailPort();
    case 'SIMULATED':
      return createSimulatedEmailPort('SIMULATED');
    case 'TEST_ALLOWLIST':
      // Without a configured provider key the allowlist wrapper degrades to
      // the clearly-labeled simulated port: still bounded to the allowlist,
      // never live, never accidentally disabled-and-silent.
      return wrapTestAllowlist(config.apiKey ? createResendEmailPort(config, options) : createSimulatedEmailPort('SIMULATED'), config);
    case 'LIVE':
      return createResendEmailPort(config, options);
  }
}

/** Svix webhook verification per Resend's documented scheme (HMAC-SHA256, base64, `v1,`-prefixed, 5-minute tolerance). */
export async function verifyProviderWebhookSignature(
  rawBody: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  secret: string,
  options: { nowMs?: number; toleranceSeconds?: number } = {},
): Promise<{ valid: boolean; reason?: string }> {
  if (!headers.id || !headers.timestamp || !headers.signature) return { valid: false, reason: 'MISSING_SVIX_HEADERS' };
  const timestampSeconds = Number(headers.timestamp);
  if (!Number.isFinite(timestampSeconds)) return { valid: false, reason: 'INVALID_SVIX_TIMESTAMP' };
  const now = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - timestampSeconds) > tolerance) return { valid: false, reason: 'SVIX_TIMESTAMP_OUT_OF_TOLERANCE' };
  const secretPart = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  let key: Buffer;
  try {
    key = Buffer.from(secretPart, 'base64');
  } catch {
    return { valid: false, reason: 'INVALID_WEBHOOK_SECRET' };
  }
  const { createHmac, timingSafeEqual } = await import('node:crypto');
  const expected = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${rawBody}`, 'utf8').digest('base64');
  for (const part of headers.signature.split(' ')) {
    if (!part.startsWith('v1,')) continue;
    const candidate = part.slice('v1,'.length);
    if (candidate.length === expected.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected))) {
      return { valid: true };
    }
  }
  return { valid: false, reason: 'SIGNATURE_MISMATCH' };
}
