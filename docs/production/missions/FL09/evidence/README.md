# Evidence

Only concise, sanitized synthetic evidence belongs here. No secrets, real customer data, or raw graph output.

FL09 evidence is summarized in ../VALIDATION.md. Synthetic Shopify HTTP fixtures live in tests; no captured provider traffic, secrets or customer data.

## Delivery run (2026-11-28)

- `pnpm build|typecheck|lint|test` → 0. Package results: shared 52 passed; worker 15 passed / 5 skipped; web 73; api 39 / 13 skipped; persistence 117 / 66 skipped.
- Local PostgreSQL 18.4 + pgvector 0.8.1 (non-Docker): persistence FL09 8/8, FL08 8/8, API FL09 2/2.
- Shopify evidence is SIMULATED only (synthetic transport); browser NOT_RUN.
