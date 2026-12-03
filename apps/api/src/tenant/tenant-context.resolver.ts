
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Pool } from 'pg';
import { eq } from 'drizzle-orm';
import { stores, storeDomains } from '@vaarg/persistence/schema/identity.js';
import { DatabaseClient } from '../infra/database-client.js';
import { loadStorefrontBindings, resolveStorefront, type StorefrontBinding } from '@vaarg/persistence';

export interface TenantContext {
  storeId: string;
  host: string;
  country: string;
  language: string;
  currency: string;
  storeStatus: 'active' | 'suspended' | 'archived';
  correlationId: string;
}

export interface TenantResolutionInput {
  host: unknown;
  correlationId: unknown;
}

export class TenantResolutionError extends Error {
  readonly code: 'UNKNOWN_HOST' | 'STORE_MISSING' | 'STORE_INACTIVE' | 'INVALID_CORRELATION_ID';

  constructor(code: TenantResolutionError['code'], message = code) {
    super(message);
    this.name = 'TenantResolutionError';
    this.code = code;
  }
}

/**
 * Dynamic tenant context resolver using database-driven store registry.
 * Replaces static STOREFRONT_BINDINGS_JSON with database-backed resolution.
 */
@Injectable()
export class TenantContextResolver {
  private readonly logger = new Logger(TenantContextResolver.name);
  private readonly staticBindings: readonly StorefrontBinding[];

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
  ) {
    this.staticBindings = loadStorefrontBindings();
    this.logger.log({ event: 'tenant_resolver_initialized', staticBindingsCount: this.staticBindings.length });
  }

  private pool(): Pool {
    return this.database.getPool();
  }

  private async db() {
    return this.database.getDb();
  }

  /**
   * Resolve tenant context from Host header.
   * Priority: 1) Database store_domains, 2) Static bindings (backward compatibility)
   */
  async resolve(host: unknown, correlationId: unknown): Promise<TenantContext> {
    // Validate correlation ID
    const correlationIdStr = typeof correlationId === 'string' ? correlationId : '';
    if (!correlationIdStr || correlationIdStr.length > 128) {
      throw new TenantResolutionError('INVALID_CORRELATION_ID', 'Invalid correlation ID');
    }

    // Validate host
    if (typeof host !== 'string' || host.length > 260) {
      throw new TenantResolutionError('UNKNOWN_HOST', 'Invalid host');
    }

    const hostname = host.toLowerCase().split(':')[0];

    // Try database-driven resolution first
    const db = await this.database.getDb();
    const domain = await db.query.storeDomains.findFirst({
      where: eq(storeDomains.domain, hostname),
      with: { store: true },
    });

    if (domain && domain.store) {
      const store = domain.store;
      if (store.status === 'suspended' || store.status === 'archived') {
        throw new TenantResolutionError('STORE_INACTIVE', `Store ${store.storeId} is ${store.status}`);
      }
      
      // Determine market from domain or use defaults
      const country = domain.store.defaultCountry ?? 'US';
      const language = domain.store.defaultLanguage ?? 'EN';
      const currency = domain.store.defaultCurrency ?? 'USD';
      
      return {
        storeId: store.storeId,
        host: hostname,
        country,
        language,
        currency,
        storeStatus: store.status,
        correlationId: correlationIdStr,
      };
    }

    // Fallback to static bindings for backward compatibility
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

  /**
   * Identify storefront binding by host (for static bindings compatibility).
   */
  identify(host: string): StorefrontBinding | null {
    return resolveStorefront(this.staticBindings, host);
  }

  /**
   * Get static binding for a store ID (backward compatibility).
   */
  binding(storeId: string): StorefrontBinding | null {
    return this.staticBindings.find((b) => b.storeId === storeId) ?? null;
  }

  /**
   * Get all static bindings.
   */
  getAllStaticBindings(): readonly StorefrontBinding[] {
    return this.staticBindings;
  }
}
