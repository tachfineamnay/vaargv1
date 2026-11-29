# Validation

- Initial checkout: 8cb956b4704e6438000a23ad922b2a0566ae1b48, clean, origin configured. `git fetch --no-tags origin 8b723c93dbe1ff9ad00e4aef67f3600439c8785a` exit 0. `git merge-base HEAD <baseline>` returned the initial checkout, proving it is an ancestor of baseline.
- Baseline branch HEAD: 8b723c93dbe1ff9ad00e4aef67f3600439c8785a. PRD SHA-256: 7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596. Graphify 0.9.26. Baseline graph refresh in progress.
- All source, integration, browser and provider checks NOT_RUN at mission entry.

- 8b723c9: graphify 0.9.26 `graphify extract . --code-only --no-cluster` exit 0; graph query on build and app boundaries exit 0 (bounded output). One potentially sensitive .npmrc excluded by Graphify. pnpm install --frozen-lockfile exit 0, pnpm 10.15.0, Node 24.21.0; protobufjs build script was not approved by pnpm policy. No application gate implied.

- 8b723c9: `pnpm build` exit 1: Turbo could not create .turbo/cache (Windows access denied). PowerShell created the directory; retry exit 1 on per-package .turbo. Creating those directories changed the failure to a denied log-file write. `pnpm --filter @vaarg/shared build` exit 0 using tsc directly. Investigating workspace checks without Turbo; no application code was changed.

- Security regression on 8b723c9 plus dirty fix: `pnpm --filter @vaarg/api exec vitest run test/marketing-optin-security.test.ts --maxWorkers=1` exit 1 before correction (response exposed synthetic confirmation token), then exit 0 (1 passed). API `pnpm --filter @vaarg/api typecheck` and `pnpm --filter @vaarg/api lint` exit 0. Test uses a synthetic persistence double, not real email verification.
- `pnpm -r --workspace-concurrency=1 build` exit 0; code was changed during the later API build, so this is not a clean final-revision build. `pnpm -r --workspace-concurrency=1 lint` exit 0 on dirty worktree. Root `pnpm build` failed on Turbo cache/log access as recorded above.
- `graphify update . --no-cluster` exit 0 after code change; 2 migration metadata JSON files yielded zero AST nodes. No graph artifacts published.

- `pnpm --filter @vaarg/web exec vitest run test/marketing-unsubscribe-bff.test.ts --maxWorkers=1` exit 1 before route existed, then exit 0 (one local HTTP stub test). `pnpm --filter @vaarg/web typecheck` and `pnpm --filter @vaarg/web lint` exit 0. This does not prove real DB or provider operation.
- `pnpm -r --workspace-concurrency=1 typecheck` exit 0 before unsubscribe change. `pnpm -r --workspace-concurrency=1 test -- --maxWorkers=1` exit 1 in shared: stale expected list lacked two FL11 marketing workflow names (56 passed, 1 failed); later packages not run by that command.
- `graphify update . --no-cluster` exit 0 after unsubscribe route; 2 migration metadata JSON files yielded zero nodes.

- Worker `test/hatchet-workflows.test.ts` and shared `test/intelligence-fl06.test.ts`: failed on stale expectations before correction, then each passed 5/5 using `pnpm --filter <package> exec vitest run <test> --maxWorkers=1`. Source confirms 11 registrations and matching declarations; no actual Hatchet engine was run.
- `pnpm --filter @vaarg/persistence test -- --maxWorkers=1` exit 0: 120 passed, 89 skipped. Real DB/provider tests skipped and not counted as passed.
- Graphify 0.9.26 `update . --no-cluster` exit 0 after test changes (no structural change); worktree remains dirty.

