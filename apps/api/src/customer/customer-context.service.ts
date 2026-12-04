import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import {
  CustomerMemoryCache,
  createShopifyAdminReadPort,
  diagnoseCustomerConfig,
  loadCustomerTokenVault,
  loadCommerceCredentialVault,
  readAccountSessionState,
  readFreshShopifyAdminCredentials,
  readShopifyCustomerAccountCredentials,
  resolveAdminConfig,
  resolveCustomerAccountConfig,
  resolveDynamicAdminConfig,
  resolveDynamicCustomerAccountConfig,
  resolveStoreRuntimeContext,
  type CustomerIdentityDeps,
  type CustomerTokenVault,
  type ExperienceCacheClient,
  type OidcFetcher,
  type ShopifyAdminReadPort,
  type StorefrontBinding,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';
import { ValkeyClient } from '../infra/valkey-client.js';

/** Injectable transport for Shopify (Customer Account + Admin). Defaults to global fetch. */
export const SHOPIFY_FETCHER = 'SHOPIFY_FETCHER' as const;

export interface VerifiedCustomer {
  customerId: string;
  sessionId: string;
}

/**
 * FL09 composition helper shared by the account, webhook and ToolBroker
 * surfaces. Resolves per-store Customer Account / Admin configuration from
 * operator bindings + environment and degrades to `null` (NOT_CONFIGURED)
 * when credentials, scopes or the token-encryption key are missing. Never
 * creates placeholder clients.
 */
@Injectable()
export class CustomerContextService {
  private readonly vault: CustomerTokenVault | null;

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(ValkeyClient) private readonly valkey: ValkeyClient,
    @Inject('STOREFRONT_BINDINGS') private readonly bindings: StorefrontBinding[],
    @Inject(SHOPIFY_FETCHER) private readonly fetcher: OidcFetcher,
  ) {
    this.vault = loadCustomerTokenVault(process.env);
    // Codes only (no values): operators see why accounts are NOT_CONFIGURED.
    for (const diagnostic of diagnoseCustomerConfig(this.bindings, process.env)) {
      this.logger.log({ event: 'customer_integration_config', ...diagnostic });
    }
  }

  private readonly logger = new Logger(CustomerContextService.name);

  pool(): Pool {
    return this.database.getPool();
  }

  storefrontBindings(): readonly StorefrontBinding[] {
    return this.bindings;
  }

  binding(storeId: string): StorefrontBinding | null {
    return this.bindings.find((b) => b.storeId === storeId) ?? null;
  }

  /**
   * Customer Account OIDC deps, or null → NOT_CONFIGURED. Operator bindings
   * come first; a merchant-managed store uses its own vault credentials.
   */
  async identityDeps(storeId: string): Promise<CustomerIdentityDeps | null> {
    if (!this.vault) return null;
    const config = resolveCustomerAccountConfig(this.binding(storeId), process.env);
    if (config.status === 'READY') return { config, vault: this.vault, fetcher: this.fetcher };
    const dynamic = await this.dynamicCustomerAccountConfig(storeId);
    if (!dynamic) return null;
    return { config: dynamic, vault: this.vault, fetcher: this.fetcher };
  }

  private async dynamicCustomerAccountConfig(storeId: string) {
    const vault = loadCommerceCredentialVault(process.env);
    if (!vault) return null;
    const credentials = await readShopifyCustomerAccountCredentials(this.database.getPool(), vault, storeId);
    if (!credentials) return null;
    const admin = await readFreshShopifyAdminCredentials({
      pool: this.database.getPool(),
      vault,
      storeId,
    });
    if (!admin?.shopId) return null;
    const runtime = await resolveStoreRuntimeContext(this.database.getPool(), storeId);
    if (!runtime) return null;
    const config = resolveDynamicCustomerAccountConfig({
      storeId,
      shopId: admin.shopId,
      shopifyDomain: admin.domain,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      storefrontHost: runtime.host,
    });
    return config.status === 'READY' ? config : null;
  }

  /** Least-privilege Admin read port, or null → NOT_CONFIGURED. */
  async adminPort(storeId: string): Promise<ShopifyAdminReadPort | null> {
    const config = resolveAdminConfig(this.binding(storeId), process.env);
    if (config.status === 'READY') return createShopifyAdminReadPort(config, this.fetcher);
    const vault = loadCommerceCredentialVault(process.env);
    if (!vault) return null;
    const credentials = await readFreshShopifyAdminCredentials({
      pool: this.database.getPool(),
      vault,
      storeId,
    });
    if (!credentials) return null;
    const dynamic = resolveDynamicAdminConfig({
      storeId,
      shopifyDomain: credentials.domain,
      accessToken: credentials.accessToken,
      grantedScopes: credentials.scopes,
      readAllOrdersApproved: process.env.SHOPIFY_READ_ALL_ORDERS_APPROVED === 'true',
    });
    return dynamic.status === 'READY' ? createShopifyAdminReadPort(dynamic, this.fetcher) : null;
  }

  /** Bounded Valkey cache client (derived state only, never authoritative). */
  cacheClient(): ExperienceCacheClient {
    const raw = () => this.valkey.getClient();
    return {
      eval: (script, keys, ...args) => raw().eval(script, keys, ...args),
      get: (key) => raw().get(key),
      set: (key, value, _mode, ttl) => raw().set(key, value, 'EX', ttl),
      del: (key) => raw().del(key),
    };
  }

  memoryCache(): CustomerMemoryCache {
    return new CustomerMemoryCache(this.cacheClient());
  }

  /**
   * Authoritative (PostgreSQL) verified customer for a visitor session. The
   * cached visitor-session customerId is never trusted for customer data.
   */
  async verifiedCustomer(storeId: string, sessionId: string): Promise<
    { state: 'AUTHENTICATED' | 'REAUTH_REQUIRED'; customer: VerifiedCustomer } | { state: 'ANONYMOUS'; customer: null }
  > {
    const state = await readAccountSessionState(this.pool(), storeId, sessionId);
    if (state.state === 'ANONYMOUS' || !state.customerId) return { state: 'ANONYMOUS', customer: null };
    return { state: state.state, customer: { customerId: state.customerId, sessionId } };
  }
}
