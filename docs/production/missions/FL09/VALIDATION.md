# FL09 Validation

| Gate | Status | Evidence |
| --- | --- | --- |
| Baseline frozen install/build | PASS_REAL (local) | `pnpm install --frozen-lockfile` 0; `pnpm build` 0 (5/5) at 680b674 |
| Local PostgreSQL 18.4 + pgvector 0.8.1 (non-Docker) | AVAILABLE | FL08 PG suite 8/8 at 680b674 |
| Repo-wide build / typecheck / lint / test | PASS_REAL (local) | all exit 0 at delivery commit |
| FL09 persistence PG suite (real PG 18.4 + pgvector, synthetic Shopify) | PASS_REAL (local PG) | `fl09-customer.pg.test.ts` 8/8, repeatable on reused DB |
| FL09 API PG suite | PASS_REAL (local PG) | `customer-fl09.pg.test.ts` 2/2 |
| FL08 PG regression | PASS_REAL (local PG) | `fl08-cart.pg.test.ts` 8/8 |
| Shopify Customer Account OAuth / Admin GraphQL / webhooks | SIMULATED | synthetic HTTP transport + locally signed webhooks; no real shop credentials |
| Browser / a11y account UX | NOT_RUN | account UI pages not built (task 10 PARTIAL) |
| Hermes inference/delegation | DISABLED | unchanged |
| Hatchet live FL09 workflows | NOT_RUN | handlers unit-tested; no live engine run this mission |
