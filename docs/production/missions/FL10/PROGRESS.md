# FL10 Progress

## 2026-11-28 — start
- HEAD 2866cd7 verified clean. `pnpm install --frozen-lockfile` 0. `graphify extract . --code-only` 0 (4286 nodes, 12320 edges). PG 18.4 (embedded binaries) + pgvector 0.8.1 (compiled) on 127.0.0.1:54329.
- Graphify queries used for merchant RBAC/guards; direct source verification of persistence, API, web and shared contracts.
- Next action: task 1 shared contracts.

## Tasks 1–4 (persistence)
- 1 DONE: `packages/shared/src/merchant.ts` (CRM, metrics, segment AST, support, policies, audience port) + FL10 permissions/purposes in `application.ts`.
- 2 DONE: migration `0029_fl10_merchant_crm_segments_support.sql` (notes, segments, policies, support, durable commerce counters, invalidation triggers, FORCE RLS, append-only events).
- 3 DONE: `packages/persistence/src/merchant/{access,crm,metrics,segments,support,policies,team}.ts`; FL09 erasure now calls `eraseMerchantCustomerDataTx` (step CRM_SEGMENTS_SUPPORT_ERASED).
- 4 DONE: `test/integration/fl10-merchant.pg.test.ts` 6/6 on real PG 18.4 (repeatable on reused DB); FL09 PG 10/10 still green.
- Next action: task 5 API controllers.

## Tasks 5–7
- 5 DONE: `apps/api/src/merchant/{merchant-http,merchant-workspace.controller,merchant.module}.ts` (guards + RequirePermissions + persistence re-check, CSRF on cookie mutations, Hatchet segment recompute); `customer/customer-support.controller.ts`.
- 6 DONE (API/shared): 4 ToolBroker support capabilities (verified customer, proposals via action_proposals `support_case` + customer confirmation), support prompt `support@1.1.0`, Hermes plugin specs + version 1.3.0 (Hermes still disabled), SupportCard activated with `authorizedSupportReferences` + `compileSupportCardSurface`.
- 7 DONE: workers `vaarg.cdp.customer_segmentation` + `vaarg.support.case_processing` implemented/registered; scheduler submits both per bucket.
- Unit suites: shared 57, worker 21/5 skipped, api 40/14 skipped, persistence 120 green after intentional contract updates.
- Next action: task 8 web BFF + pages + i18n.

## Tasks 8–10
- 8 DONE: web merchant BFF (`lib/merchant-bff.ts` allowlist, merchant cookie only) + support BFF; `components/merchant/*` (shell/login/nav, dashboard, directory, Customer 360, segment editor/preview/audience, support inbox/case, settings/policies) and `components/account/AccountSupport.tsx`; 9 pages; 226 EN/FR/DE keys; renderer SupportCard.
- 9 DONE: see VALIDATION. Test-only Valkey via fakeredis (with INFO shim) for the HTTP gate.
- 10 DONE: code 6bdc3bd, PR #18 (not merged). Next action after PR: real-merchant activation (provision merchant users/roles, verify policies), real browser/a11y pass, live Hatchet run, FL11 campaigns on `MarketingAudiencePort`.
- Graphify: `graphify update .` exit 0 after tasks.
