import { Inject, Injectable } from '@nestjs/common';
import { cartViewSchema, type CartAddRequest, type TenantContext, type VisitorSession } from '@vaarg/shared';
import { createCartApplication, createCartReferenceCipher, createShopifyCart, createShopifyRateLimiter } from '@vaarg/persistence';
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
  private application(tenant: TenantContext) {
    const binding = this.tenants.identify(tenant.host);
    const encodedKey = process.env.CART_REFERENCE_KEY;
    const version = process.env.CART_REFERENCE_KEY_VERSION;
    if (!binding || binding.storeId !== tenant.storeId || binding.country !== tenant.country || binding.language !== tenant.language || binding.currency !== tenant.currency || !encodedKey || !version || !process.env[binding.tokenEnv]) return null;
    const key = Buffer.from(encodedKey, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encodedKey || !/^[A-Za-z0-9_-]{1,64}$/.test(version)) return null;
    const shop = createShopifyCart({ domain: binding.shopifyDomain, token: process.env[binding.tokenEnv], apiVersion: '2026-10' }, { expectedCurrency: binding.currency, rateLimiter: createShopifyRateLimiter(this.valkey.getRateClient(), binding.storeId) });
    if (shop.status !== 'READY') return null;
    return createCartApplication({ pool: this.database.getPool(), port: shop.port, cipher: createCartReferenceCipher(version, key), lineKey: key });
  }
  async get(tenant: TenantContext, session: VisitorSession) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(await application.getCart({ storeId: tenant.storeId, sessionId: session.sessionId, country: tenant.country, language: tenant.language, currency: tenant.currency }));
  }
  async create(tenant: TenantContext, session: VisitorSession, idempotencyKey: string) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(await application.ensureCart({ storeId: tenant.storeId, sessionId: session.sessionId, country: tenant.country, language: tenant.language, currency: tenant.currency }, idempotencyKey));
  }
  async add(tenant: TenantContext, session: VisitorSession, idempotencyKey: string, input: CartAddRequest) {
    const application = this.application(tenant);
    if (!application) return cartViewSchema.parse({ status: 'NOT_CONFIGURED' });
    return cartViewSchema.parse(await application.add({ storeId: tenant.storeId, sessionId: session.sessionId, country: tenant.country, language: tenant.language, currency: tenant.currency }, idempotencyKey, input));
  }
}
