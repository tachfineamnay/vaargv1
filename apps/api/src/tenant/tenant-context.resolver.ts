import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  loadStorefrontBindings,
  resolveStorefront,
  resolveStorefrontByDomain,
  resolveStoreCommerceBinding,
  type StorefrontBinding,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';

export interface TenantContext {
  storeId: string;
  host: string;
  country: string;
  language: string;
  currency: string;
  storeStatus: 'active' | 'suspended' | 'archived';
  correlationId: string;
}

export class TenantResolutionError extends Error {
  readonly code: 'UNKNOWN_HOST' | 'STORE_MISSING' | 'STORE_INACTIVE' | 'INVALID_CORRELATION_ID';

  constructor(code: TenantResolutionError['code'], message: string = code) {
    super(message);
    this.name = 'TenantResolutionError';
    this.code = code;
  }
}

/**
 * Trusted tenant context. A host resolves to a store through the verified
 * domain registry first (dynamic stores), then through the operator's static
 * storefront bindings (backward compatibility).
 */
@Injectable()
export class TenantContextResolver {
  private readonly logger = new Logger(TenantContextResolver.name);
  private readonly staticBindings: readonly StorefrontBinding[];

  constructor(
    private readonly database: DatabaseClient,
    @Optional() @Inject('STOREFRONT_BINDINGS') bindings?: readonly StorefrontBinding[],
  ) {
    this.staticBindings = bindings ?? loadStorefrontBindings();
    this.logger.log({ event: 'tenant_resolver_initialized', staticBindingsCount: this.staticBindings.length });
  }

  async resolve(host: unknown, correlationId: unknown): Promise<TenantContext> {
    const correlationIdStr = typeof correlationId === 'string' ? correlationId : '';
    if (!correlationIdStr || correlationIdStr.length > 128) {
      throw new TenantResolutionError('INVALID_CORRELATION_ID', 'Invalid correlation ID');
    }
    if (typeof host !== 'string' || host.length > 260) {
      throw new TenantResolutionError('UNKNOWN_HOST', 'Invalid host');
    }
    const hostname = host.toLowerCase().split(':')[0]!;

    const dynamic = await resolveStorefrontByDomain(this.database.getPool(), hostname).catch(() => null);
    if (dynamic) {
      if (dynamic.status !== 'active') {
        throw new TenantResolutionError('STORE_INACTIVE', `Store ${dynamic.storeId} is ${dynamic.status}`);
      }
      return {
        storeId: dynamic.storeId,
        host: hostname,
        country: dynamic.country,
        language: dynamic.language,
        currency: dynamic.currency,
        storeStatus: 'active',
        correlationId: correlationIdStr,
      };
    }

    const staticBinding = resolveStorefront(this.staticBindings, hostname);
    if (staticBinding) {
      return {
        storeId: staticBinding.storeId,
        host: hostname,
        country: staticBinding.country,
        language: staticBinding.language,
        currency: staticBinding.currency,
        storeStatus: 'active',
        correlationId: correlationIdStr,
      };
    }

    throw new TenantResolutionError('UNKNOWN_HOST', `No storefront configured for host: ${hostname}`);
  }

  /** Static storefront binding for a host (operator configuration). */
  identify(host: string): StorefrontBinding | null {
    return resolveStorefront(this.staticBindings, host);
  }

  /**
   * Provider binding for a resolved tenant: the static binding when it
   * exists, otherwise the store's own commerce integration.
   */
  async bindingFor(tenant: TenantContext): Promise<StorefrontBinding | null> {
    const staticBinding = this.staticBindings.find((binding) => binding.storeId === tenant.storeId) ?? null;
    if (staticBinding) return staticBinding;
    return resolveStoreCommerceBinding(this.database.getPool(), {
      storeId: tenant.storeId,
      host: tenant.host,
      country: tenant.country,
      language: tenant.language,
      currency: tenant.currency,
    });
  }

  binding(storeId: string): StorefrontBinding | null {
    return this.staticBindings.find((binding) => binding.storeId === storeId) ?? null;
  }

  getAllStaticBindings(): readonly StorefrontBinding[] {
    return this.staticBindings;
  }
}
