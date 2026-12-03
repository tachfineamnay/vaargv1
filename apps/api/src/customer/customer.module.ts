import { Module } from '@nestjs/common';
import { InfraModule } from '../infra/infra.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { IntelligenceModule } from '../intelligence/intelligence.module.js';
import { CustomerCoreModule } from './customer-core.module.js';
import { CustomerAccountController } from './customer-account.controller.js';
import { CustomerAccountService } from './customer-account.service.js';
import { ShopifyWebhookController } from './shopify-webhook.controller.js';
import { WooCommerceWebhookController } from './woocommerce-webhook.controller.js';
import { CustomerSupportController } from './customer-support.controller.js';

/**
 * FL09 customer boundary: Shopify Customer Account login/logout, verified
 * account reads, memory/personalization controls, privacy rights and the
 * durable Shopify webhook receiver. Merchant authentication is a separate
 * plane (IdentityModule) and is never consulted here.
 */
@Module({
  imports: [InfraModule, TenantModule, SessionsModule, IntelligenceModule, CustomerCoreModule],
  controllers: [CustomerAccountController, CustomerSupportController, ShopifyWebhookController, WooCommerceWebhookController],
  providers: [CustomerAccountService],
})
export class CustomerModule {}
