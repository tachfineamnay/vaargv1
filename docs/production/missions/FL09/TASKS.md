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
10. PARTIAL — Web: account BFF (`lib/account-bff.ts` + 13 `app/api/account/*` routes, same-origin mutations, Zod bodies, no browser-supplied identity), EN/FR/DE account dictionaries and A2UI OrderTracking renderer DONE. Missing: `app/account/*` UI pages (overview, `/account/callback`, orders, order detail, addresses, preferences/privacy), nav link, web account tests (deps: 9).
11. DONE — Focused tests (synthetic transport + real local PG) and repo-wide build/typecheck/lint/test (deps: all).
12. DONE — Checkpoints, STATUS, commit, push, PR (deps: 11).
