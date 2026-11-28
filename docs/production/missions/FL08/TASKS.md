# Tasks

Completion source: `8cb956b4704e6438000a23ad922b2a0566ae1b48`. Status describes source implementation, not real Shopify certification.

1. IMPLEMENTED / provider gates NOT_RUN — preserve recovered contracts, transport, cipher, RLS ledger and migrations 0021–0025; add strict change/checkout/proposal contracts and cart schema declarations.
2. IMPLEMENTED / PASS_SIMULATED — existing Shopify adapter reused, no replacement architecture.
3. IMPLEMENTED / PASS_SIMULATED — create/read/add/update/remove/clear application, API and constrained BFF. Quantity/variant/stock/price/market checks; opaque line refs; expected revision on conflicting changes. Clear is one Shopify request, capped at 250 lines; larger carts fail closed.
4. IMPLEMENTED / PostgreSQL NOT_RUN — pre-dispatch canonical keyed commercial vectors, lease/fence reuse, safe same-key PENDING resume, stale PENDING cancellation before dispatch, explicit authoritative UNKNOWN reconciliation, explicit abandonment of unreferenced empty creation. No blind replay or exactly-once claim.
5. IMPLEMENTED / PASS_SIMULATED — fresh authoritative checkout read, revalidated stock/quantities/prices/total/currency, exact per-binding operator hostname allowlist, durable PREPARED attempt, explicit navigation. No order/payment inference; live Shopify NOT_RUN.
6. PARTIAL — unverified engraving returns ENGRAVING_UNAVAILABLE in actual proposal path and A2UI. Verified rule provenance/revision, character/font/position rules, paid-service merchandise configuration/execution and processing-delay validation are **not implemented**. No merchant mechanism is invented.
7. PARTIAL — UNKNOWN compatibility is rejected in actual bundle proposal path and visible in A2UI; verified accessory/bundle execution/configuration is **not implemented**. No discounts or external atomicity invented.
8. IMPLEMENTED baseline / PARTIAL localization — conventional product variant/quantity add, session-scoped cart provider, header count, accessible native-dialog drawer, full cart page, quantity/remove/clear, totals/warnings, checkout and recoverable stable-key retries. English dictionary keys use existing localization boundary; additional localized dictionaries are not delivered. Simulated DOM flow passes; real browser/a11y audit NOT_RUN.
9. IMPLEMENTED source / PostgreSQL NOT_RUN — essential cartRef + authoritative revision projected transactionally after confirmed ledger transitions; context CAS bump; forged browser confirmation events rejected. No optional behavioral profiling added. Cart independent of adaptive rendering. Verified rotation moves only the same visitor's cart with forward FK cascade and blocks unresolved operations; no FL09 association/authentication.
10. PARTIAL — active constrained CartSummary, explicit-unavailable EngravingConfigurator and UNKNOWN BundleBuilder through existing compiler/validator/renderer. ToolBroker get_cart + nonexecuting proposals for add/change/remove/checkout; persisted exact-payload/session/market/revision/expiry confirmation routes call the same service. /cart explicitly displays and confirms proposals. Existing raw commercial A2UI actions remain nonexecuting; verified engraving/bundle action execution and richer inline configurators are not delivered. Hermes inference/delegation unchanged.
11. IMPLEMENTED source / runtime gates NOT_RUN — server-only cart keys passed to production API Compose service, per-binding checkoutHosts, forward 0026 only, retention CLI and redacted operational state. No Docker execution/deployment.
12. DELIVERED PARTIAL — forced local build/typecheck/lint/tests passed at code commit 4c0ab1f; branch pushed and cumulative PR #14 opened against main without merge. 272 tests passed, 74 skipped. FL08 remains PARTIAL, not certified or production-ready.

## Final missing-feature tasks (01e47a1)

F1 IMPLEMENTED / PASS_SIMULATED — configured/verified contract, expiry/provenance/market filtering and operator loading.
F2 IMPLEMENTED / PASS_SIMULATED — signed supported line groups, service merchandise, compatibility, quantity/price/stock checks through existing ledger; read/mutate/checkout/reconcile.
F3 IMPLEMENTED / PASS_SIMULATED — conventional and A2UI configurators with explicit confirmation, existing ToolBroker proposals.
F4 IMPLEMENTED / PASS_SIMULATED — EN/FR/DE commercial dictionaries selected by verified session storefront language.
F5 IMPLEMENTED / LOCAL CHECKS PASS — affected builds/typechecks, changed-path ESLint and 55 focused tests pass; checkpoints/operator gates updated. Code committed/pushed as 9031c1d; PR #15 open against main, unmerged; real merchant/provider gates remain NOT_RUN.
