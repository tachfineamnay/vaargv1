
## 2026-11-28 — final gate run (Arena branch `arena/804841d4-vaargv1`)

| Check | Result | Evidence |
| --- | --- | --- |
| `pnpm --filter @vaarg/shared build` | PASS | tsc clean |
| `pnpm --filter @vaarg/persistence build` | PASS | tsc clean |
| api / worker / web `tsc --noEmit` | PASS | all three clean |
| eslint (shared, persistence, api, worker, web) | PASS | 0 errors after fixing 4 findings (unused vars, schema-only usage) |
| FL11 PG gate `fl11-marketing.pg.test.ts` | **PASS_REAL 15/15** | real local PG 16.2 (pgserver) at 127.0.0.1:54329, restricted RLS role, migration 0030 (31/31) |
| FL10 regression `fl10-merchant.pg.test.ts` | **PASS_REAL 6/6** | fresh `vaarg_fl10_test` |
| FL09 regression `fl09-customer.pg.test.ts` | **PASS_REAL 10/10** | fresh `vaarg_fl09_test` |
| Email rendering smoke (HTML/plain text, script inert) | PASS_REAL | runtime render checked earlier in session |
| Resend live send, Svix live webhook | **NOT_RUN (SKIPPED)** | hard constraint: no real email sends / no paid APIs; adapter + Svix verification implemented against documented contracts, exercised via synthetic ports |
| Live Hatchet engine run | NOT_RUN | synthetic orchestration; workflow handlers execute via direct handler invocation in gate |

Gate coverage (FL11 15/15): cross-store + role isolation (marketing cannot
approve), distinct BASELINE/PROFILE/INDIVIDUAL variations incl. gift/aversion
profiles, binding exclusions (NO_OPT_IN / OPT_IN_WITHDRAWN at approval binding),
immutable approval bound to content hash (+ edit-after-approval ⇒ new revision +
re-approval), audience-change-after-approval rejection with no silent rebinding,
defense-in-depth admission suppression of a force-bound non-opted-in recipient,
no double send across batches, concurrent withdrawal vs dispatch admission
(Promise.all race), one-click unsubscribe idempotency (GET never unsubscribes is
enforced by the controller contract; POST idempotency PASS_REAL), lease
reclaim → UNKNOWN, no blind retry (KEEP_UNKNOWN/BLOCKED without evidence),
fenced stale write rejected, crash-before-send idempotent resend with the SAME
key, authoritative delivered evidence, webhook signature verification
(+ tamper + replay out of tolerance), svix-id dedup, hard-bounce suppression,
cancellation before dispatch, erasure propagation (pending sends removed,
ciphertext redacted), DISABLED/TEST_ALLOWLIST mode gates.
