# FL09 Mission — Customer identity, CDP and persistent memory

Source SHA: 680b67407f41d666ad7495b686e02390b3c166de (main; PR #14 and #15 merged), verified HEAD at entry.
Branch: arena/84517ca0-vaargv1 (fixed by platform).
PRD SHA-256: 7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596 (unchanged).
Roadmap: P07 (Compte client et mémoire persistante).

## Frozen scope

PRD SH-07, SH-08, MEM-01, MEM-02, MEM-03 and foundations for AC-12/14/15/16/17/23/24:

1. Shopify Customer Account OAuth 2.0 / OIDC (discovery, Authorization Code + PKCE S256,
   state, nonce, id_token signature/claims, encrypted server-side tokens, refresh, expiry,
   logout, HttpOnly cookie, session fixation prevention via rotation, store/issuer/subject
   binding, authorized profile/addresses/orders).
2. Minimal typed Shopify Admin GraphQL adapter (verified version 2026-10), least-privilege
   scopes, orders/items/transactions/cancellation/refunds/returns, exact decimal money,
   historical sync with 60-day default coverage, visible coverage/freshness/cursors/errors.
3. Durable Shopify webhook pipeline reusing webhook_inbox: raw-body HMAC, constant-time
   compare, shop identity, strict payload, inbox before ACK, dedup, Hatchet processing,
   bounded retries, replay safety, out-of-order reconciliation, redacted evidence.
4. CDP schema (forward migration 0027+ only): profiles, purchases/items, refunds, preferences,
   memory + evidence, timeline, metrics, coverage/sync status; FORCE RLS; vaarg_app grants.
5. Persistent memory engine with provenance/subject/polarity/confidence/evidence/expiry/
   purpose/version; deterministic Hatchet consolidation; pgvector derived; Valkey cache.
6. Returning-customer ExperienceContext connection within effective consent.
7. Conventional account UX (EN/FR/DE) + OrderTracking A2UI through verified authorization;
   SupportCard contract prepared only.
8. Privacy rights: purpose permissions, withdrawal, correction, deletion, export, durable
   erasure propagation (PG/pgvector/Valkey), privacy webhooks, tombstones against restore.
9. Focused validation with synthetic Shopify HTTP transport and real local PostgreSQL when
   available.

## Out of scope / constraints

No paid APIs, external CI, Docker/Coolify deployment, real customer data, real purchases,
destructive Shopify mutations, Hermes inference/delegation unlock, FL10 dashboard, FL11
campaigns, final design, comprehensive certification or historical migration edits.
Simulated provider evidence is never labelled PASS_REAL.

## FL09 final completion (2026-11-28)

Source SHA: 6ed467687d213c5bf2468fc53f99dd3a918ae0ef (main; PR #16 merged). Branch: arena/ec9a4798-vaargv1.
PRD SHA-256 unchanged (7e49d941…f8596). Finish the existing implementation only, without rebuilding
the OIDC, CDP, memory, privacy, PostgreSQL or FL08 foundations:
customer account frontend (7 pages connected to the 13 BFF routes, EN/FR/DE, all degraded
states), OAuth callback/session lifecycle (duplicate prevention, history scrubbing, rotated
cookie, provider refresh, private-state reset), runtime configuration (.env.example, prod
Compose, operator docs, fail-closed), durable workflow completion (operator order-history
entry point, bounded scheduled recovery, inbox leases/fencing, resumable dispatch/erasure),
focused validation. No real Shopify, paid APIs, CI, deployment, Hermes unlock or FL10.