- Isolated disposable PostgreSQL 18 container, synthetic data and provider: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl11-marketing.pg.test.ts --maxWorkers=1 -t "recovers expired leases"` exit 1 before guard (synthetic provider ACCEPTED a resend after expiry), exit 0 after (1 passed, 14 skipped). Full same suite without `-t` exit 0, 15 passed after fix. No real email or Hatchet service exercised.
- `graphify update . --no-cluster` exit 0 after recovery fix; two migration JSON files produced no AST nodes. Recovery consent, cancellation and earliest retention start still require review and are not certified.


- Real synthetic PostgreSQL targeted recovery regression: exit 1 before consent fix (synthetic send accepted after withdrawal), exit 0 after (1 passed, 14 skipped). Full FL11 PG suite on changed worktree: 14 passed/1 timed out under concurrent checks, then exit 0 on rerun (15 passed). No real provider sent email.
- `pnpm --filter @vaarg/persistence typecheck` exit 1 on nullable email in the new branch; after correction exit 0. `graphify update . --no-cluster` exit 0 after correction.
- Full `pnpm -r --workspace-concurrency=1 test -- --maxWorkers=1` exit 0 before latest recovery edits; 331 passed, 111 skipped across workspaces (shared 57; web 92; persistence 120+89 skipped; API 41+17 skipped; worker 21+5 skipped). Skips are not passes.

- Real PG focused lease recovery regression: exit 1 before fix (90000 seconds for a 86400-second retention), then exit 0 after fix (1 passed; 14 skipped). Synthetic provider only. `graphify update . --no-cluster` exit 0. Full affected suite after this latest change NOT_RUN.

- `pnpm --filter @vaarg/persistence exec vitest run test/marketing-unsubscribe-safety.test.ts --maxWorkers=1`: exit 1 before safeguard (attempted DB admission with missing issuer), then exit 0 after (1 test; synthetic issuer/port); validates missing issuer and localhost URL fail closed.
- `pnpm --filter @vaarg/persistence typecheck`, persistence build, worker typecheck and worker lint exit 0 on current source. Isolated FL11 PG suite exit 0 (15 tests) with synthetic email provider; live provider NOT_RUN. `graphify update . --no-cluster` exit 0; final test-only assertion was added concurrently.

- Graphify 0.9.26 incremental extraction unexpectedly shrank graph to 40 nodes; unusable, not queried. Forced code-only rebuild exit 0 produced 5056 nodes; error-state query exit 0. Two migration JSON files produced zero nodes; .npmrc skipped as potentially sensitive. No graph artifacts published.
- Browser: local built web, API_BASE_URL unset, home and Products navigation, drawer open/close observed. Catalog unavailable state exposed configuration detail. This is limited local preview evidence, not a full browser acceptance pass.

- `pnpm --filter @vaarg/web exec vitest run test/error-state-security.test.tsx --maxWorkers=1` exit 1 before change (API_BASE_URL visible), then exit 0. Web typecheck/lint exit 0; browser preview was prior to fix, so visual retest NOT_RUN. `graphify update . --no-cluster` exit 0.

- Dedicated disposable PostgreSQL 18: `pnpm --filter @vaarg/persistence exec vitest run test/integration/isolation.test.ts --maxWorkers=1` with P01_TEST_DATABASE_URL pointing to a new local test database and cluster-role migration opt-in exit 0 (11/11). Fresh migrations, restricted-role RLS, cross-store FK, sessions, consent, idempotency, inbox/outbox tested; full backup/restore remains NOT_RUN.
- Dedicated local FL09 and FL10 test databases: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl09-customer.pg.test.ts test/integration/fl10-merchant.pg.test.ts --maxWorkers=1` exit 0 (16/16), real PostgreSQL with synthetic Shopify/provider fixtures. pg warned that a client query was issued while another query was executing; origin not yet established. No live Shopify, Customer Account or production data involved.

- `pnpm --filter @vaarg/persistence exec vitest run test/customer-export-query.test.ts --maxWorkers=1` exit 1 before fix (seven overlapping client queries), then exit 0. With isolated PostgreSQL, synthetic provider and `NODE_OPTIONS=--trace-deprecation`, FL09 suite exit 0, 10/10, without the previously observed warning. Graphify update exit 0.

- `pnpm --filter @vaarg/persistence exec vitest run test/intelligence-fl06.test.ts test/intelligence-fl07.test.ts --maxWorkers=1` exit 0 (7 tests; synthetic runtime). Existing FL07-RUNTIME evidence describes earlier isolated pinned-image negative tests, but this run did not repeat them. Real provider forwarding, authenticated child budget admission and positive delegation remain BLOCKED; no inference was enabled.

- Dedicated synthetic PG18: `pnpm --filter @vaarg/persistence exec vitest run test/integration/fl08-cart.pg.test.ts --maxWorkers=1` exit 0, 8/8. Shopify adapter responses were synthetic; real Shopify gate remains NOT_RUN.

- Disposable local Valkey 9.2, database 15: `pnpm --filter @vaarg/persistence exec vitest run test/rate-limit.test.ts --maxWorkers=1` exit 0 (3/3); `... test/visitor-session-valkey.test.ts --maxWorkers=1` exit 0 (1/1), using P02B_VALKEY_TEST_URL. Synthetic keys only; no existing Valkey instance touched. Persistence typecheck/lint exit 0; graphify update exit 0.

- `pnpm --filter @vaarg/api exec vitest run test/marketing-host-security.test.ts --maxWorkers=1` exit 1 before fix (forged forwarded host selected), exit 0 after. This uses synthetic signature/DB doubles; real webhook routing remains NOT_RUN. API typecheck/lint exit 0; graphify update exit 0.

- `pnpm --filter @vaarg/api exec vitest run test/marketing-test-send-security.test.ts --maxWorkers=1` exit 1 before fix (synthetic unrestricted LIVE send), exit 0 afterward. API typecheck exit 0; graphify update exit 0. No real email was sent.

