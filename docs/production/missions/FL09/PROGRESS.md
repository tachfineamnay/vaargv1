# FL09 Progress

## 2026-11-28 entry

- HEAD 680b674 on arena/84517ca0-vaargv1, clean tree. PRD hash unchanged.
- Graphify: `python3 -m venv /tmp/gfy && pip install graphifyy` → graphify 0.9.112. `graphify extract . --code-only` exit 0 (3588 nodes, 10137 edges). Query on webhook inbox/consent/sessions succeeded. Output ignored (`/graphify-out/`).
- `pnpm install --frozen-lockfile` exit 0; `pnpm build` exit 0 (5/5, uncached).
- Local runtime: embedded-postgres 18.4 binaries (npm) + pgvector 0.8.1 compiled from GitHub source against configured PG 18.4 headers; server on 127.0.0.1:54329 (trust auth, scratch dir /tmp/pgdata). Not the Docker image. FL08 PG suite `fl08-cart.pg.test.ts` 8/8 passed against all 26 migrations.
- Shopify provider specs verified from shopify.dev (Customer Account API 2026-10 auth/discovery/logout; webhook headers). See DECISIONS.

Next exact action: task 1 shared contracts.

## 2026-11-28 tasks 1–7

- Task 1: `packages/shared/src/customer.ts` (+ a2ui OrderTracking activation gated by `authorizedOrderReferences`, 3 new ToolBroker caps, 4 FL09 workflows implemented, optional `customerMemory` on ExperienceContext). Shared `tsc` OK.
- Task 2: `0027_fl09_customer_identity_cdp_memory.sql` applies on a fresh DB (28 migrations).
- Tasks 3–7: `packages/persistence/src/customer/{config,oidc,customer-account-api,admin-api,identity,cdp,memory,privacy,webhooks,account}.ts`, exported from the package index; loadExperienceContext attaches the consent-gated memory summary; persistence `tsc --noEmit` exit 0.
- Real PG gate: `test/integration/fl09-customer.pg.test.ts` with synthetic Shopify transport (`test/support/synthetic-shopify.ts`) — 8/8 passed on local PostgreSQL 18.4 + pgvector (provider evidence SIMULATED).

Next exact action: task 8 — register the four FL09 Hatchet handlers in `apps/worker/src/hatchet/hatchet-workflows.ts`.

## Task 8

- `apps/worker/src/hatchet/hatchet-workflows.ts`: four FL09 handlers (`run{WebhookReconciliation,OrderHistorySync,MemoryConsolidation,PrivacyDeletionPropagation}WorkflowHandler`) registered with registry timeouts/retries/backoff, per-store concurrency key and status idempotency; invalid input → NonRetryableError; erasure `in_progress` → bounded retry. Worker runtime passes a prefixed Valkey cache client for invalidation only. Worker tsc 0; `hatchet-workflows.test.ts` 5/5.

Next exact action: task 9 — API customer-account module + webhook controller.

## Task 9

- `apps/api/src/customer/`: `CustomerCoreModule` (`CustomerContextService`: per-store Customer Account/Admin deps → null = NOT_CONFIGURED, Valkey cache client, PG-authoritative verified customer), `CustomerModule` with `CustomerAccountController` (`/v1/account`: overview, login, callback [rotated HttpOnly cookie + old-token cache drop], logout, orders, order detail, addresses, memory list/declare/correct/delete, personalization, export, privacy-requests) and `ShopifyWebhookController` (`/v1/webhooks/shopify`, Nest `rawBody`, durable inbox before 200, idempotent Hatchet dispatch). `main.ts` enables `rawBody`.
- ToolBroker: `get_customer_context` (consent-gated summary), `propose_memory_update` (grounded in a user message of the same conversation, AGENT_PROPOSAL candidates + `memory.consolidation` dispatch), `get_order_status` (`readVerifiedOrderStatus`). Run customer must equal the PG-verified session customer.
- Hermes plugin: added 6 missing capability specs (3 FL08 cart caps were already missing — attestation would have failed) and bumped plugin/attestation version to 1.2.0 (plugin.yaml, PLUGIN_VERSION, shared literal, bridge-ticket, fl07 test).
- Tests: `apps/api/test/customer-fl09.pg.test.ts` 2/2 on real PG (agent memory authorization; raw-body webhook HMAC/dedup/dispatch), `customer-account.test.ts` 6/6; shared 52/52; API suite green.

Next exact action: task 10 — web account pages + BFF + i18n + OrderTracking renderer.

## Task 10 (partial)

- Web BFF `apps/web/src/lib/account-bff.ts` (host parsing, same-origin check on mutations, Zod body validation, cookie forwarding only) + 13 routes under `apps/web/src/app/api/account/`. EN/FR/DE dictionaries in `lib/account-i18n.ts` merged into `lib/i18n.ts`. `A2UiSurfaceRenderer` renders OrderTracking (verified order refs only) linking to `/account/orders/{id}`. Web tsc 0, eslint clean, vitest 73/73.
- NOT done: account UI pages under `app/account/*`, nav link, web account tests.

## Tasks 11–12

- Repo-wide `pnpm build` / `typecheck` / `lint` / `test` all exit 0 (shared 52, worker 15+5 skipped, web 73, api 39+13 skipped, persistence 117+66 skipped; PG suites skip without DB URLs).
- Real local PG: persistence `fl09-customer.pg.test.ts` 8/8 (re-run repeatedly on a reused DB after scoping three test assertions by `store_id` — they previously read another run's order row; product code unchanged), FL08 PG 8/8 alongside, API `customer-fl09.pg.test.ts` 2/2.
- Commit + push + PR to main (not merged).

Next exact action: FL09 follow-up — build `apps/web/src/app/account/*` pages (callback POSTs {code,state} to `/api/account/callback`), add `nav.account` link, add web account tests; then run real Shopify dev-store gate when credentials exist.
