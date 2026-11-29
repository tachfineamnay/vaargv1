# Historical status — read only if relevant

Archived on 2026-11-29. The entries below reflect their historical dates and are not active workflow instructions. See [current status](STATUS.md).

# Production status — VAARG̈ V1

As of 2026-11-26: P00 clean industrial bootstrap IMPLEMENTED (clean-room rebuild, no reuse of previous P00 code) and locally certified. Frozen install, lint, typecheck, tests, build and live smoke all PASS_REAL. Docker and live-provider gates remain NOT_RUN and are executed by Codex.

| Mission                              | Implementation                      | Verification                            |
| ------------------------------------ | ----------------------------------- | --------------------------------------- |
| P00 Bootstrap                        | DONE (clean-room)                   | PASS_LOCAL_SOURCE (Docker/live NOT_RUN) |
| P01 Core data / identity / isolation | SOURCE DELIVERED                    | Real DB gates NOT_RUN                   |
| P02 Shopify / catalogue              | TODO                                | NOT_RUN                                 |
| P03 Storefront / design              | IN PROGRESS (FL04 source delivered) | PASS_LOCAL_SOURCE (Docker/live NOT_RUN) |
| P04 Adaptive search / experience     | SOURCE DELIVERED (FL05 + FL05-FIX)  | PASS_LOCAL_SOURCE (Docker/live NOT_RUN) |
| P05 Hermes / A2UI / AG-UI            | SOURCE DELIVERED (FL06 + FL07)      | PASS_LOCAL_SOURCE (Docker/live NOT_RUN) |
| P06 Cart / checkout / markets        | TODO                                | NOT_RUN                                 |
| P07 Account / purchase / memory      | TODO                                | NOT_RUN                                 |
| P08 Merchant / CDP / support         | TODO                                | NOT_RUN                                 |
| P09 Marketing                        | TODO                                | NOT_RUN                                 |
| P10 Certification                    | TODO                                | NOT_RUN                                 |
| P11 Deployment                       | TODO                                | NOT_RUN                                 |

## P00 delivered

- pnpm/Turbo monorepo, strict TS 5.9.3, frozen lockfile, shared ESLint.
- @vaarg/shared Zod 4 contracts with contradictory-readiness rejection (14 tests).
- @vaarg/api NestJS/Fastify: Pino logging, request IDs, structured errors, graceful shutdown, distinct liveness/readiness, real PG+Valkey checks (4 live e2e).
- @vaarg/web Next.js 16/React 19: SSR landing, typed API connectivity + failure states, accessible layout, standalone Docker (5 tests).
- @vaarg/worker: validated config, required dependency checks, startup failure + graceful shutdown (6 tests).
- Infra: PG18+pgvector + Valkey, dev/prod Compose, private networks, 3 Dockerfiles, safe .env.example.
- certify.sh + smoke.mjs; integration risk review (Hermes/Hatchet/A2UI/AG-UI/Hydrogen).

## Next exact action

P00 live Docker gates remain pending for final Codex certification. Continue Arena source missions only upon owner instruction.

## P01 — Core Data, Identity and Isolation (SOURCE DELIVERED)

- **Status**: SOURCE DELIVERED. All 13 implementation items delivered as source.
- **Base**: `2385a06d49976305fefa59c8d188357720a659e1` (P00 merged)
- **Branch**: `arena/c1eaf44b-vaargv1`
- **Deliverable**: `packages/persistence` (`@vaarg/persistence`) — Drizzle schema
  (14 tables/6 domains), versioned migrations, RLS + restricted role, real argon2id
  merchant auth, anonymous visitor sessions + rotation, purpose consents, transactional
  inbox/outbox, idempotency/dedup/audit, Valkey session infrastructure, Zod API boundaries.
- **Tests**: 17 unit tests PASS_REAL; 10 real-PostgreSQL integration tests written and
  gated on DATABASE_URL. Docker/PostgreSQL unavailable in sandbox → real DB gates NOT_RUN;
  Codex executes real Docker certification locally.
- **AC mapping**: AC-24 (store isolation), AC-28 (fresh install/upgrade/restore),
  AC-29 (no secrets/unnecessary PII).
