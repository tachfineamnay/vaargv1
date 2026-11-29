# VAARG V1 — Industrial Adaptive Commerce

Adaptive international Shopify storefront with agentic experience, customer memory, CRM, support and marketing. Shopify remains the commerce authority.

**Current phase:** FL01–FL11 integrated in source; stabilization ongoing. Production NO_GO. See [current status](docs/production/STATUS.md).

## Work

- [AGENTS.md](AGENTS.md): single concise execution policy.
- [PRD](docs/product/PRD.md): requirements and acceptance criteria.
- [Roadmap](docs/production/ROADMAP.md): product missions.
- [Configuration](docs/production/CONFIGURATION.md) and [deployment](deploy/README.md).
- [Certification](docs/production/CERTIFICATION.md) and [security](SECURITY.md).

## Local commands

Use the pinned pnpm version and supported Node runtime.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm certify
```

For targeted work use `pnpm --filter @vaarg/api test` or the relevant workspace. If Turbo is unavailable, direct workspace commands work without it (build dependencies first): `pnpm -r --workspace-concurrency=1 run build`. The portable certification runner does not require Bash, WSL or Turbo. Source checks do not certify live provider integrations.

Public repository: no real secrets or customer data. No hosted CI or unapproved external effects.
