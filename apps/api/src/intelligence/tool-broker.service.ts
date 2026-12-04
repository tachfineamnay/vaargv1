import { CartService } from '../cart/cart.service.js';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ACTIVE_TOOL_CAPABILITIES,
  AppError,
  FORBIDDEN_RUNTIME_TOOLS,
  TOOL_CAPABILITY_INPUT_SCHEMAS,
  TOOL_CAPABILITY_OUTPUT_SCHEMAS,
  UNAVAILABLE_FUTURE_CAPABILITIES,
  findForbiddenAuthorityKeys,
  getEffectiveCapabilitiesForRole,
  type ActiveToolCapability,
  type AgentRole,
  type BrokerCompareProductsInput,
  type BrokerGetCompatibleOptionsInput,
  type BrokerGetProductInput,
  type BrokerGetRecommendationsInput,
  type BrokerGetRelatedProductsInput,
  type BrokerGetOrderStatusInput,
  type BrokerGetVariantInput,
  type BrokerProposeMemoryUpdateInput,
  type BrokerProposeCompositionInput,
  type BrokerSearchCatalogInput,
  type BrokerUpdateExplicitCriteriaInput,
  type UnavailableFutureCapability,
  type WorkflowOrchestrationPort,
  buildCustomerConcurrencyKey,
  memoryCandidateSchema,
  supportProposalPayloadSchema,
  type MemoryCandidate,
} from '@vaarg/shared';
import {
  advanceRunContextVersion,
  beginToolInvocationAudit,
  compareProducts,
  finalizeToolInvocationAudit,
  getCompatibleOptions,
  getProduct,
  getRelatedProducts,
  getVariant,
  recordActionProposalRecord,
  recordDeniedToolInvocation,
  readCustomerMemorySummary,
  readPersonalizationGranted,
  readVerifiedOrderStatus,
  readOwnSupportCasesForAgent,
  resolveVerifiedPolicy,
  scopedStoreTransaction,
  submitMemoryCandidates,
  type StorefrontBinding,
} from '@vaarg/persistence';
import { CustomerContextService } from '../customer/customer-context.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from './intelligence.tokens.js';
import { DatabaseClient } from '../infra/database-client.js';
import { ExperienceService } from '../experience/experience.service.js';

export interface AuthenticatedToolInvocationContext {
  storeId: string;
  rootRunId: string;
  runId: string;
  conversationId: string;
  sessionId: string;
  customerId: string | null;
  role: AgentRole;
  roleVerified: boolean;
  contextVersion: number;
  correlationId: string;
  capability: string;
  rawArguments: unknown;
  toolCallId?: string | undefined;
  idempotencyKey?: string | undefined;
}

function refStringFromLookup(ref: { shopifyGid: string } | { productRef: string } | { handle: string }): string {
  return 'productRef' in ref ? ref.productRef : 'shopifyGid' in ref ? ref.shopifyGid : ref.handle;
}

