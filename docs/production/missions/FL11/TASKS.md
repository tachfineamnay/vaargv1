# FL11 Tasks

Legend: TODO / IN_PROGRESS / IMPLEMENTED / VERIFIED (only with executed evidence) / BLOCKED.

## Phase A — checkpoints and contracts
- [x] A1 Verify base revision, PRD hash, mission files created. (IMPLEMENTED)
- [x] A2 Graphify check → GRAPHIFY_BLOCKED (command absent in sandbox); owner-authorized
      direct source navigation (recorded in FL08/FL10). Recorded again in PROGRESS. (IMPLEMENTED)
- [x] A3 Shared marketing contracts `packages/shared/src/marketing.ts` (campaign, revision,
      approval, audience snapshot, recipients, dispatch states, email content, preview,
      unsubscribe, provider events, EmailPort, DraftGenerationPort). (IMPLEMENTED)
- [x] A4 FL11 permissions in `application.ts` (campaigns:read/write/prepare/approve/
      schedule/cancel/dispatch) + purposes + role map (support: none). (IMPLEMENTED)
- [x] A5 Workflow contracts: implement `vaarg.marketing.campaign_preparation` and
      `vaarg.marketing.campaign_dispatch` input/output schemas + registry metadata
      (`implementedIn: FL11`). (IMPLEMENTED)

## Phase B — persistence (forward migration 0030)
- [x] B1 Migration `0030_fl11_marketing_campaigns.sql`: campaigns, campaign_revisions,
      campaign_approvals, campaign_recipients, campaign_suppressions,
      unsubscribe_tokens, email_provider_events, dispatch leases, FORCE RLS,
      vaarg_app grants, consent-synchronization triggers, erasure propagation hooks. (IMPLEMENTED)
- [x] B2 `packages/persistence/src/marketing/campaigns.ts`: CRUD, immutable revisions,
      approval (bound + optimistic), scheduling, cancellation, ledger, metrics, audit. (IMPLEMENTED)
- [x] B3 `packages/persistence/src/marketing/audience.ts`: bounded snapshot from
      MarketingAudiencePort, eligibility + exclusions (permission/withdrawn/erased/
      suppression/no verified email/frequency), snapshot persistence, freshness gates. (IMPLEMENTED)
- [x] B4 `packages/persistence/src/marketing/dispatch.ts`: logical send ops, unique per
      (store, revision, recipient), atomic admission with full revalidation + consent
      boundary, leases + fencing, state machine, UNKNOWN/reconciliation, recovery sweep. (IMPLEMENTED)
- [x] B5 `packages/persistence/src/marketing/email.ts`: EmailPort types + config +
      modes (DISABLED default), Resend adapter (verified contracts: Idempotency-Key,
      GET /emails/:id), simulated + test-allowlist wrappers, bounded timeouts,
      structured errors. (IMPLEMENTED)
- [x] B6 `packages/persistence/src/marketing/unsubscribe.ts`: opaque scoped token
      issuance/verification, atomic permission+suppression update, one-click semantics. (IMPLEMENTED)
- [x] B7 `packages/persistence/src/marketing/events.ts`: provider webhook ingestion
      (minimized persistence before ACK), dedup, out-of-order reconciliation,
      hard-bounce/complaint blocking. (IMPLEMENTED)
- [x] B8 `packages/persistence/src/marketing/draft-engine.ts`: DraftGenerationPort +
      deterministic labeled synthetic generator + NOT_CONFIGURED Hermes-backed adapter. (IMPLEMENTED)
- [x] B9 `packages/persistence/src/marketing/prepare.ts`: preparation orchestration
      (audience snapshot → profile features → draft variations → revision persist). (IMPLEMENTED)
- [x] B10 `packages/persistence/src/marketing/email-render.tsx`: React Email renderer
      (responsive HTML + text alternative) + sanitization (no scripts, URL allowlist,
      no unverified claims). (IMPLEMENTED)
