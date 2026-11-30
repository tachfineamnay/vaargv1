# Production priorities

1. Finish the existing Design Premium integration and the missing customer/merchant views.
2. Stabilize local Docker and the existing Coolify staging resources: database, cache, migrations, API, worker, web and orchestration.
3. Configure and verify the real Shopify, customer account, catalog, email and authorized AI integrations. Keep unavailable capabilities clearly unavailable.
4. Validate essential customer journeys, access isolation, commerce integrity, backups and recovery for the intended release scope.
5. Deploy the tested version to the intended environment and verify actual health and behavior.

These priorities are not sequential agent gates. Work can proceed independently where dependencies allow. [Product requirements](../product/PRD.md) remain the reference. [Original detailed roadmap](https://github.com/tachfineamnay/vaargv1/tree/8584263d85d07e743db6e36150e35756cdf7f9b9/docs/production/ROADMAP.md) is historical planning material.
