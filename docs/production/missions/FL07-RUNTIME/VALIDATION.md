# Validation

Base `1766dae83c88c92bbbd99026992a2f01610b77a1`. Windows, local Docker Engine 29.8.1 and PostgreSQL 18. Hatchet Lite `v0.114.2` and official SDK `1.49.1`.

| Command or harness | Exit | Scope |
| --- | --- | --- |
| Graphify 0.9.26 baseline query and `graphify update .` | 0 | Local AST extraction. The focused queries identified the Hermes and Hatchet call paths. |
| `docker compose -f docker-compose.prod.yml --profile hermes config --format json` with synthetic env | 0 | Hermes has one internal bridge with isolated IPv4 and IPv6 gateway modes and no Gemini or DeepSeek API key variables. |
| Isolated Docker TCP probe | 0 | A permitted HTTP peer was reachable. A synthetic upstream on the disjoint bridge was unreachable by address. |
| `docker build --tag vaarg-fl07-runtime-hermes:8fc0374 --file deploy/hermes/Dockerfile .` | 0 | Built from commit `8fc0374447313e276f6b9a2764bfc750190c966a`. Image index `sha256:1c9cace254cf0c0a02cd377159956400e8640de2fcaa2a4258ed7d619ffbc3a6`. |
| Pinned Hermes gateway `GET /health` | 0 | The actual gateway booted in the isolated container with Python 3.14.10 and returned HTTP 200. Source identity comes from the pinned build because the health endpoint reports an unknown version for the archive install. |
| Pinned Hermes HTTP run and SSE probe | 0 | Missing API key was rejected. The authenticated lab run completed with the runtime's inference veto, which appeared in the final record and the terminal SSE event. The synthetic upstream's inference counter remained zero. This is negative synthetic-provider evidence. |
| `deploy/hermes/test-locked-runtime.py` inside the pinned Docker image | 0 | Real gateway authentication, turn veto, terminal-tool veto and agent-loop delegation veto. The disjoint upstream was unreachable, and the reachable synthetic upstream recorded zero inference calls. No authorized provider forwarding was tested. |
| `pnpm --filter @vaarg/persistence typecheck` and `pnpm --filter @vaarg/worker typecheck` | 0 | Affected workspace contracts. |
| `pnpm --filter @vaarg/worker exec vitest run test/hatchet-workflows.test.ts` | 0 | Four offline workflow regressions. |
| `pnpm --filter @vaarg/worker exec vitest run test/hatchet-runtime.pg.test.ts` | 0 | Five focused checks in the local lab. The Hatchet engine, worker and persistence layers are real. Shopify responses come from a synthetic CommercePort. |
| Expanded Hatchet checks and revised targeted restart case | 1 then 0 | Expanded suite passed endpoint configuration, lost acknowledgement, retry and generation race, cancellation and expiry. The combined queued-before-engine-restart case timed out. Its revised targeted test confirmed completed-run persistence after engine restart and queued work after worker restart. |

The real Hatchet campaign reproduced the REST/gRPC mix-up and catalog completion SQL error before the fixes. The first lab wiring advertised a gRPC port that was unreachable from the Hatchet REST process. Matching its internal listener and loopback published ports resolved cancellation.

The first pinned Hermes build used Python 3.12 and skipped core runtime dependencies. Python 3.14 with pip then failed to resolve the known upstream Pillow override. The Dockerfile uses the pinned upstream uv version with its declared overrides and the API server's aiohttp requirement.

The runtime selected SQLite's rollback journal after detecting the base image's older SQLite. PostgreSQL remains the VAARG workflow and budget authority.
