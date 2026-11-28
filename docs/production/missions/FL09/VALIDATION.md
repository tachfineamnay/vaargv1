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

## Final completion (source 6ed4676)

| Gate | Status | Evidence |
| --- | --- | --- |
| Affected build (shared, persistence, api, worker, web) | PASS_REAL (local) | turbo build 5/5; Next build lists 7 `/account/*` pages + 13 `/api/account/*` routes |
| Affected typecheck + lint | PASS_REAL (local) | turbo 12/12 tasks |
| Affected unit/integration suites | PASS_REAL (local) | shared 52; worker 20 / 5 skipped; web 82; api 40 / 14 skipped; persistence 120 / 68 skipped |
| FL09 persistence PG (real PG 18.4 + pgvector) | PASS_REAL (local PG) | 10/10: adds lease recovery after interruption, stale-holder fencing, exhausted-lease dead letter, never-dispatched rows, erasure + memory sweep, REAUTH/revoked/erased gating |
| FL09 API PG | PASS_REAL (local PG) | 3/3: adds account-route authorization (no session, anonymous, REAUTH, expired, revoked, mismatched, erased, cross-customer 404) |
| FL08 PG + FL05 experience PG regression | PASS_REAL (local PG) | 8/8 and 3/3 |
| Account frontend flow (login/callback/logout, cookie rotation, private-state reset, pagination, detail, memory correction, personalization withdrawal, privacy, degraded states) | PASS (jsdom, synthetic BFF) | `apps/web/test/account.test.tsx` 9/9 with the real SessionProvider |
| Operator entry point + recovery scheduler + LEASE_LOST mapping | PASS (unit) | api `intelligence-fl06.test.ts`; worker `customer-recovery.test.ts` 5/5 |
| Runtime config least privilege + fail closed | PASS (unit) | `persistence/test/customer-runtime-config.test.ts` 3/3 |
| HTTP smoke of built web (next start + repo stub API) | PASS_REAL (local) | `/account/*` 200, private/no-referrer/noindex headers, no code in server log |
| Real Shopify OAuth / Admin / webhooks | SIMULATED | synthetic transport only |
| Real browser / a11y | NOT_RUN | no browser automation in sandbox |
| Live Hatchet engine for FL09 workflows | NOT_RUN | handlers and scheduler unit-tested; PG sweep real |
| Hermes | DISABLED | unchanged |
