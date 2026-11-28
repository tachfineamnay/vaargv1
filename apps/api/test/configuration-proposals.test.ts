import { afterEach, expect, it, vi } from 'vitest';
import { ToolBrokerService } from '../src/intelligence/tool-broker.service.js';
import { CartService } from '../src/cart/cart.service.js';
import { CartController } from '../src/cart/cart.controller.js';
import { ConversationService } from '../src/intelligence/conversation.service.js';
import { buildVaargSurfaceId, emptyConsentState } from '@vaarg/shared';
import type { FastifyRequest } from 'fastify';
const db = vi.hoisted(() => ({
  record: vi.fn(),
  confirm: vi.fn(),
  resolve: vi.fn(),
  begin: vi.fn(async () => ({ kind: 'started', invocationId: 'synthetic-invocation' })),
  finalize: vi.fn(async () => undefined),
}));
vi.mock('@vaarg/persistence', async (original) => ({
  ...(await original<typeof import('@vaarg/persistence')>()),
  beginToolInvocationAudit: db.begin,
  finalizeToolInvocationAudit: db.finalize,
  getCompatibleOptions: vi.fn(async () => null),
  recordActionProposalRecord: db.record,
  confirmCommercialProposal: db.confirm,
  resolveConfiguration: db.resolve,
}));
const tenant = {
  storeId: '11111111-1111-4111-8111-111111111111',
  host: 'synthetic.example',
  storeStatus: 'active' as const,
  correlationId: '55555555-5555-4555-8555-555555555555',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
};
const session = { sessionId: '22222222-2222-4222-8222-222222222222' };
const money = { amount: '12.00', currencyCode: 'EUR' };
const configuration = {
  ruleId: 'synthetic',
  revision: 'r1',
  definition: 'a'.repeat(64),
  expectedVersion: 1,
  base: {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    quantity: 1,
    expectedPrice: money,
  },
  selections: [{ slotId: 'service', variantId: 'gid://shopify/ProductVariant/2' }],
  engraving: { text: 'ABC', font: 'Synthetic', position: 'Back' },
};
const options = {
  base: {
    productId: configuration.base.productId,
    variantId: configuration.base.variantId,
    price: money,
  },
  rules: [
    {
      id: 'synthetic',
      kind: 'ENGRAVING',
      mechanism: 'INDEPENDENT_LINES_V1',
      eligible: [
        { productId: configuration.base.productId, variantIds: [configuration.base.variantId] },
      ],
      markets: [{ country: 'FR', language: 'FR', currency: 'EUR' }],
      engraving: {
        serviceSlotId: 'service',
        allowedCharacters: 'ABC',
        minimumLength: 1,
        maximumLength: 8,
        fonts: ['Synthetic'],
        positions: ['Back'],
        fontRequired: true,
        positionRequired: true,
        attributeKeys: { text: 'Engraving', font: 'Font', position: 'Position' },
      },
      revision: 'r1',
      definition: configuration.definition,
      title: 'Synthetic verified engraving',
      processingDays: { minimum: 2, maximum: 4 },
      verification: { state: 'VERIFIED', expiresAt: '2999-01-01T00:00:00Z' },
      slots: [
        {
          id: 'service',
          label: 'Synthetic service',
          required: true,
          choices: [
            {
              productId: 'gid://shopify/Product/2',
              variantId: 'gid://shopify/ProductVariant/2',
              label: 'Synthetic service',
              price: money,
              units: 1,
            },
          ],
        },
      ],
    },
  ],
};
afterEach(() => vi.restoreAllMocks());
it('persists CONFIGURE without execution, includes exact verified part prices/delays, then confirms via the same application method and stable ledger key', async () => {
  const service = new CartService({ getPool: () => ({}) } as never, {} as never, {} as never);
  const configure = vi.spyOn(service, 'configure').mockResolvedValue({ status: 'UNAVAILABLE' });
  vi.spyOn(service, 'get').mockResolvedValue({ status: 'READY', version: 1 } as never);
  vi.spyOn(service, 'configurationOptions').mockResolvedValue(options as never);
  db.resolve.mockReturnValue({});
  db.record.mockResolvedValue({
    proposalId: '33333333-3333-4333-8333-333333333333',
    expiresAt: '2999-01-01T00:00:00Z',
  });
  vi.spyOn(service, 'tenantForHost').mockResolvedValue(tenant);
  const broker = new ToolBrokerService(
    { getPool: () => ({}) } as never,
    [tenant] as never,
    { capabilitiesForServerVerifiedSession: () => ({}) } as never,
    service,
  );
  const discovered = await broker.invoke({
    ...session,
    storeId: tenant.storeId,
    role: 'commerce',
    roleVerified: true,
    contextVersion: 1,
    capability: 'get_compatible_options',
    rawArguments: {
      shopifyGid: configuration.base.productId,
      variantGid: configuration.base.variantId,
    },
  } as never);
  expect(discovered).toMatchObject({
    compatibility: 'VERIFIED',
    verifiedConfiguration: { rules: [{ definition: configuration.definition }] },
  });
  const result = (await broker.invoke({
    ...session,
    storeId: tenant.storeId,
    role: 'commerce',
    roleVerified: true,
    contextVersion: 1,
    capability: 'propose_cart_change',
    rawArguments: { expectedVersion: 1, command: { type: 'CONFIGURE', input: configuration } },
  } as never)) as Awaited<ReturnType<CartService['propose']>>;
  expect(result.status).toBe('PROPOSED');
  expect(configure).not.toHaveBeenCalled();
  if (result.status !== 'PROPOSED') throw new Error('proposal');
  expect(result.proposal.payload.configurationQuote?.parts).toHaveLength(2);
  expect(result.proposal.payload.configurationQuote?.processingDays.maximum).toBe(4);
  expect(db.record.mock.calls.at(-1)?.[1]).toMatchObject({
    storeId: tenant.storeId,
    sessionId: session.sessionId,
    requiresConfirmation: true,
  });
  db.confirm.mockResolvedValue(result.proposal.payload);
  await service.confirmProposal(tenant, session, {
    proposalId: result.proposal.proposalId,
    confirmed: true,
    payload: result.proposal.payload,
  });
  expect(configure).toHaveBeenCalledWith(
    tenant,
    session,
    `proposal:${result.proposal.proposalId}`,
    { confirmed: true, configuration },
  );
  db.resolve.mockImplementation(() => {
    throw new Error('unverified');
  });
  expect(
    (
      await service.propose(tenant, session as never, {
        expectedVersion: 1,
        command: { type: 'CONFIGURE', input: configuration },
      })
    ).status,
  ).toBe('ENGRAVING_UNAVAILABLE');
});
it('enforces verified sessions, strict payload and same-origin on configuration and option endpoints', async () => {
  const cart = {
    configure: vi.fn(async () => ({ status: 'UNAVAILABLE' })),
    configurationOptions: vi.fn(async () => ({ rules: [] })),
  };
  const controller = new CartController(
    cart as never,
    { resolve: async () => tenant } as never,
    { current: async () => ({ ...session, status: 'active' }) } as never,
  );
  const request = {
    headers: {
      host: tenant.host,
      origin: `https://${tenant.host}`,
      cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
      'idempotency-key': 'synthetic-config',
    },
  } as unknown as FastifyRequest;
  const input = { confirmed: true, configuration };
  await expect(
    controller.configure({ ...input, storeId: 'forged' }, {}, request),
  ).rejects.toThrow();
  await expect(
    controller.configure(input, {}, {
      headers: { ...request.headers, origin: 'https://evil.example' },
    } as FastifyRequest),
  ).rejects.toThrow();
  expect(cart.configure).not.toHaveBeenCalled();
  await controller.configure(input, {}, request);
  expect(cart.configure).toHaveBeenCalledWith(
    tenant,
    expect.objectContaining(session),
    'synthetic-config',
    input,
  );
  await controller.configurationOptions(
    { productId: configuration.base.productId, variantId: configuration.base.variantId },
    {},
    request,
  );
  expect(cart.configurationOptions).toHaveBeenCalled();
});
it('A2UI configuration confirmation is session-owned and routed to CartService, never an agent mutation', async () => {
  const cart = { configure: vi.fn(async () => ({ status: 'UNAVAILABLE' })) };
  const service = new ConversationService(
    { getPool: () => ({}) } as never,
    { getContext: async () => ({ contextVersion: 7, experienceRevision: 3 }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    cart as never,
  );
  const surfaceId = buildVaargSurfaceId(session.sessionId, 'adaptive');
  const action = {
    version: '1.0',
    action: {
      name: 'configure_merchandise',
      surfaceId,
      sourceComponentId: 'commerce-engraving',
      timestamp: new Date().toISOString(),
      context: { confirmed: true, configuration },
    },
  };
  const result = await service.executeUiAction(
    tenant,
    session as never,
    emptyConsentState(),
    action,
    'ui-confirm',
  );
  expect(result).toMatchObject({ status: 'APPLIED', cartResult: { status: 'UNAVAILABLE' } });
  expect(cart.configure).toHaveBeenCalledTimes(1);
  await service.executeUiAction(
    tenant,
    session as never,
    emptyConsentState(),
    action,
    'ui-confirm',
  );
  expect(cart.configure).toHaveBeenCalledTimes(1);
  await expect(
    service.executeUiAction(
      tenant,
      { sessionId: '44444444-4444-4444-8444-444444444444' } as never,
      emptyConsentState(),
      action,
      'ui-confirm',
    ),
  ).rejects.toThrow('SURFACE_SESSION_MISMATCH');
  await expect(
    service.executeUiAction(
      tenant,
      session as never,
      emptyConsentState(),
      { ...action, action: { ...action.action, context: { confirmed: false, configuration } } },
      'other',
    ),
  ).rejects.toThrow();
});
