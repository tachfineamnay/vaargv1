import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AppError,
  accountAddressesResponseSchema,
  accountExportResponseSchema,
  accountMemoryDeleteResponseSchema,
  accountMemoryMutationResponseSchema,
  accountPersonalizationResponseSchema,
  accountPrivacyRequestListResponseSchema,
  accountMemoryListResponseSchema,
  accountOrderDetailSchema,
  accountOrdersResponseSchema,
  accountOverviewResponseSchema,
  accountPrivacyRequestResponseSchema,
  buildCustomerConcurrencyKey,
  memoryCandidateSchema,
  type AccountDeclarePreferenceRequest,
  type TenantContext,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
import {
  AccountReadError,
  CustomerAuthError,
  CustomerMemoryError,
  PrivacyError,
  completeCustomerLogin,
  createPrivacyRequest,
  declareCustomerMemory,
  deleteCustomerMemory,
  exportCustomerData,
  grantCustomerPersonalization,
  listAccountAddresses,
  listAccountOrders,
  listCustomerMemory,
  listCustomerPrivacyRequests,
  logoutCustomer,
  readAccountOrder,
  readAccountOverview,
  scopedStoreTransaction,
  startCustomerLogin,
  withdrawCustomerPersonalization,
  type CompletedCustomerLogin,
} from '@vaarg/persistence';
import { CustomerContextService, type VerifiedCustomer } from './customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../intelligence/intelligence.tokens.js';

type Tenant = Pick<TenantContext, 'storeId' | 'host' | 'correlationId'>;

const BUDGET_MAX_DAYS = 30;

/**
 * FL09 account application service. Every customer-data operation is keyed
 * by the verified (store, customer) binding read from PostgreSQL for the
 * caller's visitor session; nothing is accepted from the client except
 * validated declarations.
 */
@Injectable()
export class CustomerAccountService {
  private readonly logger = new Logger('CustomerAccount');

  constructor(
    @Inject(CustomerContextService) private readonly context: CustomerContextService,
    @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows: WorkflowOrchestrationPort,
  ) {}

  async overview(tenant: Tenant, sessionId: string | null) {
    const deps = await this.context.identityDeps(tenant.storeId);
    if (!sessionId) {
      return accountOverviewResponseSchema.parse({
        state: deps ? 'ANONYMOUS' : 'NOT_CONFIGURED', customer: null, personalization: null, ordersCoverage: null,
      });
    }
    return accountOverviewResponseSchema.parse(await readAccountOverview(this.context.pool(), deps, tenant.storeId, sessionId));
  }

  async startLogin(tenant: Tenant, sessionId: string, returnPath: string | undefined) {
    const deps = await this.requireDeps(tenant.storeId);
    try {
      const started = await startCustomerLogin(this.context.pool(), deps, {
        storeId: tenant.storeId, sessionId, ...(returnPath ? { returnPath } : {}),
      });
      return { authorizationUrl: started.authorizationUrl };
    } catch (error) {
      throw mapAuthError(error);
    }
  }

  async completeLogin(tenant: Tenant, sessionId: string, code: string, state: string): Promise<CompletedCustomerLogin> {
    const deps = await this.requireDeps(tenant.storeId);
    try {
      return await completeCustomerLogin(this.context.pool(), deps, { storeId: tenant.storeId, sessionId, code, state });
    } catch (error) {
      throw mapAuthError(error);
    }
  }

  async logout(tenant: Tenant, sessionId: string, storefrontOrigin: string) {
    const deps = await this.context.identityDeps(tenant.storeId);
    const result = await logoutCustomer(this.context.pool(), deps, {
      storeId: tenant.storeId, sessionId, postLogoutRedirectUri: `${storefrontOrigin}/`,
    });
    return { loggedOut: true as const, endSessionUrl: result.endSessionUrl };
  }

  async orders(tenant: Tenant, sessionId: string, after: string | null) {
    try {
      return accountOrdersResponseSchema.parse(
        await listAccountOrders(this.context.pool(), await this.context.identityDeps(tenant.storeId), tenant.storeId, sessionId, { after }),
      );
    } catch (error) {
      throw mapAccountError(error);
    }
  }

  async order(tenant: Tenant, sessionId: string, orderGid: string) {
    try {
      return accountOrderDetailSchema.parse(
        await readAccountOrder(this.context.pool(), await this.context.identityDeps(tenant.storeId), tenant.storeId, sessionId, orderGid),
      );
    } catch (error) {
      throw mapAccountError(error);
    }
  }

  async addresses(tenant: Tenant, sessionId: string) {
    try {
      const result = await listAccountAddresses(this.context.pool(), await this.context.identityDeps(tenant.storeId), tenant.storeId, sessionId);
      return accountAddressesResponseSchema.parse({
        status: result.status,
        addresses: result.addresses.map((a) => ({ addressRef: a.addressRef, isDefault: a.isDefault, lines: a.lines })),
      });
    } catch (error) {
      throw mapAccountError(error);
    }
  }

