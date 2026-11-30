# VAARG V1

Adaptive commerce storefront with Shopify, customer memory, CRM, support and marketing.

## Run locally

Use Node and pnpm versions in package.json; configure .env from .env.example.

```sh
pnpm install --frozen-lockfile
pnpm db:up
pnpm dev
```

Run relevant workspace tests, build, lint or typecheck as needed. Optional full source check: `pnpm certify`. Running services: `pnpm smoke`.

## Useful references

- [Agent instructions](AGENTS.md)
- [Product requirements](docs/product/PRD.md) and [design](docs/product/DESIGN.md)
- [Current priorities](docs/production/ROADMAP.md) and [status](docs/production/STATUS.md)
- [Deploy](deploy/README.md), [configuration](docs/production/CONFIGURATION.md), [commerce configuration](docs/production/COMMERCE_CONFIGURATION.md), [email](docs/production/MARKETING_EMAIL_OPS.md)
- [Release checks](docs/production/CERTIFICATION.md), [security](SECURITY.md)

Historical missions and reports are available in [Git history](https://github.com/tachfineamnay/vaargv1/tree/8584263d85d07e743db6e36150e35756cdf7f9b9/docs/production), not in the active development tree.