- **Checkpoints**: `docs/production/missions/P01/` (MISSION, TASKS, PROGRESS, DECISIONS,
  VALIDATION, evidence).
- **Next**: P02 in Arena on the cumulative branch, when authorized. Real PostgreSQL 18 + Valkey certification remains pending for final Codex validation.

## P02A — foundation consolidation (2026-11-26)

Source base 3a3db51722b02f292da57fe02bddbe2f206f5d3d plus P02 a4ea19cf76e7cca2d2d44853aab2cf90a8491fed source, local working tree on codex/p02a-foundation. IN_PROGRESS: core DB/session/idempotency/inbox remediation implemented; focused isolated PG18 restricted-role tests passed. P02 catalog HTTP is NOT_CONFIGURED and merchant/visitor HTTP session integration is absent; real Shopify and clean-install gates NOT_RUN; web smoke BLOCKED by automatic approval rejection. No release certification. See missions/P02A for checkpoints and evidence. Next: trusted store/domain binding and secure HTTP session integration, then rerun blocked gates.

P02A postscript: migration 0007 disables direct login and removes the inherited password from cluster-wide vaarg_app; restricted login roles must be provisioned before upgrading. Final six-file synthetic PG18 regression: 26 passed. Assess any shared-cluster impact before any future authorized migration.

## FL01 — industrial runtime foundation (source delivery)

Container packaging, full Compose stack, migration locking/checksums and restricted-role provisioning, operational probes and safe volume commands implemented. Docker, PostgreSQL/Valkey and Coolify gates remain NOT_RUN; this is not a deployment or commercial certification. Migration 0007 has cluster-wide role implications; see `missions/FL01/` and `deploy/README.md` before any authorized upgrade.

## FL02 — core application foundation (source delivery)

Application boundaries separated into explicit NestJS modules (infra, tenant, identity, sessions, privacy, catalog) with DI and shared Zod contracts. Trusted tenant resolver (operator bindings + Host + RLS store status + correlation id), merchant identity module (argon2id login/logout/me/refresh, guards, role→permission map, HttpOnly host-only cookies, CSRF on cookie mutations), visitor session HTTP lifecycle (create/current/rotate/revoke with store-scoped write-through Valkey cache), consent endpoints (retrieval/update/withdrawal, append-only history + audit, purpose checks), TRUST_PROXY explicit proxy boundary. Existing catalog routes, tests and FL01 mechanisms preserved untouched. Typecheck/build/lint/unit tests PASS; PG/live e2e NOT_RUN (external runtime unavailable). See missions/FL02/ checkpoints. Not a deployment or certification.

## FL03 — industrial Shopify catalog engine (source delivery)

Application boundaries repaired (CatalogService on NestDI: injected MerchantAuthService + TenantContextResolver, no manual auth instantiation, CSRF on every cookie-capable catalog mutation, legacy /catalog preserved). Shopify adapter extended with verified 2026-10 Storefront fields (variant sku/position/compareAtPrice/image/quantityAvailable/currentlyNotInStock, product publishedAt) under additive shared contracts; CommercePort remains the provider-independent seam for future cart/checkout. New forward-only migration 0010: normalized store+market-scoped projection (products, variants with exact numeric prices, media, configured attributes, collections, membership, search documents) with RLS + vaarg_app grants, synchronized transactionally inside the existing import checkpoint (lease/CAS/receipts preserved), generation-scoped reconciliation at sweep completion. /v1/catalog API: products/collections/variants/filters/compare/related/search/status + authorized sync commands, bounded validated cursors, deterministic sorts, curated Zod DTOs, explicit NOT_CONFIGURED/NOT_SYNCED/IN_PROGRESS/STALE/FRESH. Deterministic trigram lexical search over rebuildable hashed documents; agent knowledge facade (searchCatalog/getProduct/getVariant/compareProducts/getCompatibleOptions/getRelatedProducts) with compatibility literally UNKNOWN. Typecheck/build/lint/unit tests PASS; PG/live/Docker gates NOT_RUN (sandbox lacks PostgreSQL/Docker/provider access). See missions/FL03/. Not a deployment or certification.

