import { BadRequestException, ConflictException, Controller, Get, Header, Inject, Req, ServiceUnavailableException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  completeShopifyInstallation,
  consumeShopifyInstallState,
  createShopifyOAuthConfigFromEnv,
  loadCommerceCredentialVault,
  resolveStoreRuntimeContext,
  shopifyDomainSchema,
  verifyShopifyCallbackQuery,
} from '@vaarg/persistence';
import { DatabaseClient } from '../infra/database-client.js';

/**
 * Shopify OAuth callback (public).
 *
 * Shopify redirects the merchant here with `code`, `hmac`, `shop`,
 * `state` and `timestamp`. The request is authenticated by the HMAC over
 * the sorted query parameters and by the single-use state, which binds the
 * callback to exactly one store and merchant. No merchant session is
 * required: the state is the capability.
 */
@Controller('v1/merchant/settings/shopify')
export class ShopifyOAuthController {
  constructor(@Inject(DatabaseClient) private readonly database: DatabaseClient) {}

  @Get('oauth/callback')
  @Header('Cache-Control', 'private, no-store')
  async callback(@Req() request: FastifyRequest) {
    const pool = this.database.getPool();
    const rawQuery = (request.raw.url ?? '').split('?')[1] ?? '';
    let config: ReturnType<typeof createShopifyOAuthConfigFromEnv>;
    try {
      config = createShopifyOAuthConfigFromEnv();
    } catch {
      throw new ServiceUnavailableException('Shopify app credentials are not configured');
    }
    let params: Record<string, string>;
    try {
      params = verifyShopifyCallbackQuery(rawQuery, config.apiSecret);
    } catch {
      throw new BadRequestException('Invalid Shopify callback signature');
    }
    const shop = shopifyDomainSchema.safeParse((params.shop ?? '').toLowerCase());
    const code = typeof params.code === 'string' ? params.code : '';
    const state = typeof params.state === 'string' ? params.state : '';
    if (!shop.success || !code || !state) throw new BadRequestException('Invalid Shopify callback');

    const vault = loadCommerceCredentialVault();
    if (!vault) throw new ServiceUnavailableException('Commerce vault is not configured');

    let installation: { storeId: string; merchantUserId: string; shopDomain: string; scopes: string[] };
    try {
      installation = await consumeShopifyInstallState(pool, vault, state);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_OAUTH_STATE';
      throw new BadRequestException(`Invalid Shopify installation state: ${code}`);
    }
    if (installation.shopDomain !== shop.data) throw new BadRequestException('Shop domain does not match the installation request');

    const runtime = await resolveStoreRuntimeContext(pool, installation.storeId);
    if (!runtime) throw new BadRequestException('Storefront host is not configured');
    const webhookBaseUrl = process.env.SHOPIFY_WEBHOOK_BASE_URL ?? `https://${runtime.host}`;

    try {
      const result = await completeShopifyInstallation({
        pool,
        vault,
        config,
        code,
        shopDomain: shop.data,
        storeId: installation.storeId,
        webhookBaseUrl,
        deps: { fetcher: fetch },
      });
      return {
        status: 'CONNECTED',
        shopDomain: result.shopDomain,
        shopId: result.shopId,
        scopes: result.scopes,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.startsWith('SHOPIFY_SCOPES_MISSING')) {
        throw new BadRequestException(message.slice(0, 200));
      }
      if (message === 'SHOPIFY_DOMAIN_ALREADY_INSTALLED') {
        throw new ConflictException('This Shopify shop is already connected to another store');
      }
      throw error;
    }
  }
}