  // ------------------------------------------------------------------ memory

  async listMemory(tenant: Tenant, customer: VerifiedCustomer) {
    const pool = this.context.pool();
    const { memoryVersion, records } = await listCustomerMemory(pool, tenant.storeId, customer.customerId);
    const personalization = await this.personalizationState(tenant.storeId, customer.customerId);
    return accountMemoryListResponseSchema.parse({ memoryVersion, personalization, records });
  }

  async declarePreference(tenant: Tenant, customer: VerifiedCustomer, input: AccountDeclarePreferenceRequest) {
    const now = new Date();
    const days = Math.min(input.expiresInDays ?? BUDGET_MAX_DAYS, BUDGET_MAX_DAYS);
    const candidate = memoryCandidateSchema.safeParse({
      key: input.key,
      value: input.value,
      scope: input.scope,
      subject: input.subject ?? 'SELF',
      polarity: input.scope === 'AVERSION' ? 'NEGATIVE' : 'POSITIVE',
      provenance: 'DECLARED',
      confidence: 1,
      purpose: 'PERSONALIZATION',
      observedAt: now.toISOString(),
      expiresAt: input.scope === 'BUDGET' ? new Date(now.getTime() + days * 86_400_000).toISOString() : null,
      evidence: { kind: 'ACCOUNT_FORM', ref: `account-form:${randomUUID()}`, excerpt: null },
      correctsMemoryId: null,
    });
    if (!candidate.success) throw AppError.unprocessable(candidate.error.issues[0]?.message ?? 'INVALID_CANDIDATE');
    return this.runDeclaration(tenant, customer, candidate.data);
  }

