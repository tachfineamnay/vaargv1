import { BadRequestException, Controller, Get, Header, HttpCode, Inject, Post, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { newsletterOptInRequestSchema, newsletterOptInResultSchema, validateEmailPortConfig } from '@vaarg/shared';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';
import { DatabaseClient } from '../infra/database-client.js';
import {
  confirmNewsletterOptIn,
  createEmailPortForConfig,
  newsletterOptIn,
  resolveEmailPortConfig,
  safeStorefrontOrigin,
  unsubscribeByToken,
} from '@vaarg/persistence';

/**
 * FL11 public, login-free marketing surfaces (no session, no cookies, no PII
 * in responses):
 *  - GET  /v1/marketing/unsubscribe?token=… renders the confirmation form ONLY
 *    (link scanners and any GET can never unsubscribe);
 *  - POST /v1/marketing/unsubscribe (RFC 8058 one-click or the rendered form)
 *    atomically withdraws the effective marketing permission and records the
 *    suppression evidence;
 *  - POST /v1/marketing/optin + /v1/marketing/optin/confirm implement the
 *    independent, explicit newsletter opt-in (double confirmation).
 */

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c));
}

type MarketingPageLang = 'en' | 'fr' | 'de';

const UNSUBSCRIBE_COPY: Record<MarketingPageLang, { title: string; body: string; confirm: string; done: string; invalid: string }> = {
  en: { title: 'Unsubscribe', body: 'Confirm below to stop receiving marketing emails. Link scanners cannot unsubscribe you; only the confirmation does.', confirm: 'Confirm unsubscribe', done: 'You are unsubscribed. No further marketing emails will be sent.', invalid: 'This unsubscribe link is invalid or expired.' },
  fr: { title: 'Désinscription', body: 'Confirmez ci-dessous pour ne plus recevoir d’e-mails marketing. Les analyseurs de liens ne peuvent pas vous désinscrire ; seule la confirmation le fait.', confirm: 'Confirmer la désinscription', done: 'Vous êtes désabonné. Aucun e-mail marketing ne sera plus envoyé.', invalid: 'Ce lien de désinscription est invalide ou expiré.' },
  de: { title: 'Abbestellung', body: 'Bestätigen Sie unten, um keine Marketing-E-Mails mehr zu erhalten. Link-Scanner können Sie nicht abmelden; nur die Bestätigung tut das.', confirm: 'Abbestellung bestätigen', done: 'Sie sind abgemeldet. Es werden keine Marketing-E-Mails mehr gesendet.', invalid: 'Dieser Abbestellungslink ist ungültig oder abgelaufen.' },
};

const OPTIN_COPY: Record<MarketingPageLang, { title: string; body: string; confirm: string; done: string; invalid: string; emailSubject: string; emailLead: string }> = {
  en: { title: 'Confirm newsletter subscription', body: 'Confirm below to activate your newsletter subscription. Link scanners cannot confirm for you.', confirm: 'Confirm subscription', done: 'Your newsletter subscription is confirmed.', invalid: 'This confirmation link is invalid or expired.', emailSubject: 'Confirm your newsletter subscription', emailLead: 'Click the link below to confirm your newsletter subscription:' },
  fr: { title: 'Confirmer votre inscription à la newsletter', body: 'Confirmez ci-dessous pour activer votre inscription à la newsletter. Les analyseurs de liens ne peuvent pas confirmer à votre place.', confirm: 'Confirmer l’inscription', done: 'Votre inscription à la newsletter est confirmée.', invalid: 'Ce lien de confirmation est invalide ou expiré.', emailSubject: 'Confirmez votre inscription à la newsletter', emailLead: 'Cliquez sur le lien ci-dessous pour confirmer votre inscription à la newsletter :' },
  de: { title: 'Newsletter-Anmeldung bestätigen', body: 'Bestätigen Sie unten, um Ihre Newsletter-Anmeldung zu aktivieren. Link-Scanner können nicht für Sie bestätigen.', confirm: 'Anmeldung bestätigen', done: 'Ihre Newsletter-Anmeldung ist bestätigt.', invalid: 'Dieser Bestätigungslink ist ungültig oder abgelaufen.', emailSubject: 'Bestätigen Sie Ihre Newsletter-Anmeldung', emailLead: 'Klicken Sie auf den folgenden Link, um Ihre Newsletter-Anmeldung zu bestätigen:' },
};

