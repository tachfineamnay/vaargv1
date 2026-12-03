# Commerce Foundation Phase A checkpoint

Completed source: tenant-scoped integration credentials and identifier mapping; gateway selection for the existing Shopify catalog and cart; Shopify catalog validation based on shared contracts; exact decimal handling in catalog projections; serialized prevention of conflicting active integrations. Existing Shopify identifiers and legacy credential fallback are retained. Migrations 0031 and 0032 are pending.

Remaining source: dynamic tenant/store registration; provider-independent normalized persistence, API and agent contracts; provider-bound cart and checkout references; complete Shopify authentication, synchronization and health workflows; WooCommerce catalog, Store API cart, checkout, order/customer/refund and signed-webhook adapters; optional WordPress integration; connected Merchant Studio and adaptive storefront configuration; remaining localization and OS boundaries. The current WooCommerce REST helper is not a commerce adapter.

Exact next action: design and implement an additive provider-neutral catalog projection and provider-bound import generation, then connect verified WooCommerce product/category/variation reads to it without assigning a currency or market that the provider has not verified. Retain existing Shopify projections and session references.

Verification had not run at this checkpoint. Continue implementation and run relevant checks as needed; this historical checkpoint does not restrict development.