  async correctMemory(tenant: Tenant, customer: VerifiedCustomer, memoryId: string, input: { value: string; polarity: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL' }) {
    const { records } = await listCustomerMemory(this.context.pool(), tenant.storeId, customer.customerId);
    const target = records.find((r) => r.memoryId === memoryId && r.status === 'ACTIVE');
    if (!target) throw AppError.notFound('MEMORY_NOT_FOUND');
    const now = new Date();
    const scope = input.polarity === 'NEGATIVE' && target.scope === 'PREFERENCE' ? 'AVERSION' : target.scope;
    const candidate = memoryCandidateSchema.safeParse({
      key: target.key,
      value: input.value,
      scope,
      subject: target.subject,
      polarity: scope === 'AVERSION' ? 'NEGATIVE' : input.polarity,
      provenance: 'DECLARED',
      confidence: 1,
      purpose: target.purpose,
      observedAt: now.toISOString(),
      expiresAt: target.scope === 'BUDGET' ? new Date(now.getTime() + BUDGET_MAX_DAYS * 86_400_000).toISOString() : null,
      evidence: { kind: 'CORRECTION', ref: `account-correction:${randomUUID()}`, excerpt: null },
      correctsMemoryId: memoryId,
    });
    if (!candidate.success) throw AppError.unprocessable(candidate.error.issues[0]?.message ?? 'INVALID_CANDIDATE');
    return this.runDeclaration(tenant, customer, candidate.data);
  }

  async deleteMemory(tenant: Tenant, customer: VerifiedCustomer, memoryId: string) {
    try {
      return accountMemoryDeleteResponseSchema.parse(
        await deleteCustomerMemory(this.context.pool(), tenant.storeId, customer.customerId, memoryId, {
          cache: this.context.memoryCache(),
        }),
      );
    } catch (error) {
      if (error instanceof CustomerMemoryError && error.code === 'MEMORY_NOT_FOUND') throw AppError.notFound('MEMORY_NOT_FOUND');
      throw error;
    }
  }

  async setPersonalization(tenant: Tenant, customer: VerifiedCustomer, granted: boolean) {
    const pool = this.context.pool();
    if (granted) {
      try {
        await grantCustomerPersonalization(pool, tenant.storeId, customer.customerId);
      } catch (error) {
        if (error instanceof PrivacyError) throw AppError.conflict(error.code);
        throw error;
      }
      await this.context.memoryCache().invalidate(tenant.storeId, customer.customerId);
      return accountPersonalizationResponseSchema.parse({ granted: true, removed: 0 });
    }
    const result = await withdrawCustomerPersonalization(pool, tenant.storeId, customer.customerId, {
      client: this.context.cacheClient(),
    });
    return accountPersonalizationResponseSchema.parse({ granted: false, removed: result.removed, memoryVersion: result.memoryVersion });
  }

  // ----------------------------------------------------------------- privacy

  async exportData(tenant: Tenant, customer: VerifiedCustomer) {
    return accountExportResponseSchema.parse(await exportCustomerData(this.context.pool(), tenant.storeId, customer.customerId));
  }

  async listPrivacyRequests(tenant: Tenant, customer: VerifiedCustomer) {
    const rows = await listCustomerPrivacyRequests(this.context.pool(), tenant.storeId, customer.customerId);
    return accountPrivacyRequestListResponseSchema.parse({
      requests: rows.map((r) => ({
        requestId: r.request_id,
        type: r.type,
        status: r.status,
        createdAt: r.created_at.toISOString(),
        completedAt: r.completed_at ? r.completed_at.toISOString() : null,
      })),
    });
  }

  async requestPrivacyAction(
    tenant: Tenant,
    customer: VerifiedCustomer,
    input: { type: 'erasure' | 'rectification' | 'objection'; detail?: string | undefined },
  ) {
    const day = new Date().toISOString().slice(0, 10);
    const created = await createPrivacyRequest(this.context.pool(), {
      storeId: tenant.storeId,
      type: input.type,
      origin: 'CUSTOMER',
      customerId: customer.customerId,
      // One open request per customer/type/day: replays and double-clicks dedupe.
      dedupeKey: `customer:${customer.customerId}:${input.type}:${day}`,
      detail: input.detail ?? null,
    });
    let status = created.status;
    if (input.type === 'erasure' && created.status === 'pending') {
      status = await this.dispatchErasure(tenant, customer, created.requestId);
    }
    return accountPrivacyRequestResponseSchema.parse({ requestId: created.requestId, type: input.type, status });
  }

  private async dispatchErasure(tenant: Tenant, customer: VerifiedCustomer, requestId: string): Promise<'pending' | 'in_progress'> {
    try {
      await this.workflows.submitWorkflow('vaarg.privacy.deletion_propagation', {
        storeId: tenant.storeId,
        idempotencyKey: `privacy:${requestId}`,
        correlationId: tenant.correlationId,
        concurrencyKey: buildCustomerConcurrencyKey(tenant.storeId, customer.customerId),
        privacyRequestId: requestId,
        subjectCustomerId: customer.customerId,
        subjectSessionId: customer.sessionId,
      });
      return 'in_progress';
    } catch {
      // The request is durable (privacy_requests.pending); it is not reported as done.
      this.logger.warn({ event: 'privacy_erasure_dispatch_deferred', storeId: tenant.storeId });
      return 'pending';
    }
  }

  private async runDeclaration(tenant: Tenant, customer: VerifiedCustomer, candidate: Parameters<typeof declareCustomerMemory>[3]) {
    try {
      const result = await declareCustomerMemory(this.context.pool(), tenant.storeId, customer.customerId, candidate, {
        cache: this.context.memoryCache(),
      });
      return accountMemoryMutationResponseSchema.parse({
        accepted: result.submitted.accepted,
        duplicates: result.submitted.duplicates,
        rejected: result.submitted.rejected.map((r) => r.reason),
        memoryVersion: result.consolidation?.memoryVersion ?? null,
      });
    } catch (error) {
      if (error instanceof CustomerMemoryError) {
        throw error.code === 'MEMORY_NOT_FOUND' ? AppError.notFound(error.code) : AppError.conflict(error.code);
      }
      throw error;
    }
  }

  private async personalizationState(storeId: string, customerId: string): Promise<boolean | null> {
    return scopedStoreTransaction(this.context.pool(), storeId, async (client) => {
      const r = await client.query<{ granted: boolean }>(
        `SELECT granted FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2 AND purpose='personalization'`,
        [storeId, customerId],
      );
      return r.rows[0]?.granted ?? null;
    });
  }

  private async requireDeps(storeId: string) {
    const deps = await this.context.identityDeps(storeId);
    if (!deps) throw AppError.unavailable('CUSTOMER_ACCOUNT_NOT_CONFIGURED');
    return deps;
  }
}

function mapAuthError(error: unknown): unknown {
  if (!(error instanceof CustomerAuthError)) return error;
  if (error.code === 'NOT_CONFIGURED') return AppError.unavailable('CUSTOMER_ACCOUNT_NOT_CONFIGURED');
  if (error.code === 'LIMITED_SCOPE') return AppError.forbidden('LIMITED_SCOPE');
  if (error.code === 'DISCOVERY_FAILED' || error.code === 'CUSTOMER_API_FAILED') return AppError.unavailable(error.code);
  // State/nonce/PKCE/token/issuer failures: generic 400 with a stable code only.
  return AppError.badRequest(error.code);
}

function mapAccountError(error: unknown): unknown {
  if (!(error instanceof AccountReadError)) return error;
  switch (error.code) {
    case 'ANONYMOUS':
      return AppError.unauthorized('ANONYMOUS');
    case 'REAUTH_REQUIRED':
      return AppError.unauthorized('REAUTH_REQUIRED');
    case 'NOT_FOUND':
      return AppError.notFound('ORDER_NOT_FOUND');
    case 'LIMITED_SCOPE':
      return AppError.forbidden('LIMITED_SCOPE');
    case 'NOT_CONFIGURED':
      return AppError.unavailable('CUSTOMER_ACCOUNT_NOT_CONFIGURED');
    default:
      return AppError.unavailable('CUSTOMER_ACCOUNT_UNAVAILABLE');
  }
}
