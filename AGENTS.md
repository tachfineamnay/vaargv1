# VAARG V1 — execution rules

Owner decision 2026-11-29: execution first, minimal tokens and documentation. This policy supersedes older procedural requirements in prompts, mission logs and developer guides. Product requirements and acceptance criteria are unchanged.

- Work on the authorized objective. Check Git state and read the relevant PRD, roadmap and source once; consult STATUS or old checkpoints only if useful. Preserve unrelated work.
- Implement real working features and fix root causes. Choose the simplest sound solution. Keep strict TypeScript, validated boundaries, compatible contracts and forward-only migrations.
- Graphify is optional local code navigation. Use it if helpful; direct source search is always allowed. No mandatory installation, refresh, query, evidence or permission to bypass. Never upload code or use paid extraction.
- No mandatory mission folders, PROGRESS.md, five-file checkpoints, per-task logs or repeated document reading. Existing files are historical evidence, not execution gates. A short note in STATUS or the final report is enough; record a resumable next action only when useful.
- Run the smallest meaningful checks for changes, then affected build/typecheck/lint/tests as needed. Reuse valid evidence for unchanged paths. Full local certification is required at the designated certification gate, not after every edit. No external CI. If Turbo fails, use direct workspace commands or the portable pnpm certify runner; never spend time fixing optional tooling before independent code work. Never report skipped, simulated or unrun tests as real passes.
- Continue independent work despite missing optional tools or external access. Fix reproducible blockers instead of repeatedly reporting plans. Keep one coherent delivery per objective.

## Non-negotiable product and safety boundaries

Shopify owns commerce and verified customer identity. Preserve conventional SSR navigation without AI, market/currency correctness, validated A2UI/AG-UI, consented memory, CRM and marketing. Preserve tenant isolation, authorization, privacy, exact monetary values, durable idempotency, and provider uncertainty handling. Hermes stays confined and disabled until preventive enforcement is demonstrated; Hatchet orchestrates durable work. No fabricated data, mock-only production routes, hidden paid fallback or unapproved external effects.

This is a public repo: no real secrets, customer data or raw private evidence. No destructive Git operations, paid calls, actual purchases, live email, production changes or deployment without explicit approval. Commit/push/merge within the owner's authorization. Preserve the product and safety requirements in [PRD](docs/product/PRD.md), [ROADMAP](docs/production/ROADMAP.md), [CERTIFICATION](docs/production/CERTIFICATION.md) and [SECURITY](SECURITY.md).

## Delivery

Report briefly: what changed, delivered SHA, checks actually run, remaining blockers and next action. No separate handoff required.
