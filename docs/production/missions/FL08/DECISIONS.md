# Decisions

- Use exact requested main SHA, preserving separate existing FL07 branch. No mission-scope or acceptance changes.
- Shopify documentation for 2026-10 identifies cartCreate, cartLinesAdd, cartLinesUpdate and cartLinesRemove; Shopify remains the authority for pricing and checkout. No external mutation replay assumption.
- Completion uses verified recovered commit 8cb956b, not main-only. Current Arena branch is fixed by platform; fast-forwarding preserves required ancestry without switching branches.
- Graphify executable absent (exit 127); apply owner's explicit source-navigation fallback, no cloud/paid graph tooling.
- Canonical reconciliation hashes the full commercial line vector (variant, quantity, attributes, normalized unit price/currency), keyed and bound to session/market/cart link/revision; operation identity is the persisted ledger row. Exact read-back establishes the intended state, not exactly-once causality. Unmatched or missing evidence remains UNKNOWN.
- Never replay ambiguous creation: explicit abandonment fences the lost worker, retains its rejected ledger key, and leaves any unknown Shopify orphan unclaimed. A new shopper intent uses a new key.
- Stale PENDING rows may be fenced/rejected by explicit refresh after 30 seconds because execution never began; EXECUTING rows always expire to UNKNOWN. Legacy UNKNOWN without effect evidence is not inferred safe.
- Checkout hostname authorization is per server-owned storefront binding (`checkoutHosts`), not a global cross-store list. Empty optional allowlist disables checkout. Only Shopify-returned HTTPS URLs are returned.
- SQL 0026 alone changes composite child FKs for authorized session rotation. Acquire the old session lock before a new unresolved-operation snapshot; do not rely on a pre-wait UPDATE snapshot. Preserve only minimal essential cart context on rotation, never optional profiles or unrelated visitors' carts.
- No merchant-verified engraving/bundle mechanism is available. Actual unverified paths reject with ENGRAVING_UNAVAILABLE/COMPATIBILITY_UNKNOWN; generic verified rule/configuration execution remains an explicit source gap, not an asserted completed feature.
- FL07 security assertions are retained; phase-specific tests now keep OrderTracking unavailable, test strict constrained FL08 components, and assert proposal-only capabilities are denied to unverified roles. No Hermes unlock.
