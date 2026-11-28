# FL09 Tasks

Status describes source implementation; real Shopify gates remain separate.

0. DONE — Entry: HEAD/branch/PRD hash verified; Graphify 0.9.112 installed in isolated venv, code-only extraction OK; pnpm frozen install + baseline build OK; local PostgreSQL 18.4 + locally compiled pgvector 0.8.1 started (non-Docker); baseline FL08 PG suite 8/8.
1. DONE — Shared contracts: customer account, CDP, memory, privacy, webhook, workflows (deps: 0).
2. DONE — Migration 0027: CDP/memory/identity/oauth/webhook/privacy tables, FORCE RLS, grants (deps: 1).
3. DONE — Persistence: OIDC client (discovery, PKCE, JWT verification), token cipher, customer-account GraphQL adapter (deps: 1).
4. DONE — Persistence: Admin GraphQL adapter + order projection + historical sync coverage (deps: 2).
5. DONE — Persistence: webhook verification/inbox/processing/reconciliation (deps: 2,4).
6. DONE — Persistence: memory engine (candidates, deterministic consolidation, precedence rules, summary, cache, vector derivation) (deps: 2).
7. DONE — Persistence: privacy rights (permissions, export, correction, deletion, erasure propagation, tombstones) (deps: 2,6).
8. DONE — Worker: Hatchet workflows webhook_reconciliation, order_history_sync, memory.consolidation, privacy.deletion_propagation (deps: 4-7).
9. DONE — API: CustomerAccount module (login/callback/logout/me/orders/addresses/preferences/memory/privacy), webhook controller (raw body), ExperienceContext + ToolBroker integration (deps: 3-7).
10. DONE (completed by 17) — Web: account BFF (`lib/account-bff.ts` + 13 `app/api/account/*` routes, same-origin mutations, Zod bodies, no browser-supplied identity), EN/FR/DE account dictionaries and A2UI OrderTracking renderer DONE. Missing: `app/account/*` UI pages (overview, `/account/callback`, orders, order detail, addresses, preferences/privacy), nav link, web account tests (deps: 9).
11. DONE — Focused tests (synthetic transport + real local PG) and repo-wide build/typecheck/lint/test (deps: all).
12. DONE — Checkpoints, STATUS, commit, push, PR (deps: 11).

## FL09 final completion (source 6ed4676)

13. DONE — Entry: HEAD 6ed4676 verified; Graphify 0.9.112 reinstalled (isolated venv), code-only extract exit 0; pnpm frozen install OK; local PG 18.4 + pgvector rebuild started.
14. DONE — Privacy hardening: ExperienceContext memory only for an ACTIVE verified account session (REAUTH_REQUIRED/revoked/erased → none) (deps: 13).
15. DONE — Durable workflows: forward migration 0028 inbox lease + fencing, expired-lease recovery, bounded recovery sweep (due webhooks, stranded processing, pending erasures, stranded memory candidates), order_history_sync RECOVERY/FULL mode, worker recovery scheduler via orchestration port, merchant-authorized order-history entry point (deps: 13).
16. DONE — Shared/API contracts for account responses (callback, memory mutation, personalization, privacy list) (deps: 13).
17. DONE — Web account frontend: account client, 7 pages, callback lifecycle, nav.account, EN/FR/DE, degraded states (deps: 16).
18. DONE — Runtime configuration: .env.example, docker-compose.prod.yml least-privilege injection, operator CONFIGURATION.md (deps: 15).
19. DONE — Focused validation (web flow tests, PG lease/recovery/route-authorization tests) + affected build/typecheck/lint (deps: 14-18).
20. DONE (commit/push/PR; not merged) — Checkpoints, STATUS, commit, push, PR (deps: 19).