## FL04 — industrial storefront (P03 source delivery, 2026-11-26)

Shared contracts hardened (v1 attribute wire format `name:value` first-colon split; strict detail responses extended with market freshness `{status, completedAt, generation}`; filters accept `collection`). Web foundation: 14-kind StorefrontError taxonomy, validated storefront-host resolution (loopback-only `x-forwarded-host`), node:http transport with explicit `Host` + per-call request ids + timeout/network mapping, typed 13-method catalog client, URL-authoritative list params with validated api/form split and deterministic comma cursor trails, i18n/SEO/editorial/section composition. Pages: home (per-section honest states + adaptive boundary), products with GET filter/sort form, product detail (cache()-shared metadata, variant `?variant=` sync, JSON-LD, related + compatibility provenance), collections (+scoped products), lexical search, compare (`?ids=` authoritative), preferences (real session/consent surfaces — identity-required403 shown, never faked), health, sitemap, robots, 404/error/loading states. Constrained same-origin BFF (`/api/session`, `/api/session/rotate`, `/api/consent`): fixed paths, strict bodies (no browser-supplied customerId/source), Origin enforcement on mutations, visitor-cookie-only forwarding, constructed `https://<host>` upstream Origin, Set-Cookie relay. Verification: `turbo lint typecheck build test --force` 20/20 tasks PASS; web 47/47 tests in 5 files; production-build live smoke vs stub API 49/49 PASS (evidence under `missions/FL04/`). Docker/PostgreSQL/Valkey/live Shopify gates NOT_RUN (sandbox lacks binaries); graphify BLOCKED (command not found). Not a deployment or certification. See missions/FL04/ checkpoints.

## FL05-FIX targeted consolidation (2026-11-27)

FIX01–FIX09 source implemented from a94deb2745fc3e3923dcc8527f7d25123e2fda4e.
Four affected typechecks and 77 focused tests pass (SQL/capability tests simulated);
3 real PostgreSQL gates NOT_RUN. Forward 0013/provider reindex and real
PostgreSQL/pgvector/Valkey/provider verification remain operator gates.
Checkpoints: `docs/production/missions/FL05-FIX/`. No FL06 implementation or deployment.

## FL06 — confined Hermes multi-agent runtime & Hatchet durable orchestration (source delivery, 2026-11-27)

Implemented from `5c4731f74639eefe85f6a4e3921c2b9a3d08b422` (`main`). Pinned `NousResearch/hermes-agent@v0.23.4` (`8fc0374447313e276f6b9a2764bfc750190c966a`) behind `AgentPort` (`HermesAgentAdapter`) and `@hatchet-dev/typescript-sdk@1.49.1` behind `WorkflowOrchestrationPort` (`HatchetWorkflowDispatcher` + worker host). Forward migration `0014_intelligence_domain.sql` adds 11 store-scoped RLS tables (`conversations`, `agent_prompt_versions`, `provider_policies`, `agent_policies`, `agent_runs`, `messages`, `conversation_summaries`, `tool_invocations`, `model_usage`, `action_proposals`, `workflow_executions`) with `FORCE ROW LEVEL SECURITY`, `vaarg_app` grants, and `purge_expired_intelligence`. Enforces bounded `Master -> Specialist` hierarchy (`depth <= 1`, `maxConcurrentChildren <= 3`, zero grandchildren) across 7 explicit roles (`master`, `discovery`, `experience`, `commerce`, `memory`, `marketing`, `support`), preventive shared parent+child PostgreSQL budget reservations, direct-only Gemini API & DeepSeek API policies (`allowImplicitFallback: false`), server-owned `ToolBroker` over FL05-FIX `ExperienceCapabilities` + private authenticated bridge/MCP (`/internal/v1/*`), CAS `expectedContextVersion` composition publishing, private confined Hermes deployment (`deploy/hermes/`), and 3 real Hatchet workflows (`vaarg.catalog.sync`, `vaarg.embeddings.refresh`, `vaarg.experience.retention_cleanup`). Verification: `pnpm build` (5/5), `pnpm typecheck` (7/7), `pnpm lint` (5/5), and `pnpm test` (7/7) PASS; live Docker/PostgreSQL/Valkey/Hermes/Hatchet/provider gates NOT_RUN (`GRAPHIFY_BLOCKED`). Not a deployment or commercial certification. See `docs/production/missions/FL06/`.

