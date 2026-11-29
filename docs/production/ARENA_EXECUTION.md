# Arena execution — VAARG V1

Follow [AGENTS.md](../../AGENTS.md), the current owner objective and relevant PRD requirements. Implement complete working paths; do not rebuild completed work. Arena can build and fix source; Codex handles complex local integration and final certification. No mandatory subagents.

Use direct source navigation or optional Graphify. No five-file checkpoint ritual, repeated documentation reads or task-by-task reports. Test affected paths, preserve real evidence, continue independent work when external services are missing. Deliver a concise report and authorized Git changes. Keep safety and certification gates unchanged.

The following log is historical evidence, not current instructions.

## P01 execution log

- **Mission**: P01 — Core Data, Identity and Isolation
- **Base SHA**: `2385a06d49976305fefa59c8d188357720a659e1` (P00 merged, PR #2)
- **PRD SHA-256**: `7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596`
- **Branch**: `arena/c1eaf44b-vaargv1`
- **Scope**: 13 implementation items delivered in `packages/persistence`.
- **Auth**: REAL argon2id merchant authentication (@node-rs/argon2); no mock/bypass.
- **Isolation**: RLS (17 policies) + restricted `vaarg_app` role (NOBYPASSRLS) +
  per-transaction SET LOCAL store context; composite store_id FKs.
- **Migrations**: 2 versioned files; idempotent runner.
- **Tests**: typecheck/build/unit PASS_REAL; 10 real-PG integration tests written,
  gated on DATABASE_URL. Docker/PG unavailable in sandbox → real DB gates NOT_RUN.
- **Result**: SOURCE DELIVERED. No push/merge/deployment performed.

