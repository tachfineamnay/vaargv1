Only sanitized synthetic evidence. No real customer data.

## FL10 run (2026-11-28, source 2866cd7)
- Local PG 18.4 (embedded binaries) + pgvector 0.8.1 compiled; fresh DBs per run.
- Persistence PG: FL10 6/6, FL09 10/10, FL08 8/8, FL05 3/3. API PG: FL10 3/3, FL09 3/3 (Valkey simulated by fakeredis).
- turbo build 5/5, typecheck+lint 12/12, unit: shared 57, worker 21/5 skipped, web 91, api 40/17 skipped, persistence 120/74 skipped.
