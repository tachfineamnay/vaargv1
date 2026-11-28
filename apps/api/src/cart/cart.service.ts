import { Inject, Injectable } from '@nestjs/common';
import {
  cartViewSchema,
  cartProposalRequestSchema,
  cartProposalResultSchema,
  checkoutResultSchema,
  type CartChangeRequest,
  type CheckoutRequest,
  type CartAddRequest,
  type TenantContext,
  type VisitorSession,
} from '@vaarg/shared';
import {
  confirmCommercialProposal,
  listCommercialProposals,
  recordActionProposalRecord,
  createCartApplication,
  createCartReferenceCipher,
  createShopifyCart,
  createShopifyRateLimiter,
} from '@vaarg/persistence';
import type { AuthenticatedToolInvocationContext } from '../intelligence/tool-broker.service.js';
import { DatabaseClient } from '../infra/database-client.js';
import { ValkeyClient } from '../infra/valkey-client.js';
import { TenantContextResolver } from '../tenant/tenant-context.resolver.js';

@Injectable()
export class CartService {
  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(ValkeyClient) private readonly valkey: ValkeyClient,
    @Inject(TenantContextResolver) private readonly tenants: TenantContextResolver,
  ) {}
  async tenantForHost(host: string, correlationId: string) {
    return this.tenants.resolve(host, correlationId);
  }
  private application(tenant: TenantContext) {
    const binding = this.tenants.identify(tenant.host);
    const encodedKey = process.env.CART_REFERENCE_KEY;
    const version = process.env.CART_REFERENCE_KEY_VERSION;
    if (
      !binding ||
      binding.storeId !== tenant.storeId ||
      binding.country !== tenant.country ||
      binding.language !== tenant.language ||
      binding.currency !== tenant.currency ||
      !encodedKey ||
      !version ||
      !process.env[binding.tokenEnv]
    )
      return null;
    const key = Buffer.from(encodedKey, 'base64');
    if (
      key.length !== 32 ||
      key.toString('base64') !== encodedKey ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(version)
    )
      return null;
    const shop = createShopifyCart(
      {
        domain: binding.shopifyDomain,
        token: process.env[binding.tokenEnv],
        apiVersion: '2026-10',
      },
      {
        expectedCurrency: binding.currency,
        rateLimiter: createShopifyRateLimiter(this.valkey.getRateClient(), binding.storeId),
      },
    );
    if (shop.status !== 'READY') return null;
    return createCartApplication({
      pool: this.database.getPool(),
      port: shop.port,
      cipher: createCartReferenceCipher(version, key),
      lineKey: key,
      checkoutHosts: binding.checkoutHosts ?? [],
    });
  }
  async get(tenant: TenantContext, session: Pick<VisitorSession, 'sessionId'>) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.getCart({
        storeId: tenant.storeId,
        sessionId: session.sessionId,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      }),
    );
  }
  async create(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    idempotencyKey: string,
  ) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.ensureCart(
        {
          storeId: tenant.storeId,
          sessionId: session.sessionId,
          country: tenant.country,
          language: tenant.language,
          currency: tenant.currency,
        },
        idempotencyKey,
      ),
    );
  }
  async add(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    idempotencyKey: string,
    input: CartAddRequest,
  ) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.add(
        {
          storeId: tenant.storeId,
          sessionId: session.sessionId,
          country: tenant.country,
          language: tenant.language,
          currency: tenant.currency,
        },
        idempotencyKey,
        input,
      ),
    );
  }
  async change(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    idempotencyKey: string,
    input: CartChangeRequest,
  ) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.change(
        {
          storeId: tenant.storeId,
          sessionId: session.sessionId,
          country: tenant.country,
          language: tenant.language,
          currency: tenant.currency,
        },
        idempotencyKey,
        input,
      ),
    );
  }
  async refresh(tenant: TenantContext, session: Pick<VisitorSession, 'sessionId'>) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.refresh({
        storeId: tenant.storeId,
        sessionId: session.sessionId,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      }),
    );
  }
  async recoverCreation(tenant: TenantContext, session: Pick<VisitorSession, 'sessionId'>) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await application.recoverCreation({
        storeId: tenant.storeId,
        sessionId: session.sessionId,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      }),
    );
  }
  async checkout(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    input: CheckoutRequest,
  ) {
    const application = this.application(tenant);
    if (!application) return checkoutResultSchema.parse({ status: 'NOT_CONFIGURED' });
    return checkoutResultSchema.parse(
      await application.prepareCheckout(
        {
          storeId: tenant.storeId,
          sessionId: session.sessionId,
          country: tenant.country,
          language: tenant.language,
          currency: tenant.currency,
        },
        input,
      ),
    );
  }

  async propose(tenant: TenantContext, ctx: AuthenticatedToolInvocationContext, raw: unknown) {
    const input = cartProposalRequestSchema.parse(raw);
    if (input.command.type === 'ENGRAVING')
      return cartProposalResultSchema.parse({ status: 'ENGRAVING_UNAVAILABLE' });
    if (input.command.type === 'BUNDLE')
      return cartProposalResultSchema.parse({ status: 'COMPATIBILITY_UNKNOWN' });
    const view = await this.get(tenant, { sessionId: ctx.sessionId });
    if (view.status !== 'READY')
      return cartProposalResultSchema.parse({
        status: view.status === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UNKNOWN',
      });
    if (
      view.version !== input.expectedVersion ||
      ('expectedVersion' in input.command.input &&
        input.command.input.expectedVersion !== undefined &&
        input.command.input.expectedVersion !== view.version)
    )
      return cartProposalResultSchema.parse({ status: 'STALE' });
    const command =
      input.command.type === 'ADD'
        ? { ...input.command, input: { ...input.command.input, expectedVersion: view.version } }
        : input.command;
    const payload = {
      expectedVersion: view.version,
      country: tenant.country,
      language: tenant.language,
      currency: tenant.currency,
      command,
    };
    const proposal = await recordActionProposalRecord(this.database.getPool(), {
      storeId: tenant.storeId,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      conversationId: ctx.conversationId,
      customerId: ctx.customerId,
      proposedByRole: ctx.role,
      proposalType: command.type === 'CHECKOUT' ? 'checkout_start' : 'cart_change',
      status: 'pending_confirmation',
      requiresConfirmation: true,
      contextVersion: ctx.contextVersion,
      payload,
      correlationId: ctx.correlationId,
    });
    return cartProposalResultSchema.parse({
      status: 'PROPOSED',
      proposal: { proposalId: proposal.proposalId, expiresAt: proposal.expiresAt, payload },
    });
  }
  async proposals(tenant: TenantContext, session: Pick<VisitorSession, 'sessionId'>) {
    return {
      proposals: await listCommercialProposals(this.database.getPool(), {
        storeId: tenant.storeId,
        sessionId: session.sessionId,
      }),
    };
  }
  async confirmProposal(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    raw: unknown,
  ) {
    const payload = await confirmCommercialProposal(
      this.database.getPool(),
      {
        storeId: tenant.storeId,
        sessionId: session.sessionId,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      },
      raw,
    );
    if (!payload) return { status: 'STALE' as const };
    const proposalId = (raw as { proposalId: string }).proposalId;
    if (payload.command.type === 'ADD')
      return this.add(tenant, session, `proposal:${proposalId}`, {
        ...payload.command.input,
        expectedVersion: payload.expectedVersion,
      });
    if (payload.command.type === 'CHANGE')
      return this.change(tenant, session, `proposal:${proposalId}`, payload.command.input);
    if (payload.command.type === 'CHECKOUT')
      return this.checkout(tenant, session, payload.command.input);
    return { status: 'REJECTED' as const };
  }
}