@Injectable()
export class ToolBrokerService {
  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject('STOREFRONT_BINDINGS') private readonly bindings: StorefrontBinding[],
    @Inject(ExperienceService) private readonly experience: ExperienceService,
    @Optional() @Inject(CartService) private readonly cart?: CartService,
    @Optional() @Inject(CustomerContextService) private readonly customers?: CustomerContextService,
    @Optional() @Inject(WORKFLOW_ORCHESTRATION_PORT) private readonly workflows?: WorkflowOrchestrationPort,
  ) {}

  /**
   * FL09: the only customer an agent may touch is the one verified in
   * PostgreSQL for the run's own visitor session. The run's cached
   * `customerId` must agree; otherwise access is denied (no cross-customer
   * or stale-identity reads/writes).
   */
  private async verifiedCustomerForRun(ctx: AuthenticatedToolInvocationContext): Promise<string | null> {
    if (!this.customers) return null;
    const verified = await this.customers.verifiedCustomer(ctx.storeId, ctx.sessionId);
    if (verified.state !== 'AUTHENTICATED') return null;
    if (ctx.customerId !== null && ctx.customerId !== verified.customer.customerId) {
      throw AppError.forbidden('CUSTOMER_BINDING_MISMATCH: run customer does not match the verified session customer');
    }
    return verified.customer.customerId;
  }

  private resolveBindingForStore(storeId: string): StorefrontBinding {
    const binding = this.bindings.find((entry) => entry.storeId === storeId);
    if (!binding) {
      throw AppError.unavailable(
        `STOREFRONT_BINDING_MISSING: No verified binding for store ${storeId}`,
      );
    }
    return binding;
  }

  async invoke(ctx: AuthenticatedToolInvocationContext): Promise<Record<string, unknown>> {
    const pool = this.database.getPool();
    const startedMs = Date.now();

    // 1. Explicitly block dangerous runtime/host/system/admin tools
    if (FORBIDDEN_RUNTIME_TOOLS.has(ctx.capability)) {
      const msg = `FORBIDDEN_RUNTIME_TOOL: Capability "${ctx.capability}" is strictly prohibited`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability: ctx.capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'denied',
        errorCode: 'FORBIDDEN_RUNTIME_TOOL',
        errorMessage: msg,
      });
      throw AppError.forbidden(msg);
    }

    // 2. Explicitly refuse FL08-FL11 capabilities with structured unavailability
    if (ctx.capability in UNAVAILABLE_FUTURE_CAPABILITIES) {
      const info = UNAVAILABLE_FUTURE_CAPABILITIES[ctx.capability as UnavailableFutureCapability];
      const msg = `CAPABILITY_UNAVAILABLE (${info.implementedIn}): ${info.reason}`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability: ctx.capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'denied',
        errorCode: 'CAPABILITY_UNAVAILABLE',
        errorMessage: msg,
      });
      throw AppError.unavailable(msg);
    }

    // 3. Verify capability exists in the active registry
    if (!(ACTIVE_TOOL_CAPABILITIES as readonly string[]).includes(ctx.capability)) {
      const msg = `UNKNOWN_CAPABILITY: "${ctx.capability}" is not registered in ToolBroker`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability: ctx.capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'denied',
        errorCode: 'UNKNOWN_CAPABILITY',
        errorMessage: msg,
      });
      throw AppError.forbidden(msg);
    }
    const capability = ctx.capability as ActiveToolCapability;

    // 4. Reject authority-bearing fields supplied by agent arguments (zero trust in agent identity args)
    const forbiddenKeys = findForbiddenAuthorityKeys(ctx.rawArguments);
    if (forbiddenKeys.length > 0) {
      const msg = `AUTHORITY_FIELD_FORBIDDEN: Agent arguments must never supply authority fields (${forbiddenKeys.join(', ')})`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'denied',
        errorCode: 'AUTHORITY_FIELD_FORBIDDEN',
        errorMessage: msg,
      });
      throw AppError.forbidden(msg);
    }

    // 5. Enforce role-based capability policy + unverified child safe-read intersection
    const allowedCapabilities = getEffectiveCapabilitiesForRole(ctx.role, ctx.roleVerified);
    if (!allowedCapabilities.includes(capability)) {
      const msg = ctx.roleVerified
        ? `ROLE_CAPABILITY_DENIED: Role "${ctx.role}" is not permitted to invoke "${capability}"`
        : `UNVERIFIED_CHILD_ROLE_DENIED: Unverified child session restricted to safe read capabilities; "${capability}" is denied`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'denied',
        errorCode: ctx.roleVerified ? 'ROLE_CAPABILITY_DENIED' : 'UNVERIFIED_CHILD_ROLE_DENIED',
        errorMessage: msg,
      });
      throw AppError.forbidden(msg);
    }

    // 6. Strict Zod input validation
    const inputSchema = TOOL_CAPABILITY_INPUT_SCHEMAS[capability];
    const parsedInput = inputSchema.safeParse(ctx.rawArguments ?? {});
    if (!parsedInput.success) {
      const msg = `TOOL_INPUT_INVALID: ${parsedInput.error.issues.map((i) => i.message).join('; ')}`;
      await recordDeniedToolInvocation(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        role: ctx.role,
        roleVerified: ctx.roleVerified,
        capability,
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        rawInput: ctx.rawArguments,
        correlationId: ctx.correlationId,
        contextVersion: ctx.contextVersion,
        status: 'validation_failed',
        errorCode: 'TOOL_INPUT_INVALID',
        errorMessage: msg,
      });
      throw AppError.badRequest(msg);
    }

    const argIdempotencyKey =
      typeof (parsedInput.data as { idempotencyKey?: string }).idempotencyKey === 'string'
        ? (parsedInput.data as { idempotencyKey?: string }).idempotencyKey
        : undefined;
    const effectiveIdempotencyKey = ctx.idempotencyKey ?? argIdempotencyKey;

    // 7. Atomic deadline/cancellation check + shared tool-call budget reservation + idempotency check
    const auditStart = await beginToolInvocationAudit(pool, {
      storeId: ctx.storeId,
      rootRunId: ctx.rootRunId,
      runId: ctx.runId,
      sessionId: ctx.sessionId,
      role: ctx.role,
      roleVerified: ctx.roleVerified,
      capability,
      ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
      ...(effectiveIdempotencyKey ? { idempotencyKey: effectiveIdempotencyKey } : {}),
      rawInput: parsedInput.data,
      correlationId: ctx.correlationId,
      contextVersion: ctx.contextVersion,
      reserveBudgetSlot: true,
    });

    if (auditStart.kind === 'replayed') {
      return auditStart.cachedOutput;
    }

    if (auditStart.kind === 'budget_exceeded') {
      throw AppError.forbidden(auditStart.reason);
    }

    const invocationId = auditStart.invocationId;
    try {
      const binding = this.resolveBindingForStore(ctx.storeId);
      const rawOutput = await this.executeValidatedCapability(
        capability,
        parsedInput.data,
        ctx,
        binding,
      );

      // 8. Strict Zod output validation before returning to agent
      const outputSchema = TOOL_CAPABILITY_OUTPUT_SCHEMAS[capability];
      const validatedOutput = outputSchema.parse(rawOutput) as Record<string, unknown>;

      await finalizeToolInvocationAudit(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        invocationId,
        status: 'succeeded',
        output: validatedOutput,
        durationMs: Date.now() - startedMs,
        releaseReservedBudgetSlot: true,
      });

      return validatedOutput;
    } catch (err) {
      const code = err instanceof AppError ? err.kind.toUpperCase() : 'TOOL_EXECUTION_FAILED';
      const msg = err instanceof Error ? err.message : 'Tool execution failed';
      await finalizeToolInvocationAudit(pool, {
        storeId: ctx.storeId,
        rootRunId: ctx.rootRunId,
        invocationId,
        status: 'failed',
        errorCode: code,
        errorMessage: msg,
        durationMs: Date.now() - startedMs,
        releaseReservedBudgetSlot: true,
      });
      throw err;
    }
  }

  private async executeValidatedCapability(
    capability: ActiveToolCapability,
    data: unknown,
    ctx: AuthenticatedToolInvocationContext,
    binding: StorefrontBinding,
  ): Promise<unknown> {
    const pool = this.database.getPool();
    const marketScope = {
      storeId: binding.storeId,
      country: binding.country,
      language: binding.language,
    };
    const expCaps = this.experience.capabilitiesForServerVerifiedSession({
      storeId: binding.storeId,
      country: binding.country,
      language: binding.language,
      currency: binding.currency,
      sessionId: ctx.sessionId,
    });

    switch (capability) {
      case 'get_cart':
      case 'propose_cart_change':
      case 'propose_checkout': {
        if (!this.cart) throw AppError.unavailable('COMMERCE_NOT_CONFIGURED');
        const tenant = await this.cart.tenantForHost(binding.host, ctx.correlationId);
        if (capability === 'get_cart') return this.cart.get(tenant, { sessionId: ctx.sessionId });
        return this.cart.propose(tenant, ctx, data);
      }

      case 'search_catalog': {
        const input = data as BrokerSearchCatalogInput;
        const constraints = input.constraints
          ? {
              ...input.constraints,
              ...((input.constraints.priceMin !== undefined ||
                input.constraints.priceMax !== undefined) &&
              !input.constraints.currency
                ? { currency: binding.currency }
                : {}),
            }
          : {};
        return expCaps.searchCatalog({
          scope: marketScope,
          mode: input.mode,
          ...(input.q ? { q: input.q } : {}),
          limit: input.limit,
          constraints,
        });
      }

      case 'get_product': {
        const input = data as BrokerGetProductInput;
        const detail = await getProduct(pool, marketScope, refStringFromLookup(input));
        return {
          found: detail !== null,
          detail,
        };
      }

      case 'get_variant': {
        const input = data as BrokerGetVariantInput;
        try {
          const detail = await getVariant(pool, marketScope, input.variantGid);
          return {
            found: detail !== null,
            detail,
          };
        } catch {
          return {
            found: false,
            detail: null,
          };
        }
      }

      case 'compare_products': {
        const input = data as BrokerCompareProductsInput;
        const refs = input.products.map(refStringFromLookup);
        return compareProducts(pool, marketScope, refs);
      }

      case 'get_compatible_options': {
        const input = data as BrokerGetCompatibleOptionsInput;
        const detail = await getCompatibleOptions(pool, marketScope, refStringFromLookup(input));
        let verifiedConfiguration;
        if ('variantGid' in input && refStringFromLookup(input).startsWith('gid://shopify/') && this.cart) {
          const tenant = await this.cart.tenantForHost(binding.host, ctx.correlationId);
          verifiedConfiguration = await this.cart.configurationOptions(
            tenant,
            { sessionId: ctx.sessionId },
            { productId: refStringFromLookup(input), variantId: input.variantGid },
          );
        }
        return {
          found: detail !== null || Boolean(verifiedConfiguration?.rules.length),
          compatibility: verifiedConfiguration?.rules.length
            ? ('VERIFIED' as const)
            : ('UNKNOWN' as const),
          ...(verifiedConfiguration ? { verifiedConfiguration } : {}),
          detail,
        };
      }

      case 'get_related_products': {
        const input = data as BrokerGetRelatedProductsInput;
        return getRelatedProducts(
          pool,
          marketScope,
          refStringFromLookup(input.product),
          input.limit,
        );
      }

      case 'get_experience_context': {
        return expCaps.getExperienceContext();
      }

      case 'get_recommendations': {
        const input = data as BrokerGetRecommendationsInput;
        return expCaps.getRecommendations({
          limit: input.limit,
          ...(input.seedProductRef !== undefined ? { seedProductRef: input.seedProductRef } : {}),
          ...(input.constraints ? { constraints: input.constraints } : {}),
          signals: [],
          contextVersion: ctx.contextVersion,
        });
      }

      case 'propose_experience_composition': {
        const input = data as BrokerProposeCompositionInput;
        const composition = await expCaps.proposeExperienceComposition({
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        const proposal = await recordActionProposalRecord(pool, {
          storeId: ctx.storeId,
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          sessionId: ctx.sessionId,
          customerId: ctx.customerId,
          proposedByRole: ctx.role,
          proposalType: 'experience_composition',
          status: 'proposed',
          requiresConfirmation: false,
          contextVersion: composition.contextVersion,
          payload: composition as unknown as Record<string, unknown>,
          correlationId: ctx.correlationId,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        });
        return {
          proposalId: proposal.proposalId,
          status: 'proposed' as const,
          composition,
        };
      }

      case 'update_explicit_criteria': {
        if (ctx.role !== 'master' || !ctx.roleVerified) {
          throw AppError.forbidden(
            'CRITERIA_UPDATE_MASTER_ONLY: Only verified Master role may update explicit exploration criteria',
          );
        }
        const input = data as BrokerUpdateExplicitCriteriaInput;
        const cleanCriteria = Object.fromEntries(
          Object.entries(input.criteria).filter(([, v]) => v !== undefined),
        ) as {
          query?: string | null;
          productType?: string | null;
          vendor?: string | null;
          collection?: string | null;
          priceMin?: string | null;
          priceMax?: string | null;
          currency?: string | null;
        };
        const updatedContext = await expCaps.updateExplicitCriteria({
          criteria: cleanCriteria,
        });
        await advanceRunContextVersion(
          pool,
          ctx.storeId,
          ctx.rootRunId,
          updatedContext.contextVersion,
        );
        const proposal = await recordActionProposalRecord(pool, {
          storeId: ctx.storeId,
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          sessionId: ctx.sessionId,
          customerId: ctx.customerId,
          proposedByRole: 'master',
          proposalType: 'explicit_criteria_update',
          status: 'applied',
          requiresConfirmation: false,
          contextVersion: updatedContext.contextVersion,
          payload: { criteria: input.criteria },
          correlationId: ctx.correlationId,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        });
        return {
          proposalId: proposal.proposalId,
          accepted: true,
          contextVersion: updatedContext.contextVersion,
          context: updatedContext,
        };
      }

      case 'get_customer_context': {
        const customerId = await this.verifiedCustomerForRun(ctx);
        if (!customerId) return { authenticated: false, personalizationGranted: false, memory: null };
        const granted = await scopedStoreTransaction(pool, ctx.storeId, (client) =>
          readPersonalizationGranted(client, ctx.storeId, customerId),
        );
        // Minimal, consent-gated summary only: no evidence, excerpts or PII.
        const memory = granted ? await readCustomerMemorySummary(pool, ctx.storeId, customerId) : null;
        return { authenticated: true, personalizationGranted: granted, memory };
      }

      case 'propose_memory_update': {
        const input = data as BrokerProposeMemoryUpdateInput;
        const customerId = await this.verifiedCustomerForRun(ctx);
        if (!customerId) throw AppError.forbidden('MEMORY_REQUIRES_VERIFIED_CUSTOMER');
        // Every proposal must be grounded in a user message of THIS conversation.
        const messageIds = [...new Set(input.proposals.map((p) => p.sourceMessageId))];
        const grounded = await scopedStoreTransaction(pool, ctx.storeId, async (client) => {
          const rows = await client.query<{ message_id: string; created_at: Date }>(
            `SELECT message_id, created_at FROM messages
             WHERE store_id=$1 AND conversation_id=$2 AND role='user' AND status='accepted' AND message_id = ANY($3::uuid[])`,
            [ctx.storeId, ctx.conversationId, messageIds],
          );
          return new Map(rows.rows.map((r) => [r.message_id, r.created_at]));
        });
        const rejected: { index: number; reason: string }[] = [];
        const candidates: MemoryCandidate[] = [];
        const indexMap: number[] = [];
        input.proposals.forEach((proposal, index) => {
          const observedAt = grounded.get(proposal.sourceMessageId);
          if (!observedAt) {
            rejected.push({ index, reason: 'UNGROUNDED_SOURCE_MESSAGE' });
            return;
          }
          const days = proposal.scope === 'BUDGET' ? Math.min(proposal.expiresInDays ?? 30, 30) : proposal.expiresInDays;
          const parsed = memoryCandidateSchema.safeParse({
            key: proposal.key,
            value: proposal.value,
            scope: proposal.scope,
            subject: proposal.subject,
            polarity: proposal.polarity,
            provenance: proposal.provenance,
            confidence: proposal.confidence,
            purpose: 'PERSONALIZATION',
            observedAt: observedAt.toISOString(),
            expiresAt: days ? new Date(observedAt.getTime() + days * 86_400_000).toISOString() : null,
            evidence: { kind: 'AGENT_PROPOSAL', ref: `message:${proposal.sourceMessageId}`, excerpt: null },
            correctsMemoryId: null,
          });
          if (!parsed.success) {
            rejected.push({ index, reason: (parsed.error.issues[0]?.message ?? 'INVALID_CANDIDATE').slice(0, 120) });
            return;
          }
          candidates.push(parsed.data);
          indexMap.push(index);
        });
        let accepted = 0;
        if (candidates.length) {
          const submitted = await submitMemoryCandidates(pool, ctx.storeId, customerId, 'AGENT_PROPOSAL', candidates);
          accepted = submitted.accepted;
          for (const r of submitted.rejected) rejected.push({ index: indexMap[r.index] ?? r.index, reason: r.reason.slice(0, 120) });
        }
        let consolidation: 'QUEUED' | 'NOT_CONFIGURED' | 'NOT_APPLICABLE' = 'NOT_APPLICABLE';
        if (accepted > 0) {
          consolidation = 'NOT_CONFIGURED';
          if (this.workflows) {
            try {
              await this.workflows.submitWorkflow('vaarg.memory.consolidation', {
                storeId: ctx.storeId,
                idempotencyKey: `memory:${ctx.runId}:${ctx.toolCallId ?? effectiveKey(input)}`,
                correlationId: ctx.correlationId,
                concurrencyKey: buildCustomerConcurrencyKey(ctx.storeId, customerId),
                customerId,
                sessionId: ctx.sessionId,
                conversationId: ctx.conversationId,
                trigger: 'AGENT_PROPOSAL',
              });
              consolidation = 'QUEUED';
            } catch {
              // Candidates stay PENDING (durable); the next consolidation run picks them up.
              consolidation = 'NOT_CONFIGURED';
            }
          }
        }
        return { accepted, rejected: rejected.sort((a, b) => a.index - b.index).slice(0, 12), consolidation };
      }

      case 'get_order_status': {
        const input = data as BrokerGetOrderStatusInput;
        if (!this.customers) return { status: 'NOT_CONFIGURED', authenticated: false, orders: [] };
        await this.verifiedCustomerForRun(ctx);
        return readVerifiedOrderStatus(pool, await this.customers.identityDeps(ctx.storeId), ctx.storeId, ctx.sessionId, {
          ...(input.orderRef ? { orderRef: input.orderRef } : {}),
          limit: input.limit,
        });
      }

      // ------------------------------------------------------------------
      // FL10 support: verified customer of THIS session only; read-only or
      // confirmation-gated proposals. No refund/cancel/order mutation exists.
      // ------------------------------------------------------------------
      case 'get_merchant_policy': {
        const input = data as { kind: 'RETURN' | 'REFUND' | 'SHIPPING' | 'WARRANTY' };
        return { resolution: await resolveVerifiedPolicy(pool, ctx.storeId, input.kind, binding.language.toLowerCase()) };
      }

      case 'get_support_case': {
        const input = data as { caseNumber?: number };
        const customerId = await this.verifiedCustomerForRun(ctx);
        if (!customerId) return { authenticated: false, cases: [] };
        return { authenticated: true, cases: await readOwnSupportCasesForAgent(pool, ctx.storeId, customerId, input.caseNumber) };
      }

      case 'propose_support_request':
      case 'propose_support_escalation': {
        const customerId = await this.verifiedCustomerForRun(ctx);
        if (!customerId) return { status: 'REQUIRES_VERIFIED_CUSTOMER', proposalId: null, expiresAt: null, requiresConfirmation: true };
        let payload: Record<string, unknown>;
        if (capability === 'propose_support_request') {
          const input = data as { category: string; subject: string; message: string; orderRef?: string };
          // Agent text is untrusted: stored as a draft the customer reviews; order must be the customer's own.
          if (input.orderRef) {
            const owned = await scopedStoreTransaction(pool, ctx.storeId, (client) =>
              client.query(`SELECT 1 FROM customer_orders WHERE store_id=$1 AND shopify_order_gid=$2 AND customer_id=$3`, [ctx.storeId, input.orderRef, customerId]),
            );
            if (!owned.rowCount) return { status: 'NOT_FOUND', proposalId: null, expiresAt: null, requiresConfirmation: true };
          }
          payload = supportProposalPayloadSchema.parse({ kind: 'CREATE_CASE', category: input.category, subject: input.subject, message: input.message, orderRef: input.orderRef ?? null });
        } else {
          const input = data as { caseNumber: number; reason: string };
          const own = await readOwnSupportCasesForAgent(pool, ctx.storeId, customerId, input.caseNumber);
          const target = own[0];
          if (!target) return { status: 'NOT_FOUND', proposalId: null, expiresAt: null, requiresConfirmation: true };
          payload = supportProposalPayloadSchema.parse({ kind: 'ESCALATE_CASE', caseId: target.caseId, reason: input.reason });
        }
        const proposal = await recordActionProposalRecord(pool, {
          storeId: ctx.storeId,
          runId: ctx.runId,
          conversationId: ctx.conversationId,
          sessionId: ctx.sessionId,
          customerId,
          proposedByRole: ctx.role,
          proposalType: 'support_case',
          status: 'pending_confirmation',
          requiresConfirmation: true,
          contextVersion: ctx.contextVersion,
          payload,
          correlationId: ctx.correlationId,
          idempotencyKey: `support:${ctx.runId}:${ctx.toolCallId ?? capability}`,
        });
        return { status: 'PENDING_CONFIRMATION', proposalId: proposal.proposalId, expiresAt: proposal.expiresAt, requiresConfirmation: true };
      }
    }
  }
}

function effectiveKey(input: BrokerProposeMemoryUpdateInput): string {
  return input.idempotencyKey ?? input.proposals.map((p) => `${p.sourceMessageId}:${p.key}:${p.value}`).join('|').slice(0, 150);
}