- [x] B11 Erasure propagation extension in `customer/privacy.ts` + marketing hooks. (IMPLEMENTED)
- [x] B12 Export marketing API from persistence index. (IMPLEMENTED)

## Phase C — worker
- [x] C1 `runCampaignPreparationWorkflowHandler` + registration (`vaarg.marketing.campaign_preparation`). (IMPLEMENTED)
- [x] C2 `runCampaignDispatchWorkflowHandler` + registration (`vaarg.marketing.campaign_dispatch`)
      with bounded batches, budgets, rate limits, cancellation, lease recovery mode. (IMPLEMENTED)
- [x] C3 Scheduler extension: due scheduled campaigns + recovery passes per bucket,
      wired via `marketingPool` in the worker host. (IMPLEMENTED)

## Phase D — API
- [x] D1 `apps/api/src/marketing/campaign.controller.ts` (list/create/read/patch/prepare/
      revisions/audience/approve/schedule/cancel/dispatch/test-send/preview/metrics). (IMPLEMENTED)
- [x] D2 Public unsubscribe controller (GET form, POST one-click) + rate limiting. (IMPLEMENTED)
- [x] D3 Provider webhook controller: raw-body Svix verification before ACK. (IMPLEMENTED)
- [x] D4 Module wiring in `app.module.ts`. (IMPLEMENTED)

## Phase E — web merchant studio
- [x] E1 BFF allowlist extension (`merchant-bff.ts`) + marketing client + i18n EN/FR/DE. (IMPLEMENTED)
- [x] E2 `/merchant/campaigns` (list + statuses + create entry). (IMPLEMENTED)
- [x] E3 `/merchant/campaigns/new` (objective, brief, segment, products, language/market, policy). (IMPLEMENTED)
- [x] E4 `/merchant/campaigns/[id]` studio: content editor, variations, preview, sample
      recipient, audience eligibility/exclusions, cost estimate, approval, schedule,
      cancel, test-send, metrics. (IMPLEMENTED)

## Phase F — config, docs, tests
- [x] F1 Env contracts + `.env.example` + Compose wiring (api + worker, server-only). (IMPLEMENTED)
- [x] F2 Operator documentation: sender domain verification, SPF/DKIM/DMARC, webhook
      registration, quotas, activation gates (`docs/production/MARKETING_EMAIL_OPS.md`). (IMPLEMENTED)
- [ ] F3 Shared unit tests: draft variation distinctness (AC-19), gift/aversion handling,
      content sanitization. (PARTIAL — covered inside the PG gate instead: distinct
      BASELINE/PROFILE/INDIVIDUAL subjects + gift/aversion profiles asserted in
      `fl11-marketing.pg.test.ts`; no separate shared unit file yet.)
- [x] F4 Persistence PG tests `fl11-marketing.pg.test.ts` (real local PG 16.2 + pgvector):
      cross-store isolation, role isolation, approval immutability, stale segment
      rejection, opt-in missing/withdrawn, suppression, concurrent withdrawal vs
      dispatch admission, duplicate dispatch prevention, lease fencing/worker restart,
      ambiguous provider outcomes, webhook auth+replay, one-click unsubscribe,
      campaign cancellation, erasure propagation, disabled/test modes. (IMPLEMENTED, PASS_REAL)
- [ ] F5 API-focused tests: webhook controller verification + unsubscribe semantics
      (synthetic transport, real PG). (TODO — the crypto/replay/one-click semantics
      are covered at persistence level PASS_REAL; the HTTP controllers are
      typechecked and linted but not exercised by an HTTP test yet.)
- [x] F6 Repo builds/typecheck/lint + affected tests run and recorded. (IMPLEMENTED —
      shared/persistence/api/worker/web tsc clean; eslint clean on all five
      packages; FL11 PG gate 15/15, FL10 6/6, FL09 10/10 PASS_REAL.)