- `pnpm --filter @vaarg/persistence exec vitest run test/marketing-runtime-config.test.ts test/customer-runtime-config.test.ts --maxWorkers=1` exit 1 on missing Compose mapping before fix, then exit 0 (4 tests). `docker compose --env-file .env.example -f docker-compose.prod.yml --profile hermes config --quiet` and corresponding dev command both exit 0; configuration parse only, not runtime or deployment. Graphify update exit 0.

- `pnpm --filter @vaarg/persistence exec vitest run test/marketing-draft-safety.test.ts --maxWorkers=1` exit 1 before change (unset environment selected synthetic), then exit 0. Persistence typecheck/lint and graphify update exit 0. This does not enable Hermes or prove real draft generation.

- `pnpm --filter @vaarg/persistence exec vitest run test/marketing-key-config.test.ts --maxWorkers=1` first failed on missing fallback, then failed on AES-GCM unreadable ciphertext; after both fixes exit 0 with round-trip and tamper rejection. Persistence typecheck exit 0. Graphify update exit 0. No actual customer address was used.

- Real-PG targeted test failed before correction: recovery sent to a different synthetic address. The full suite run during concurrent graph/typecheck load exited 1 with 6 timeouts, 9 passed; this is not a pass. Persistence typecheck exit 0 and graphify update exit 0. Repeat suite without concurrent load.

## AC-01–AC-30 provisional evidence classification

No acceptance criterion is marked verified on the current candidate: the complete acceptance suite and required live provider gates have not been run. These are provisional, not an assertion that every source path was audited.

- PARTIAL (some local/source or synthetic evidence; required acceptance evidence incomplete): AC-01, AC-02, AC-03, AC-04, AC-05, AC-06, AC-10, AC-13, AC-16, AC-17, AC-18, AC-22, AC-23, AC-24, AC-25, AC-27, AC-28, AC-29.
- BLOCKED/NOT_RUN (essential real integration, measurement, or owner/deployment gate unavailable or not executed): AC-07, AC-08, AC-09, AC-11, AC-12, AC-14, AC-15, AC-19, AC-20, AC-21, AC-26, AC-30.

Verdict: NO_GO for complete V1. Neither a source merge nor passing a synthetic test authorizes deployment or real messages.

- Full direct workspace build/lint/typecheck exit 0. First direct full test attempt exit 1: web home test expected internal detail; updated assertion retains error-state and unaffected-section checks and adds non-disclosure. `pnpm --filter @vaarg/web exec vitest run test/page.test.tsx test/error-state-security.test.tsx --maxWorkers=1` exit 0 (5/5). Graphify update exit 0. Full test rerun in progress.

- Final direct workspace build/lint/typecheck passed before the two startup corrections; the direct full suite rerun passed: shared 57, web 93, persistence 125 (90 skipped), API 43 (17 skipped), worker 21 (5 skipped). After startup corrections, API build and full API tests exit 0 (45 passed, 17 skipped); persistence build and focused runtime tests exit 0. The later API and persistence typecheck/lint are recorded separately when finished.
- Built runtime test `pnpm --filter @vaarg/api exec vitest run test/built-runtime.test.ts --maxWorkers=1`: ERR_REQUIRE_ASYNC_MODULE before migration entrypoint fix, then missing MarketingModule DI providers before module fix, then exit 0 (2/2). Compiled API started against restricted role and isolated PG18/Valkey. Fresh dedicated DB `node packages/persistence/dist/db/migrate.js` exit 0, 31 migrations applied and restricted login provisioned; missing URLs exit 2. Test data and secrets synthetic.
- `pnpm smoke` with explicitly configured local synthetic API/web: first exit 1 (API liveness/readiness/version passed; web timed out at 4s on cold start); repeat exit 0 (4/4, warm). Does not prove Shopify or full commerce.
- `pnpm certify` exit 1: WSL bash missing. Git Bash `scripts/certification/certify.sh` exit 1: frozen install passed but Turbo lint log writes denied by Windows. Direct workspace lint passed as above; certification is not PASS. Graphify 0.9.26 update exit 0 on dirty worktree; generated graph remains local.
- A narrow staged-diff scan found no common live-token/private-key patterns; it is not a complete secret audit. Real provider sends, production deployment, live Shopify and comprehensive browser/accessibility/load/restore gates remain NOT_RUN.
- After the compiled-startup fixes, `pnpm --filter @vaarg/api typecheck`, `pnpm --filter @vaarg/api lint`, `pnpm --filter @vaarg/persistence typecheck`, and `pnpm --filter @vaarg/persistence lint` each exited 0. The test servers and dedicated disposable PostgreSQL/Valkey containers were stopped after verification.
