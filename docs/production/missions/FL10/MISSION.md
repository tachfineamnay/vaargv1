# FL10 — Merchant CRM, customer intelligence and support (roadmap P08)

- Source: `main` @ `2866cd7499feb05d454beebe0df44458720e9d4c` (PR #16, #17 merged). Branch `arena/3b4572a5-vaargv1`.
- PRD sha256 `7e49d94144b4fd24b8968652664c354d5d8949946d9d9773c8314cbb630f8596`.
- Scope: UX-06, MKT-01, MKT-04 (support part), PRD §6 Support agent; AC-18/22/23/24.
- Preserve FL01–FL09; forward migrations after 0028 only.
- Out of scope: campaigns/email sending (FL11), Hermes unlock, refunds/cancellations or any Shopify mutation, final design, deployment, paid APIs.

## Deliverables
1. Merchant RBAC (owner/marketing/support) with explicit permissions + data-purpose checks on every sensitive read/mutation; merchant/customer sessions separated.
2. PostgreSQL-backed CRM: directory (search/filter/sort/bounded keyset pagination) and Customer 360.
3. Business dashboard with explicit definition/window/currency/coverage per metric; NOT_AVAILABLE/LIMITED_SCOPE when evidence is insufficient.
4. Versioned typed segmentation engine (bounded AND/OR AST, no SQL), deterministic evaluation, Hatchet recomputation, invalidation, separate eligible-marketing audience, FL11 port.
5. Support/SAV: case lifecycle, customer + merchant workspaces, internal notes isolation, verified policies, escalation, audit.
6. Support agent capabilities in ToolBroker + SupportCard A2UI activation via controlled confirmation.
7. Privacy propagation to CRM/segments/support; retention; redacted audit.
8. Next.js merchant workspace + customer support pages via constrained BFF; EN/FR/DE.
9. Focused validation on local PG 18.4 + pgvector.
