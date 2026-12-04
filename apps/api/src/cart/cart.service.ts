import { Inject, Injectable } from '@nestjs/common';
import {
  configurationOptionsSchema,
  confirmedConfigurationSchema,
  configurationQuoteSchema,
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
  loadMerchantConfiguration,
  resolveConfiguration,
  normalizeCartAmount,
  confirmCommercialProposal,
  listCommercialProposals,
  recordActionProposalRecord,
  createCartApplication,
  createCartReferenceCipher,
  resolveCommerceGateway,
  resolveStoreCommerceBinding,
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
  private async application(tenant: TenantContext) {
    const binding =
      this.tenants.identify(tenant.host) ??
      (await resolveStoreCommerceBinding(this.database.getPool(), {
        storeId: tenant.storeId,
        host: tenant.host,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      }));
    const encodedKey = process.env.CART_REFERENCE_KEY;
    const version = process.env.CART_REFERENCE_KEY_VERSION;
    if (
      !binding ||
      binding.storeId !== tenant.storeId ||
      binding.country !== tenant.country ||
      binding.language !== tenant.language ||
      binding.currency !== tenant.currency ||
      !encodedKey ||
      !version
    )
      return null;
    const key = Buffer.from(encodedKey, 'base64');
    if (
      key.length !== 32 ||
      key.toString('base64') !== encodedKey ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(version)
    )
      return null;
    const gateway = await resolveCommerceGateway(this.database.getPool(), this.valkey.getRateClient(), binding);
    if (!gateway?.cart) return null;
    return createCartApplication({
      pool: this.database.getPool(),
      port: gateway.cart,
      checkout: gateway.checkout ?? undefined,
      provider: gateway.provider,
      cipher: createCartReferenceCipher(version, key),
      lineKey: key,
      checkoutHosts: gateway.checkoutHosts ?? binding.checkoutHosts ?? [],
      merchantConfiguration: loadMerchantConfiguration(
        process.env.MERCHANT_COMMERCE_CONFIG_JSON,
        tenant.storeId,
      ),
    });
  }
  async get(tenant: TenantContext, session: Pick<VisitorSession, 'sessionId'>) {
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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
    const application = await this.application(tenant);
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

  async configurationOptions(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    input: unknown,
  ) {
    const app = await this.application(tenant);
    if (!app) return configurationOptionsSchema.parse({ rules: [] });
    return app.configurationOptions(
      {
        storeId: tenant.storeId,
        sessionId: session.sessionId,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      },
      input,
    );
  }
  async configure(
    tenant: TenantContext,
    session: Pick<VisitorSession, 'sessionId'>,
    key: string,
    input: unknown,
  ) {
    const app = await this.application(tenant);
    if (!app) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(
      await app.configure(
        {
          storeId: tenant.storeId,
          sessionId: session.sessionId,
          country: tenant.country,
          language: tenant.language,
          currency: tenant.currency,
        },
        key,
        confirmedConfigurationSchema.parse(input),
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
    let configurationQuote: ReturnType<typeof configurationQuoteSchema.parse> | undefined;
    if (input.command.type === 'CONFIGURE') {
      const configuration = input.command.input;
      try {
        resolveConfiguration(
          loadMerchantConfiguration(process.env.MERCHANT_COMMERCE_CONFIG_JSON, tenant.storeId),
          {
            storeId: tenant.storeId,
            country: tenant.country,
            language: tenant.language,
            currency: tenant.currency,
          },
          configuration,
        );
      } catch {
        return cartProposalResultSchema.parse({ status: 'ENGRAVING_UNAVAILABLE' });
      }
      const options = await this.configurationOptions(
        tenant,
        { sessionId: ctx.sessionId },
        { productId: configuration.base.productId, variantId: configuration.base.variantId },
      );
      if (
        !options.rules.some(
          (r) =>
            r.id === configuration.ruleId &&
            r.revision === configuration.revision &&
            r.definition === configuration.definition,
        )
      )
        return cartProposalResultSchema.parse({ status: 'ENGRAVING_UNAVAILABLE' });
      const rule = options.rules.find((r) => r.id === configuration.ruleId)!;
      if (
        !options.base ||
        normalizeCartAmount(options.base.price.amount) !==
          normalizeCartAmount(configuration.base.expectedPrice.amount)
      )
        return cartProposalResultSchema.parse({ status: 'STALE' });
      const parts = [
        {
          label: rule.title,
          variantId: configuration.base.variantId,
          quantity: configuration.base.quantity,
          unitPrice: options.base.price,
        },
      ];
      for (const selection of configuration.selections) {
        const choice = rule.slots
          .find((s) => s.id === selection.slotId)
          ?.choices.find((c) => c.variantId === selection.variantId);
        if (!choice) return cartProposalResultSchema.parse({ status: 'COMPATIBILITY_UNKNOWN' });
        parts.push({
          label: choice.label,
          variantId: choice.variantId,
          quantity: choice.units * configuration.base.quantity,
          unitPrice: choice.price,
        });
      }
      configurationQuote = configurationQuoteSchema.parse({
        title: rule.title,
        processingDays: rule.processingDays,
        expiresAt: rule.verification.expiresAt,
        parts,
      });
      // Full configuration validation is repeated by the application at execution.
    }
    const command =
      input.command.type === 'ADD'
        ? { ...input.command, input: { ...input.command.input, expectedVersion: view.version } }
        : input.command;
    const payload = {
      ...(configurationQuote ? { configurationQuote } : {}),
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
    if (payload.command.type === 'CONFIGURE')
      return this.configure(tenant, session, `proposal:${proposalId}`, {
        confirmed: true,
        configuration: payload.command.input,
      });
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
