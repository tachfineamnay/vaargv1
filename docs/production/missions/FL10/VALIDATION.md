# FL10 Validation

| Gate | Status | Evidence |
| --- | --- | --- |
| Affected build (shared, persistence, api, worker, web) | PASS_REAL (local) | turbo build 5/5; Next build lists 7 `/merchant/*` + 2 `/account/support/*` pages and BFF catch-alls |
| Affected typecheck + lint | PASS_REAL (local) | turbo 12/12 |
| Affected unit suites | PASS_REAL (local) | shared 57; worker 21 / 5 skipped; web 91; api 40 / 17 skipped; persistence 120 / 74 skipped |
| FL10 persistence PG (PG 18.4 + pgvector, restricted RLS role) | PASS_REAL (local PG) | `fl10-merchant.pg.test.ts` 6/6 (role/purpose/cross-store negatives, directory/360, per-currency refund-adjusted metrics, checkout≠sale, segment reproducibility + invalidation + audience, support lifecycle/idempotency/escalation/internal-note isolation/agent confirmation/retention, erasure propagation, FORCE RLS); repeatable on reused DB |
| FL10 API HTTP PG | PASS_REAL (local PG) + SIMULATED Valkey | `merchant-fl10.pg.test.ts` 3/3 via Fastify inject on full AppModule; Valkey = test-only fakeredis RESP server (not real Valkey) |
| FL09/FL08/FL05 PG regressions | PASS_REAL (local PG) | FL09 persistence 10/10, FL09 API 3/3, FL08 8/8, FL05 experience 3/3 |
| Web merchant/support UI | PASS (jsdom, synthetic BFF) | `merchant.test.tsx` 7/7, `account-support.test.tsx` 2/2 |
| Built-web HTTP smoke | PASS_REAL (local) | 9 new routes 200 with no-store/noindex/no-referrer; BFF unknown route 404; cross-origin mutation 403 |
| Real Shopify data / real merchant accounts | NOT_RUN | synthetic fixtures only |
| Real browser / a11y audit | NOT_RUN | no browser automation |
| Live Hatchet engine for FL10 workflows | NOT_RUN | handlers + scheduler unit-tested; PG services real |
| Hermes support agent live | DISABLED | ToolBroker caps tested at contract level; Hermes inference/delegation off |
