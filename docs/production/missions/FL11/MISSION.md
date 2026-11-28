# FL11 Mission — Agentic marketing and customer retention (roadmap P09)

- Source SHA: `5b542a5a769ab88ae986a716754dfbdb19a39a40` (main, PR #18 merged). Branch `arena/804841d4-vaargv1`.
- PRD SHA-256: `7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596` (unchanged).
- Scope: MKT-02, MKT-03, MKT-04 (campaign part) and AC-19, AC-20, AC-21, AC-23, AC-29.
- Preserve FL01–FL10. Forward migration `0030_*` only. No historical migration edits.

## Frozen scope

1. **Campaign domain + permissions.** Store-scoped campaigns: objective/brief, audience
   (segment binding), product references, language/market, frequency + scheduling policy,
   draft content + variations, immutable revisions, human approval bound to the exact
   revision/content/audience-policy/max-recipients/cost-ceiling/schedule, scheduled
   execution, cancellation, recipient delivery ledger, operational metrics, audit.
   Merchant permissions: `campaigns:read|write|prepare|approve|schedule|cancel|dispatch`.
   Support operators have NO marketing execution access. Agents never approve or dispatch.
   Editing approved content requires a new revision + new approval.
2. **Audience and recipients.** Reuse `MarketingAudiencePort` (FL10). Segment revision
   binding, membership freshness verification, bounded audience snapshot, eligible count,
   exclusion reasons, current explicit `marketing_email` permission, suppression list,
   active non-erased customers, verified usable email. Least-privilege verified email
   ingestion; never invent emails; never derive marketing permission from purchase/login/
   personalization consent; independent newsletter opt-in + withdrawal. No new recipients
   silently added after approval; recipients revalidated before dispatch.
3. **Marketing agent + preparation engine.** Marketing Specialist activated through
   controlled contracts only. Preparation inputs: approved brief, authorized segment data,
   verified catalog products, purchase history, consent-gated preferences, explicit
   aversions, language/market, gift intent separation. Variations per segment and (when
   authorized) per individual; two materially different profiles produce meaningfully
   different drafts. No private conversation disclosure, no sensitive inference, no
   fabricated products/prices/discounts/scarcity/compatibility. Provider-independent
   draft-generation port; deterministic synthetic fixtures clearly labeled for dev/tests;
   missing authorized AI runtime → `NOT_CONFIGURED`/`UNAVAILABLE`. Manual editing works
   independently from AI. Hermes inference/delegation stay disabled; no paid model calls.
4. **Campaign Studio.** `/merchant/campaigns`, `/merchant/campaigns/new`,
   `/merchant/campaigns/[id]` with list/statuses, brief editor, segment + verified product
   selection, subject/content editor, segment + individual variations, email preview,
   sample recipient preview, audience eligibility/exclusions, estimated cost + recipients,
   human approval, scheduling/cancellation, test-send configuration, delivery metrics.
   React Email structured rendering; responsive HTML + plain-text alternatives; sanitized
   content; no scripts, unverified commercial claims or unsafe URLs. EN/FR/DE; existing
   BFF conventions; no final visual design.
5. **EmailPort + Resend adapter.** Provider-independent port. Resend candidate adapter on
   verified official API contracts (POST /emails with `Idempotency-Key`, GET /emails/:id,
   Svix-signed webhooks). Modes `DISABLED` (default) / `SIMULATED` / `TEST_ALLOWLIST` /
   `LIVE`; LIVE requires deliberate operator enablement + approved sender domain.
   TEST_ALLOWLIST never sends outside configured test addresses. No real email calls in
   this mission. Marketing email separate from transactional Shopify communications. No
   open/click tracking by default.
6. **Durable dispatch + recovery.** Hatchet `vaarg.marketing.campaign_preparation` and
   `vaarg.marketing.campaign_dispatch` activated: scheduled dispatch, bounded batches,
   concurrency, rate limits, budgets, cancellation, recovery. Logical send op persisted
   before external dispatch; unique logical dispatch per (store, campaign revision,
   recipient); durable leases + fencing. States PENDING/EXECUTING/ACCEPTED/DELIVERED/
   SUPPRESSED/FAILED/UNKNOWN/RECONCILIATION_REQUIRED. Atomic pre-dispatch revalidation
   (approved revision, cancellation, merchant authorization, eligibility, opt-in,
   suppression, frequency, verified recipient, current product claims, cost/recipient
   ceilings) with a durable consent-synchronization boundary. Accepted email cannot be
   recalled (documented). No blind retry on uncertainty; reconcile with provider evidence;
   UNKNOWN blocked when evidence insufficient. Connected to worker lifecycle/scheduler.
7. **Unsubscribe + delivery events.** Public unsubscribe without login; opaque scoped
   tokens; RFC 8058 one-click headers + authenticated POST semantics; GET by link scanner
   never unsubscribes; atomic permission + suppression update. Authenticated provider
   webhooks (accepted/sent, delivered, bounced, complained, failed) with raw-body Svix
   verification; minimized durable events persisted before ACK; dedup + out-of-order
   reconciliation; hard bounces/complaints block subsequent sends. No revenue attribution.
8. **Privacy/security.** FL09/FL10 erasure + correction propagation into campaigns and
   recipient ledgers: erased recipients removed from pending sends, personalized drafts
   invalidated on withdrawal, recipient content/addresses redacted, stale workflow
   resurrection prevented, minimal lawful suppression + audit evidence preserved, current
   consent rechecked even for approved campaigns. Provider secrets server-only; no raw
   private memory in prompts/logs/email metadata. Hermes capability attestation updated
   consistently. Agents never obtain unrestricted recipient lists or sending capabilities.
9. **Config + verification.** Server-only env contracts, Compose wiring, operator docs
   (sender-domain verification, SPF/DKIM/DMARC, webhook registration, quotas, activation
   gates). Focused tests listed in TASKS on real local PostgreSQL 18.4 + pgvector with
   synthetic email/AI/Shopify providers. Builds, typecheck, lint, focused tests run.

## Out of scope / constraints

No paid APIs, no actual email sends, no real customer data, no external CI, no deployment,
no Hermes unlock, no final design, no historical migration changes, no disconnected
placeholders presented as complete features, no unrelated refactoring.

## Acceptance mapping

- AC-19: two profiles/segments produce distinct drafts with real (catalog-verified)
  products — shared draft-variation tests + PG preview evidence.
- AC-20: no marketing email without opt-in, after withdrawal, or for suppressed/
  unsubscribed recipients; functional login-free unsubscribe — PG concurrency tests.
- AC-21: approved campaign sent exactly once per (revision, recipient); provider
  ambiguity reconciled without double send — PG dispatch tests with synthetic port.
- AC-23: erasure/correction reach campaign drafts, recipient ledger, pending sends and
  suppression evidence — PG propagation tests.
- AC-29: no secrets/superfluous PII in logs/artifacts; controlled dependencies — code
  review + redaction tests.
