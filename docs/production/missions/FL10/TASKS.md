# FL10 Tasks

0. DONE — Environment: install, Graphify code-only graph (graphify 0.9.112), local PG 18.4 + pgvector 0.8.1 rebuilt.
1. DONE — Shared contracts: permissions/roles, CRM DTOs, metrics, segment AST, support, policies, audience port (deps 0).
2. DONE — Migration 0029: notes, segments (definitions/revisions/memberships/evaluations), support (cases/messages/internal notes/events/counters), merchant policies; FORCE RLS, composite FKs, triggers for segment invalidation (deps 1).
3. DONE — Persistence services: merchant access/audit, CRM directory + 360, notes, metrics, segments engine + audience, support cases, policies, privacy propagation + retention (deps 2).
4. DONE — PG integration tests for persistence (deps 3).
5. DONE — API: merchant guard/permissions on all routes; CRM, metrics, segments, support, settings controllers; customer support routes (deps 3).
6. DONE — ToolBroker support capabilities + support proposal confirmation + SupportCard A2UI (deps 3).
7. DONE — Worker: segment recompute workflow + scheduled sweep + support retention (deps 3).
8. DONE — Web: merchant BFF + workspace pages; customer support pages; EN/FR/DE (deps 5).
9. DONE — Tests (API negative authorization, web flows, worker) + affected build/typecheck/lint (deps 5-8).
10. DONE (commit/push/PR; not merged) — Checkpoints, STATUS, commit, push, PR (deps 9).