function resolveLang(raw: string | null | undefined): MarketingPageLang {
  const lower = (raw ?? 'en').toLowerCase();
  return lower.startsWith('fr') ? 'fr' : lower.startsWith('de') ? 'de' : 'en';
}

function renderConfirmationForm(
  language: MarketingPageLang,
  actionPath: string,
  token: string,
  copy: { title: string; body: string; confirm: string },
): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${copy.title}</title><style>body{font-family:system-ui,sans-serif;background:#f8fafc;margin:0;padding:48px 16px}main{max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:20px;margin:0 0 8px}p{color:#374151;font-size:14px;line-height:1.5}button{margin-top:20px;padding:10px 18px;border-radius:8px;border:0;font-size:14px;background:#111827;color:#fff;cursor:pointer}</style></head><body><main><h1>${copy.title}</h1><p>${copy.body}</p><form method="post" action="${actionPath}"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">${copy.confirm}</button></form></main></body></html>`;
}

function renderResultPage(language: MarketingPageLang, done: boolean, copy: { done: string; invalid: string }): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>VAARG</title></head><body style="font-family:system-ui,sans-serif;padding:48px 16px"><main style="max-width:480px;margin:0 auto">${done ? copy.done : copy.invalid}</main></body></html>`;
}

function isValidTokenShape(token: string | undefined): token is string {
  return Boolean(token && token.length >= 20 && token.length <= 256 && /^[A-Za-z0-9_-]+$/.test(token));
}

@Controller('v1/marketing')
export class MarketingPublicController {
  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    private readonly tenants: TenantContextResolver,
  ) {}

  private pool() {
    return this.database.getPool();
  }

  /** GET renders the confirmation form only — it NEVER unsubscribes. */
  @Get('unsubscribe')
  @Header('Cache-Control', 'no-store')
  @Header('X-Robots-Tag', 'noindex')
  async unsubscribeForm(@Query('token') token: string | undefined, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const tenant = await this.tenants.resolve(request.headers.host, request.headers['x-request-id'] ?? null);
    const language = resolveLang(tenant.language);
    reply.type('text/html; charset=utf-8');
    if (!isValidTokenShape(token)) {
      return renderResultPage(language, false, UNSUBSCRIBE_COPY[language]);
    }
    return renderConfirmationForm(language, '/api/marketing/unsubscribe', token, UNSUBSCRIBE_COPY[language]);
  }

  /** POST performs the atomic withdrawal (one-click header or the rendered form). */
  @Post('unsubscribe')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async unsubscribe(@Req() request: RawBodyAwareRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const tenant = await this.tenants.resolve(request.headers.host, request.headers['x-request-id'] ?? null);
    const language = resolveLang(tenant.language);
    const token = readUnsubscribeToken(request);
    if (!token) {
      reply.type('text/html; charset=utf-8');
      return renderResultPage(language, false, UNSUBSCRIBE_COPY[language]);
    }
    const result = await unsubscribeByToken(this.pool(), { storeId: tenant.storeId, token });
    // RFC 8058: the one-click POST acknowledges 200 with a short body; browsers get the result page.
    const wantsJson = String(request.headers['content-type'] ?? '').includes('application/json') || request.headers['list-unsubscribe-post'] === 'One-Click';
    if (wantsJson) {
      return { status: result.status };
    }
    reply.type('text/html; charset=utf-8');
    return renderResultPage(language, result.status === 'UNSUBSCRIBED' || result.status === 'ALREADY_UNSUBSCRIBED', UNSUBSCRIBE_COPY[language]);
  }

  @Post('optin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async optIn(@Req() request: RawBodyAwareRequest) {
    const emailConfig = resolveEmailPortConfig(process.env);
    if (emailConfig.mode === 'DISABLED' || validateEmailPortConfig(emailConfig).length > 0) {
      throw new ServiceUnavailableException('NEWSLETTER_CONFIRMATION_DELIVERY_UNAVAILABLE');
    }
    const tenant = await this.tenants.resolve(request.headers.host, request.headers['x-request-id'] ?? null);
    const parsed = newsletterOptInRequestSchema.safeParse(readJsonBody(request) ?? request.body);
    if (!parsed.success) {
      throw new BadRequestException('INVALID_OPTIN_REQUEST');
    }
    const outcome = await newsletterOptIn(this.pool(), {
      storeId: tenant.storeId,
      email: parsed.data.email,
      locale: parsed.data.locale ?? null,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    let confirmationIssued = false;
    if (outcome.status === 'PENDING_CONFIRMATION' && outcome.confirmationToken) {
      const origin = safeStorefrontOrigin(`https://${tenant.host}`) || `https://${tenant.host}`;
      const confirmUrl = `${origin}/api/marketing/optin/confirm?token=${encodeURIComponent(outcome.confirmationToken)}`;
      const lang = resolveLang(parsed.data.locale ?? tenant.language);
      const copy = OPTIN_COPY[lang];
      const sendResult = await createEmailPortForConfig(emailConfig).send({
        idempotencyKey: `vaarg.optin.v1.${tenant.storeId}.${parsed.data.idempotencyKey}`.slice(0, 256),
        from: emailConfig.fromAddress,
        to: parsed.data.email,
        subject: copy.emailSubject,
        html: `<!doctype html><html lang="${lang}"><body style="font-family:system-ui,sans-serif;padding:24px"><p>${copy.emailLead}</p><p><a href="${escapeHtml(confirmUrl)}">${copy.confirm}</a></p></body></html>`,
        text: `${copy.emailLead}\n${confirmUrl}`,
        headers: {
          listUnsubscribe: `<${origin}/preferences>`,
          listUnsubscribePost: 'One-Click',
          extra: {},
        },
      });
      if (sendResult.status === 'MODE_DISABLED') {
        throw new ServiceUnavailableException('NEWSLETTER_CONFIRMATION_DELIVERY_UNAVAILABLE');
      }
      confirmationIssued = sendResult.status === 'ACCEPTED' || sendResult.status === 'SIMULATED';
    }
    return newsletterOptInResultSchema.parse({ status: outcome.status, confirmationIssued });
  }

  /** GET renders the confirmation form only — link scanners can never auto-confirm. */
  @Get('optin/confirm')
  @Header('Cache-Control', 'no-store')
  @Header('X-Robots-Tag', 'noindex')
  async optInConfirmForm(@Query('token') token: string | undefined, @Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const tenant = await this.tenants.resolve(request.headers.host, request.headers['x-request-id'] ?? null);
    const language = resolveLang(tenant.language);
    reply.type('text/html; charset=utf-8');
    if (!isValidTokenShape(token)) {
      return renderResultPage(language, false, OPTIN_COPY[language]);
    }
    return renderConfirmationForm(language, '/api/marketing/optin/confirm', token, OPTIN_COPY[language]);
  }

  @Post('optin/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async optInConfirm(@Req() request: RawBodyAwareRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const tenant = await this.tenants.resolve(request.headers.host, request.headers['x-request-id'] ?? null);
    const language = resolveLang(tenant.language);
    const token = readUnsubscribeToken(request) ?? '';
    const wantsJson = String(request.headers['content-type'] ?? '').includes('application/json');
    const result = await confirmNewsletterOptIn(this.pool(), { storeId: tenant.storeId, token });
    if (wantsJson) {
      return { status: result.status };
    }
    reply.type('text/html; charset=utf-8');
    return renderResultPage(language, result.status === 'CONFIRMED' || result.status === 'ALREADY_CONFIRMED', OPTIN_COPY[language]);
  }
}

interface RawBodyAwareRequest extends FastifyRequest {
  rawBody?: Buffer;
}

/** Reads the token from raw bytes only: urlencoded form body, JSON body, or query. */
function readUnsubscribeToken(request: RawBodyAwareRequest): string | null {
  const contentType = String(request.headers['content-type'] ?? '');
  const raw = request.rawBody?.toString('utf8') ?? '';
  if (contentType.includes('application/x-www-form-urlencoded') && raw.length > 0) {
    const match = /(?:^|&)token=([^&]+)/.exec(raw);
    if (match?.[1]) return safeDecode(match[1]);
    return null;
  }
  if (raw.length > 0) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.token === 'string') return parsed.token;
    } catch {
      return null;
    }
  }
  const body = request.body;
  if (body && typeof body === 'object' && typeof (body as Record<string, unknown>).token === 'string') {
    return (body as Record<string, unknown>).token as string;
  }
  return null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return '';
  }
}

function readJsonBody(request: RawBodyAwareRequest): Record<string, unknown> | null {
  const raw = request.rawBody?.toString('utf8');
  if (raw && raw.length > 0) {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const body = request.body;
  if (body && typeof body === 'object') return body as Record<string, unknown>;
  return null;
}
