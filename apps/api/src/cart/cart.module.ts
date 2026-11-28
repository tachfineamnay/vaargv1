import { Module } from '@nestjs/common';
import { InfraModule } from '../infra/infra.module.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { CartController } from './cart.controller.js';
import { CartService } from './cart.service.js';

@Module({
  imports: [InfraModule, TenantModule, SessionsModule],
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
