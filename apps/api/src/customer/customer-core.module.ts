import { Module } from '@nestjs/common';
import { InfraModule } from '../infra/infra.module.js';
import { CustomerContextService, SHOPIFY_FETCHER } from './customer-context.service.js';

/**
 * FL09 customer core: per-store Customer Account / Admin dependency
 * resolution and cache access. Kept free of HTTP controllers so the
 * intelligence boundary (ToolBroker) can import it without cycles.
 */
@Module({
  imports: [InfraModule],
  providers: [
    { provide: SHOPIFY_FETCHER, useValue: globalThis.fetch.bind(globalThis) },
    CustomerContextService,
  ],
  exports: [CustomerContextService],
})
export class CustomerCoreModule {}