## FL07 — agentic storefront, A2UI 1.0 & AG-UI 1.0.5 streaming (source delivery, 2026-11-27)

Implemented from `206c9aff23b0fa714b583ef18ea62a64e02104cf` (`main`) on `arena/a0dd7ed0-vaargv1`. Includes Task 0 FL06 hardening (`GET /v1/agent/runs/:runId/result` strictly non-mutating + idempotent `POST /v1/agent/runs/:runId/publish`, child specialist provider/model resolved by `HermesBridgeController.registerSubagentStart` with zero Python Gemini fallback, bounded Hatchet catalog continuation auto-dispatch + `continuation_required` status preservation, and out-of-band HMAC-SHA256 `vaarg-confinement@1.1.0` runtime attestation). Pinned official `@ag-ui/core@1.0.5` and `@ag-ui/encoder@1.0.5`. Forward migration `0015_fl07_agentic_surfaces_and_streams.sql` adds store-scoped RLS table `agent_run_stream_events` (`UNIQUE (store_id, run_id, event_seq)`) for `Last-Event-ID` cursor replay and `vaarg.run.v1.resync_required` snapshot recovery, separating transport disconnect from `POST /v1/agent/runs/:runId/cancel`. Delivers deterministic A2UI `1.0` compiler (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`), server+client fail-closed DAG/pointer/XSS/RPC validator, 10 active VAARG React 19 A2UI catalog adapters + 5 typed FL08–FL10 future contracts, 12 constrained same-origin Next.js BFF routes (unbuffered `node:http` SSE relay), persistent `PersonalShopperDrawer`, monotonic `ExperienceContext` synchronization (`vaarg.context.v1.sync`), and controlled `POST /v1/agent/actions` (`UNAVAILABLE_IN_CURRENT_PHASE` for FL08–FL11 mutations). Verification: `pnpm build` (5/5), `pnpm typecheck` (7/7), `pnpm lint` (5/5), and `pnpm test` (7/7, 231 passed) PASS_REAL; live Docker/PostgreSQL/Valkey/Hermes/Hatchet/provider gates NOT_RUN (`GRAPHIFY_BLOCKED`). Not a deployment or commercial certification. See `docs/production/missions/FL07/`.

## FL07 final local consolidation (2026-11-28)

Local main includes the targeted FL07 execution-path corrections from base `9aaafa6f36bb10e290b36c09d0ef27f8e28ad9a9`. Concurrent HTTP publication, durable SSE replay, browser session rotation, anonymous withdrawal, provider holds, catalog generation and atomic abuse admission were tested locally. Hermes inference and delegation remain disabled because the pinned provider and child hooks cannot enforce admission. Live Hermes and Hatchet gates remain pending. FL08 remains gated. See [FL07-FIX-FINAL](missions/FL07-FIX-FINAL/VALIDATION.md).

## FL07 runtime unlock (2026-11-28)

Official Hatchet Lite execution was exercised with its TypeScript SDK, a real worker, PostgreSQL and a synthetic Shopify port. Hermes has a dedicated isolated bridge and receives no provider credentials. Inference and delegation remain fail-closed while the authenticated provider boundary and pre-child budget admission are incomplete. FL08 remains gated. See [FL07-RUNTIME](missions/FL07-RUNTIME/VALIDATION.md).

## FL08 work in progress (2026-11-28)

Draft create/read cart source is connected to the API and BFF with synthetic Shopify and local PostgreSQL tests; line mutations, checkout, UX, agent proposals and full integration remain incomplete. No live Shopify gate passed. See missions/FL08/.

## FL08 recovered-source continuation (2026-11-28) — PARTIAL / not certified

Required recovered source `8cb956b4704e6438000a23ad922b2a0566ae1b48` was fetched, verified and fast-forwarded onto the fixed Arena working branch `arena/a1f689e2-vaargv1`; all 33 recovered paths and previous FL07 corrections remain. Cart create/read/add/update/remove/clear, authoritative refresh and expected-effect reconciliation, constrained API/BFF, official checkout preparation, conventional cart UI, essential ExperienceContext projection and explicit-confirmation commercial proposals are connected. Forward 0026 supports safe same-visitor rotation; keys remain server-only, checkout hosts are operator-authorized per binding, retention reaches existing worker/CLI. Hermes inference and delegation remain disabled.

**Not full FL08 completion:** verified engraving rules/service execution and compatible accessory/bundle mechanisms/configuration are not implemented; actual paths reject ENGRAVING_UNAVAILABLE / COMPATIBILITY_UNKNOWN. A2UI cart summary is active, configurators are explicitly unavailable/UNKNOWN; richer commercial controlled-action/configurator execution and non-English cart dictionaries remain partial. No prices, merchant rules, discounts, orders or external atomicity invented.

Local build/typecheck/lint and synthetic tests pass; PostgreSQL/migration/rotation gates and real Shopify are NOT_RUN on this revision. Graphify command absent, with owner-authorized temporary direct source navigation recorded. See [FL08 tasks](missions/FL08/TASKS.md) and [validation](missions/FL08/VALIDATION.md). No purchases, Docker deployment, CI, FL09 or comprehensive certification performed.

FL08 delivery reference: [cumulative PR #14](https://github.com/tachfineamnay/vaargv1/pull/14), not merged. Code commit `4c0ab1f7608edd28b60ca1a74be1a1d00acc867d` passed forced zero-cache build/typecheck/lint/tests (272 passed, 74 skipped); final follow-up is documentation-only. Partial source gaps and NOT_RUN gates above remain unchanged.

## FL08 final missing features (2026-11-28; source 01e47a1)

Supersedes the missing-source-feature notes above (PR #14 was merged into the required
source). Versioned store-scoped operator verification, paid engraving service attributes,
compatible accessories/independent bundle lines, ledger-backed configured execution,
group reads/update/remove/checkout/UNKNOWN reconciliation, conventional + A2UI explicit
review/confirmation, ToolBroker CONFIGURE proposals with exact persisted quotes and
EN/FR/DE commercial dictionaries are wired. No merchant configuration is shipped or
fabricated. Missing/unverified/expired rules remain unavailable. Hermes remains disabled.
Affected builds/typechecks and changed-path lint pass; 55 focused tests pass. Real merchant fulfillment/Shopify,
PostgreSQL/rotation integration, real browser/a11y and deployment gates remain NOT_RUN.
See [activation gates](missions/FL08/CONFIGURATION.md) and current five FL08 checkpoints.
This is source completion, not real-commerce certification or authorization to purchase.

Final-feature delivery: code `9031c1dbbd59dc226cf6a7e2a4445e29b5466bcc`,
[PR #15](https://github.com/tachfineamnay/vaargv1/pull/15) open against main, not merged.
55 focused tests and affected local build/typecheck/lint pass; activation gates unchanged.

## FL09 customer identity, CDP and persistent memory (2026-11-28; source 680b674) — PARTIAL

Shopify Customer Account OIDC (discovery allowlist, PKCE S256 + state + nonce, local JWKS verification, encrypted server-side tokens, refresh/logout, session rotation), identity binding by (store, Shopify GID) and (store, issuer, sub) only, a least-privilege Admin GraphQL 2026-10 adapter (60-day default, LIMITED_SCOPE unless read_all_orders), a durable raw-body HMAC webhook inbox with dedup and out-of-order reconciliation, the CDP in forward migration 0027 (FORCE RLS, per-currency RFM net of refunds), a deterministic memory engine (precedence, gift/self separation, consent gating, expiry), privacy export/correction/erasure propagation (PG + pgvector + Valkey, tombstones), four Hatchet workflows, the API account/webhook controllers, ToolBroker memory/order caps (Hermes plugin 1.2.0), the web account BFF + EN/FR/DE dictionaries and the A2UI OrderTracking renderer are all wired.

**Partial:** the account UI pages (`/account/*`), the nav link and web account tests are not built yet. **Gates:** local PG = PASS_REAL (FL09 8/8, API 2/2, FL08 8/8); Shopify = SIMULATED; browser and live Hatchet = NOT_RUN; Hermes stays disabled. See [FL09 validation](missions/FL09/VALIDATION.md).

## FL09 final completion (2026-11-28; source 6ed4676) — source COMPLETE / real gates pending

The customer account frontend is wired. Seven `/account/*` pages call all 13 BFF endpoints through the existing SessionProvider and verified server identity, with a localized header link, full EN/FR/DE, and explicit loading, empty, error, NOT_CONFIGURED, LIMITED_SCOPE and REAUTH_REQUIRED states.

- **OAuth callback:** params are stripped before any request, the code is submitted exactly once and never logged, then the rotated cookie triggers Session, Cart and Experience rebinding. Private views remount on session change.
- **Private context:** REAUTH_REQUIRED, expired, revoked, erased and mismatched sessions get none through any path.
- **Durable workflows:**
  - forward migration 0028 adds inbox leases with fencing;
  - a bounded recovery sweep covers due, stranded and never-dispatched webhooks, pending erasures and stranded memory candidates;
  - `order_history_sync` gains a RECOVERY mode, scheduled by the worker through the orchestration port;
  - a merchant-authorized `POST /v1/workflows/order-history-sync` entry point is added.
- **Runtime config:** `.env.example`, least-privilege production Compose and [CONFIGURATION.md](CONFIGURATION.md) are in place. Missing config fails closed.

**Gates:** local PG = PASS_REAL (FL09 10/10, API 3/3, FL08 8/8, FL05 3/3). Affected build, typecheck, lint and tests pass. Shopify = SIMULATED; real browser/a11y and live Hatchet = NOT_RUN; Hermes stays disabled. See [FL09 validation](missions/FL09/VALIDATION.md).

Final-completion delivery: code `ddc4e070fc04dc0a9a98fcc3c833e438b27bf817`, [PR #17](https://github.com/tachfineamnay/vaargv1/pull/17) open against main, not merged.

## FL10 merchant CRM, customer intelligence and support (2026-11-28; source 2866cd7) — source COMPLETE / real gates pending

FL10 delivers the following:
- **Merchant workspace** at `/merchant`, with `customers`, `customers/[id]`, `segments`, `support`, `support/[id]` and `settings`. Owner, marketing and support are separate roles: each role's permissions are limited by the data purposes it may use, enforced by the API guard and re-checked in persistence.
- **Customer 360** built on FL09 CDP projections, with minimum-necessary sections, provenance-only memory, consent gating and gift intent kept separate.
- **Business dashboard.** Each metric has a definition, window, currency and coverage; metrics are strictly per currency and refund-adjusted. Checkout preparation is never counted as a sale, and checkout→sale conversion is NOT_AVAILABLE.
- **Segmentation engine.** Typed bounded rules, immutable revisions, deterministic recomputation via Hatchet, trigger-based invalidation, erasure-safe fencing, a separate eligible marketing audience, and the FL11 `MarketingAudiencePort`.
- **Support/SAV.** Customer and merchant sides, verified-identity order association, idempotent cases, a strict lifecycle, internal notes isolated in their own table, append-only audit, verified merchant policies with automatic human escalation, and retention.
- **Support agent.** ToolBroker capabilities that only read or propose; proposals require customer confirmation. SupportCard A2UI is activated.
- **Privacy.** Erasure now covers CRM, segments and support.
- **Schema.** Forward migration 0029 adds FORCE RLS, composite tenant keys and durable commerce counters.

**Gates:** local PG = PASS_REAL (FL10 persistence 6/6, FL10 API HTTP 3/3 with simulated Valkey, FL09 10/10 + 3/3, FL08 8/8, FL05 3/3). Affected build, typecheck, lint and unit suites pass. Real Shopify data, real browser/a11y and the live Hatchet engine = NOT_RUN; Hermes stays disabled; no campaigns or emails (FL11). See [FL10 validation](missions/FL10/VALIDATION.md).

FL10 delivery: code `6bdc3bd289a2c7255885ed2638d3562ea057c68f`, [PR #18](https://github.com/tachfineamnay/vaargv1/pull/18) open against main, not merged.

## FL11 agentic marketing campaigns (2026-11-28; branch arena/804841d4-vaargv1) — source COMPLETE / PR open

FL11 delivers MKT-02/03/04 and AC-19/20/21/23/29 on the FL10 foundations:
- **Campaign domain (migration 0030).** Store-scoped campaigns with immutable
  revisions, one immutable approval per revision bound to the exact content
  hash + audience policy hash + recipient/cost ceilings + schedule, scheduling,
  cancellation, a recipient delivery ledger (AES-256-GCM addresses, hash-only
  suppression evidence) and audit. Separate merchant permissions
  (read/write/prepare/approve/schedule/cancel/dispatch); support gets none;
  agents can never approve or dispatch; FORCE RLS throughout.
- **Audience.** Segment-revision binding with freshness verification, bounded
  snapshots, eligible counting with explicit exclusions (no opt-in, withdrawn,
  erased, suppressed, no verified email, frequency), current explicit
  `marketing_email` permission, hash-only suppression list; no recipients are
  added after approval.
- **Preparation engine.** Consent-gated minimized recipient features (gift
  intent and aversions kept separate, individual scope requires explicit
  authorization), verified catalog claims only (no discounts/scarcity), clearly
  labeled `synthetic-fixture-v1` engine, `marketing-agent` engine reports
  NOT_CONFIGURED while Hermes is disabled, manual editing fully independent.
- **Campaign Studio.** `/merchant/campaigns`, `/campaigns/new`,
  `/campaigns/[id]` with brief editor, content editor, variations, sanitized
  React Email preview (responsive HTML + plain text), eligibility/exclusions,
  approval, scheduling, cancellation, bounded test send and delivery metrics;
  EN/FR/DE; functional, not final design.
- **EmailPort.** Modes DISABLED (default) / SIMULATED / TEST_ALLOWLIST / LIVE
  (operator + verified sender domain), provider message ids, idempotency keys,
  bounded timeouts, structured errors, Svix webhook verification on raw bytes
  with replay tolerance, minimized events persisted before ACK, dedup and
  forward-only reconciliation; hard bounces and complaints suppress store-wide.
- **Durable dispatch.** Hatchet workflows above FL09 patterns: scheduled
  dispatch + recovery passes from the existing worker scheduler, atomic
  admission re-checking approval, approver role, consent (durable
  synchronization boundary), suppression, frequency, ceilings and claims gate;
  leases + fencing; send-window defers (never suppresses); uncertain outcomes
  never blind-retried — UNKNOWN resolves only with provider evidence or one
  idempotent same-key resend inside the retention window.
- **Unsubscribe + privacy.** Login-free one-click unsubscribe (GET renders the
  form only), double opt-in, consent-withdrawal trigger suppresses pending
  sends and wipes individual drafts, erasure propagates into the campaign
  ledger (removal + ciphertext redaction) while retaining minimal suppression/
  audit evidence.

**Gates:** local PG = PASS_REAL (FL11 15/15, FL10 6/6, FL09 10/10); tsc and
eslint clean on shared/persistence/api/worker/web. Real provider sends, live
Svix webhooks and a live Hatchet engine run = NOT_RUN/SKIPPED (no real emails,
no paid APIs). Hermes stays disabled. See [FL11 validation](missions/FL11/VALIDATION.md).

## STABILIZATION — en cours (2026-11-29)

Base `8b723c93dbe1ff9ad00e4aef67f3600439c8785a`. Corrections locales de sécurité et de fiabilité livrées en cours de validation : consentement et reprise marketing, isolation des hôtes, chiffrement des destinataires, configuration Compose et états d'erreur. Tests PostgreSQL et Valkey locaux avec données synthétiques ; fournisseurs réels, checkout, email, Hermes et déploiement non certifiés. L'inscription newsletter publique reste indisponible jusqu'à une livraison de confirmation contrôlée côté serveur. L'audit global, les parcours navigateur complets et les gates AC-01–AC-30 restent incomplets : NO_GO V1 complète. Voir `missions/STABILIZATION/` pour preuves et prochaine action exacte. Aucun déploiement autorisé par ce statut.
