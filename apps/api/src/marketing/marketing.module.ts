import { Module } from '@nestjs/common';
import { CustomerCoreModule } from '../customer/customer-core.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { CampaignController } from './campaign.controller.js';
import { EmailEventsController } from './email-events.controller.js';
import { MarketingPublicController } from './unsubscribe.controller.js';

/**
 * FL11 marketing module: merchant Campaign Studio API, public login-free
 * unsubscribe/opt-in surfaces and the authenticated provider webhook receiver.
 */
@Module({
  imports: [CustomerCoreModule, TenantModule],
  controllers: [CampaignController, MarketingPublicController, EmailEventsController],
})
export class MarketingModule {}
