import { describe, expect, it } from 'vitest';
import {
  ROLE_PERMISSIONS,
  analyzeSegmentDefinition,
  canTransitionSupportCase,
  compileSupportCardSurface,
  customerSupportCaseViewSchema,
  lifecycleOf,
  permissionAllowedForRole,
  permissionsForRole,
  segmentDefinitionSchema,
} from '../src/index.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const PROPOSAL = '33333333-3333-4333-8333-333333333333';

describe('FL10 merchant contracts', () => {
  it('derives effective permissions from role grants AND data purposes', () => {
    expect(permissionsForRole('owner')).toEqual(expect.arrayContaining(['support:internal', 'customers:memory', 'operations:read', 'settings:write']));
    const marketing = permissionsForRole('marketing');
    expect(marketing).toEqual(expect.arrayContaining(['customers:memory', 'customers:value', 'segments:write', 'audience:marketing']));
    for (const p of ['support:read', 'support:internal', 'notes:service:read', 'operations:read', 'settings:write'] as const) expect(marketing).not.toContain(p);
    const support = permissionsForRole('support');
    expect(support).toEqual(expect.arrayContaining(['support:read', 'support:internal', 'customers:orders', 'notes:service:write']));
    for (const p of ['customers:memory', 'customers:value', 'segments:read', 'audience:marketing', 'metrics:read', 'notes:commercial:read'] as const) expect(support).not.toContain(p);
    expect(permissionAllowedForRole('support', 'customers:memory')).toBe(false);
    expect(ROLE_PERMISSIONS.support).toContain('consents:read');
  });

  it('bounds segment ASTs and rejects anything but typed values', () => {
    const ok = segmentDefinitionSchema.parse({ op: 'AND', rules: [{ field: 'net_amount', currency: 'EUR', cmp: 'gte', value: '100.50' }, { op: 'OR', rules: [{ field: 'lifecycle', value: 'NEW' }, { field: 'permission', purpose: 'marketing_email', granted: true }] }] });
    expect(analyzeSegmentDefinition(ok).dependencies).toEqual(['CONSENT', 'METRICS', 'ORDERS']);
    expect(segmentDefinitionSchema.safeParse({ op: 'AND', rules: [{ field: 'net_amount', currency: 'EUR', cmp: 'gte', value: "1 OR 1=1" }] }).success).toBe(false);
    expect(segmentDefinitionSchema.safeParse({ op: 'AND', rules: [{ field: 'sql', value: 'select 1' }] }).success).toBe(false);
    expect(segmentDefinitionSchema.safeParse({ op: 'AND', rules: [{ field: 'net_amount', cmp: 'gte', value: '1' }] }).success).toBe(false); // currency required: no implicit cross-currency
    const deep = { op: 'AND', rules: [{ op: 'OR', rules: [{ op: 'AND', rules: [{ op: 'OR', rules: [{ field: 'lifecycle', value: 'NEW' }] }] }] }] };
    expect(segmentDefinitionSchema.safeParse(deep).success).toBe(false);
    const many = { op: 'OR', rules: Array.from({ length: 3 }, () => ({ op: 'AND', rules: Array.from({ length: 8 }, () => ({ field: 'lifecycle', value: 'NEW' })) })) };
    expect(segmentDefinitionSchema.safeParse(many).success).toBe(false);
  });

  it('computes lifecycle deterministically and enforces the support state machine', () => {
    const asOf = new Date('2026-11-28T00:00:00Z');
    const daysAgo = (d: number) => new Date(asOf.getTime() - d * 86_400_000);
    expect(lifecycleOf(0, null, asOf)).toBe('PROSPECT');
    expect(lifecycleOf(1, daysAgo(10), asOf)).toBe('NEW');
    expect(lifecycleOf(3, daysAgo(100), asOf)).toBe('ACTIVE');
    expect(lifecycleOf(1, daysAgo(200), asOf)).toBe('AT_RISK');
    expect(lifecycleOf(5, daysAgo(400), asOf)).toBe('LAPSED');
    expect(canTransitionSupportCase('OPEN', 'RESOLVED')).toBe(true);
    expect(canTransitionSupportCase('OPEN', 'CLOSED')).toBe(false);
    expect(canTransitionSupportCase('RESOLVED', 'OPEN')).toBe(true);
    expect(canTransitionSupportCase('CLOSED', 'OPEN')).toBe(false);
  });

  it('keeps internal notes structurally out of customer support payloads', () => {
    const view = {
      case: { caseId: CASE, caseNumber: 1, subject: 's', category: 'OTHER', priority: 'NORMAL', status: 'OPEN', escalated: false, origin: 'CUSTOMER', orderRef: null, version: 1, createdAt: '2026-11-28T00:00:00.000Z', updatedAt: '2026-11-28T00:00:00.000Z', lastCustomerMessageAt: null },
      messages: [], order: null, policy: null, canReopen: false, canEscalate: true,
    };
    expect(customerSupportCaseViewSchema.safeParse(view).success).toBe(true);
    expect(customerSupportCaseViewSchema.safeParse({ ...view, internalNotes: [] }).success).toBe(false);
    expect(customerSupportCaseViewSchema.safeParse({ ...view, case: { ...view.case, assigneeMerchantUserId: null } }).success).toBe(false);
  });

  it('compiles SupportCard surfaces only for server-authorized case/proposal/order references', () => {
    const surface = compileSupportCardSurface({
      sessionId: SESSION,
      cards: [{ key: PROPOSAL, caseReference: null, proposalReference: PROPOSAL, escalationAvailable: true, topic: 'ORDER_STATUS' }],
      authorizedSupportReferences: new Set([PROPOSAL]),
    });
    expect(surface.messages).toHaveLength(2);
    expect(() => compileSupportCardSurface({ sessionId: SESSION, cards: [{ key: CASE, caseReference: CASE, escalationAvailable: false }], authorizedSupportReferences: new Set([PROPOSAL]) })).toThrow(/UNAUTHORIZED/);
    expect(() =>
      compileSupportCardSurface({ sessionId: SESSION, cards: [{ key: CASE, caseReference: CASE, escalationAvailable: false, orderReference: 'gid://shopify/Order/1' }], authorizedSupportReferences: new Set([CASE]), authorizedOrderReferences: new Set() }),
    ).toThrow(/UNAUTHORIZED/);
  });
});
