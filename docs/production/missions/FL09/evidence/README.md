# Evidence

Only concise, sanitized synthetic evidence belongs here. No secrets, real customer data, or raw graph output.

FL09 evidence is summarized in ../VALIDATION.md. Synthetic Shopify HTTP fixtures live in tests; no captured provider traffic, secrets or customer data.

## Delivery run (2026-11-28)

- `pnpm build|typecheck|lint|test` → 0. Package results: shared 52 passed; worker 15 passed / 5 skipped; web 73; api 39 / 13 skipped; persistence 117 / 66 skipped.
- Local PostgreSQL 18.4 + pgvector 0.8.1 (non-Docker): persistence FL09 8/8, FL08 8/8, API FL09 2/2.
- Shopify evidence is SIMULATED only (synthetic transport); browser NOT_RUN.

## Final completion run (2026-11-28, source 6ed4676)

- Local PG 18.4 (embedded binaries) + pgvector compiled from source; DBs recreated per run.
- persistence FL09 PG 10/10, API FL09 PG 3/3, FL08 PG 8/8, FL05 experience PG 3/3.
- Affected turbo build 5/5, typecheck+lint 12/12, tests: shared 52, worker 20/5 skipped, web 82, api 40/14 skipped, persistence 120/68 skipped.
- Built-web HTTP smoke against the repo stub API: account routes 200 with private headers.
- Shopify SIMULATED; browser and live Hatchet NOT_RUN.
