import { Module } from '@nestjs/common';
import { InfraModule } from '../infra/infra.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { IntelligenceModule } from '../intelligence/intelligence.module.js';
import { CustomerCoreModule } from '../customer/customer-core.module.js';
import { MerchantWorkspaceController } from './merchant-workspace.controller.js';
import { MerchantController } from './merchant.controller.js';
import { StoreController } from './store.controller.js';
import { MerchantInvitationsController } from './merchant-invitations.controller.js';
import { MerchantStorefrontController, PublicStorefrontController } from './storefront.controller.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { MerchantCatalogController } from './merchant-catalog.controller.js';
import { ShopifyOAuthController } from './shopify-oauth.controller.js';

/**
 * FL10 merchant workspace boundary: CRM, dashboard, segmentation, support
 * and settings. Uses the merchant auth plane (IdentityModule guards) only;
 * customer sessions never authorize these routes.
 */
@Module({
  imports: [InfraModule, TenantModule, IdentityModule, IntelligenceModule, CustomerCoreModule, CatalogModule],
  controllers: [MerchantWorkspaceController, MerchantStorefrontController, PublicStorefrontController, MerchantInvitationsController, MerchantController, StoreController, MerchantCatalogController, ShopifyOAuthController],
})
export class MerchantModule {}
