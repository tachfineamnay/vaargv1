# Validation

Base `9aaafa6f36bb10e290b36c09d0ef27f8e28ad9a9`. Windows, Node 24.21.0, pnpm 10.15.0, local Docker PostgreSQL 18 with pgvector and Valkey 8.

| Command or harness | Exit | Result |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | Workspace restored. The session regression adds pinned jsdom as a development dependency. |
| `graphify extract . --code-only` and final `graphify update .` | 0 | Graphify 0.9.26. Final graph had 3,476 nodes and 6,844 edges. The focused query found publication, session isolation, admission, stream paging and consent. |
| `pnpm build --concurrency=2` | 0 | 5 tasks passed. |
| `pnpm typecheck --concurrency=2` | 0 | 7 tasks passed. |
| `pnpm lint --concurrency=2` | 0 | 5 tasks passed. |
| `pnpm test --concurrency=2` | 0 | 239 passed, 62 environment-gated skips. Dedicated FL07 gates reran the relevant PostgreSQL cases separately. |
| `pnpm --filter @vaarg/api exec vitest run --maxWorkers=1 test/publication.pg.test.ts test/agentic-fl07.test.ts test/intelligence-fl06.test.ts test/abuse-limit.test.ts` | 0 | 14 passed with dedicated PostgreSQL and Valkey URLs. Loopback HTTP verified six concurrent requests, session-scoped replay, 451 ordered SSE events and terminal recovery. |
| `pnpm --filter @vaarg/persistence exec vitest run --maxWorkers=2 test/integration/fl07-fix.test.ts test/integration/fl07-streams.test.ts test/embeddings-gemini.test.ts test/intelligence-fl07.test.ts test/intelligence-fl06.test.ts` | 0 | 28 passed, including 11 real restricted-role PostgreSQL cases. |
| `pnpm --filter @vaarg/worker exec vitest run --maxWorkers=2 test/hatchet-workflows.test.ts` | 0 | 4 passed with offline workflow fixtures. |
| `pnpm --filter @vaarg/web exec vitest run --maxWorkers=2 test/personal-shopper-session.test.tsx test/fl07-agentic-storefront.test.tsx` | 0 | 4 passed. The new React test reproduced the A-to-B private-state leak before the fix. |
| Isolated migration runner harness | 0 | Fresh database applied all 21 migrations and reapplied zero. A separate database applied 18 migrations through 0017, then upgraded through 0018, 0019 and 0020. |

The real gates use restricted PostgreSQL app roles and synthetic data. The loopback HTTP gate also exercised real Valkey. Live Hermes execution, the live Hatchet service and paid Gemini or DeepSeek requests were NOT_RUN.
