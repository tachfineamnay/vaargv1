# Validation

- 2026-11-28: `git fetch origin main` exit 0; `git rev-parse origin/main` returned e559f1b0720336ba3a46fb5927f2317ea3d40721. `git merge-base --is-ancestor e559f1b0720336ba3a46fb5927f2317ea3d40721 origin/main` exit 0.
- `graphify --version` exit 0: 0.9.26. `graphify extract . --code-only` running after checkout. Earlier extraction on previous branch interrupted for checkout; exit 1.
- Shopify, PostgreSQL, browser and all application checks NOT_RUN at mission entry.

- e559f1b plus uncommitted FL08 test/source: `pnpm --filter @vaarg/persistence exec vitest run test/shopify-cart.test.ts` exit 1 (missing adapter), then exit 1 (NOT_IMPLEMENTED), then exit 0: one synthetic timeout/no-replay test. This does not prove Shopify integration, persistence or application wiring. `graphify extract . --code-only` exit 0; `graphify query` exit 0; `graphify update . --no-cluster` exit 0; two migration metadata JSON files yielded zero AST nodes.

- e559f1b plus uncommitted FL08 changes: `pnpm --filter @vaarg/persistence exec vitest run test/shopify-cart.test.ts` exit 1 on partial-error regression before correction, then exit 0 (2 synthetic tests). `graphify update . --no-cluster` exit 0, no structural changes detected.

- e559f1b plus uncommitted FL08 changes: add-lines synthetic regression failed before implementation, then `pnpm --filter @vaarg/persistence exec vitest run test/shopify-cart.test.ts` exit 0 (3 tests). `pnpm --filter @vaarg/persistence typecheck` initially exit 1 because @vaarg/shared declarations were absent; `pnpm --filter @vaarg/shared build` exit 0, followed by persistence typecheck exit 0. `graphify update . --no-cluster` exit 0.

- e559f1b plus uncommitted FL08 changes: mutation-operation regression failed before implementation; `pnpm --filter @vaarg/persistence exec vitest run test/shopify-cart.test.ts` exit 0, 4 synthetic tests. `graphify update . --no-cluster` exit 0. No provider or cart application integration tested.

- e559f1b plus uncommitted FL08 changes: read pagination and currency synthetic regression failed before implementation; `pnpm --filter @vaarg/persistence exec vitest run test/shopify-cart.test.ts` exit 0, 5 tests; `pnpm --filter @vaarg/persistence typecheck` exit 0; `graphify update . --no-cluster` exit 0. Real Shopify NOT_RUN.

- Graphify remediation: `graphify extract . --code-only --force --no-cluster` exit 0; local JSON node source_file check: zero docs/production and zero dist/node_modules sources. Focused query exit 0. No graph artifacts published.

- e559f1b plus uncommitted FL08 changes: isolated synthetic PostgreSQL 18 container `vaarg-fl08-test-pg` on loopback; `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` with FL08_TEST_DATABASE_URL pointing to the dedicated synthetic DB: exit 0, 1 test. Missing module and NOT_IMPLEMENTED previously failed. Restricted app role and actual PostgreSQL used; no Shopify. `pnpm --filter @vaarg/persistence typecheck` exit 0. Graphify update exit 0 but indexed 268 documentation source nodes; code-only forced re-extraction exit 0, checked zero documentation sources, focused query exit 0. Unreleased migration has a known NULL constraint flaw pending correction.

- Synthetic PG: new incomplete-ciphertext regression failed on 0021 as expected. Fresh second DB run initially failed because cluster-wide vaarg_app safety gate denied historical role modifications; on the dedicated FL08 synthetic-only container, reran with MIGRATION_ALLOW_CLUSTER_ROLE_CHANGE=true and FL08_TEST_DATABASE_URL pointed to vaarg_fl08_test2: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` exit 0, 2 tests. No existing databases touched. Graphify update and subsequent code-only forced rebuild exit 0.

- e559f1b plus uncommitted FL08 changes: `pnpm --filter @vaarg/persistence exec vitest run test/cart-reference.test.ts` exit 1 before implementation, then exit 0 (1 synthetic tamper/binding test); persistence typecheck exit 0. Graphify update then forced code-only extraction exit 0. This does not prove key management or application wiring.

- Dedicated local PG18/restricted role: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` with FL08_TEST_DATABASE_URL=vaarg_fl08_test2 exit 0, 4 tests, including lease expiry/late fencing and encrypted create storage. Additional execution outcome positive test was added after implementation; not a full TDD claim. `pnpm --filter @vaarg/persistence typecheck` exit 0. Graphify update and code-only rebuild exit 0. No real Shopify call.

- Dedicated PG18/restricted role: market-binding and duplicate-create negative assertions failed before fixes; FL08_TEST_DATABASE_URL=vaarg_fl08_test2 `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` exit 0 (4 tests). Graphify update and code-only rebuild exit 0. Real Shopify NOT_RUN.

- Dedicated local PostgreSQL 18/restricted role: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` with FL08_TEST_DATABASE_URL=vaarg_fl08_test3 and test-only MIGRATION_ALLOW_CLUSTER_ROLE_CHANGE=true exit 0 (4 tests); verifies stored effect matching with synthetic digest strings, not real Shopify readback. One-sided effect hash constraint test failed on draft 0023 and passed with forward 0024. Persistence typecheck exit 0. Graphify update and code-only rebuild exit 0.

- Dedicated PG18/restricted role: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` with FL08_TEST_DATABASE_URL=vaarg_fl08_test3 exit 0 (4 tests), including server-only reference read and cross-store session rejection. Graphify update and code-only rebuild exit 0.

- e559f1b plus working tree: `pnpm --filter @vaarg/shared exec vitest run test/cart.test.ts` exit 0 (1 test); dedicated PostgreSQL 18 with synthetic Shopify transport `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts` exit 0 (6 tests); `pnpm --filter @vaarg/api exec vitest run test/cart.test.ts` exit 0 (1 controller test); `pnpm --filter @vaarg/web exec vitest run test/cart-bff.test.ts` exit 0 (1 BFF test); API and web typechecks exit 0 after shared/persistence builds. Initial API test/typecheck failed from direct unavailable zod import, corrected using shared contracts. Real Shopify NOT_RUN. Graphify update and code-only extraction exit 0.
