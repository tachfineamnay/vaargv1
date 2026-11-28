# Merchant configuration and activation gates

This is an operator contract, **not a supplied merchant configuration**. No production
rules, Shopify IDs, fulfillment verification or prices ship in the application.
`MERCHANT_COMMERCE_CONFIG_JSON` is server-only. Empty/malformed/duplicate-store input
disables the capability; ordinary carts continue operating. Never paste production
configuration/evidence into this public repository. Synthetic fixtures under
`packages/persistence/test/support/` are tests only, not an onboarding template.

## Contract

The authoritative Zod contract is
[`commerce-configuration.ts`](../../../../packages/shared/src/commerce-configuration.ts).
The environment value is an array of store-scoped manifests:

- `schemaVersion: 1`, exact configured store UUID, manifest `revision`, current `rules`.
- Each rule has unique `id`, `revision`, `kind` (ENGRAVING/ACCESSORY/BUNDLE), title,
  `mechanism: INDEPENDENT_LINES_V1`, explicit eligible product/variant pairs and
  country/language/currency markets. Eligibility and slots constitute the verified
  compatibility allowlist, not an inference from labels, price or catalog co-occurrence.
- One to eight named slots (`base` is reserved), required/optional selection, explicit
  merchandise product and variant IDs, label, market price/currency and units per base.
  Prices are expected terms only: fresh Shopify reads must match before dispatch.
- `processingDays.minimum/maximum` is the merchant-approved interval, not an invented
  shipping date or guarantee. It is displayed at review and bound to the definition.
- Engraving additionally requires exact allowed characters, min/max Unicode code-point
  length, permitted fonts/positions and required flags, plus three distinct approved
  Shopify CartLineInput attribute keys. Attributes are attached to a **required,
  positive-priced, distinct service merchandise line**, not arbitrary browser fields.
- Verification is either `CONFIGURED` (never executable) or `VERIFIED`, with approvedBy,
  private evidenceRef, verifiedAt, expiresAt and explicit
  `MERCHANT_FULFILLS_SERVICE_LINE_ATTRIBUTES_AND_INDEPENDENT_LINES` attestation.
  An operator must actually obtain merchant approval/fulfillment evidence first;
  changing this string is not itself real-world verification.

Only current verified, nonexpired, eligible, exact-market rules with live purchasable
merchandise appear in options. Public options omit approval identity/evidence. Full
rule SHA-256 `definition` prevents same-revision edits bypassing confirmation. Change
rule revision whenever any terms change; renew verification explicitly. The manifest
revision records configuration packaging; rule revision + full definition pin execution.

## Execution and lifecycle

- Conventional selected-variant forms load `/api/cart/configuration-options`, initialize
  an empty cart if needed, require selections, review prices/text/delays, then explicitly
  confirm `/api/cart/configure`. A2UI uses those same forms/options but sends the
  session-owned controlled `configure_merchandise` action to `/api/agent/actions`.
- Agents first use existing read-only ToolBroker `get_compatible_options` with exact
  `shopifyGid` and `variantGid`; its optional `verifiedConfiguration` includes public
  live-checked rules/definition hashes. VERIFIED applies only to those allowlists, not
  arbitrary catalog relationships. Agents then use existing ToolBroker
  `propose_cart_change` with `command.type=CONFIGURE`.
  It persists a nonexecuting proposal with a server-built part-price/delay quote. The
  shopper confirms its exact payload on `/cart`; only then does CartService execute
  using the stable `proposal:<id>` ledger key. No agent confirmation/mutation tool added.
- Same market/session/revision/expiry/CSRF and durable ledger/fence rules apply. Current
  variants, product identity, prices, total aggregate quantities, stock and native-bundle/
  selling-plan exclusions are checked at execution. Shopify owns actual cart/checkout.
- Configured groups use standard **independent Shopify lines**, not native bundle
  product components, automatic discounts, gift semantics or custom price overrides.
  One multi-line request is not guaranteed atomic by Shopify. Exact canonical signed
  line vectors are persisted before dispatch; ambiguous/partial effects stay UNKNOWN.
  Refresh reconciles only an exact expected effect; never blindly replay an uncertain add.
- `_vaarg_*` HMAC attributes bind exact rule definition, group/slot roles, permitted
  personalization, variant and store/market/cart-link. They are internal integrity
  metadata, not Shopify fulfillment instructions. The merchant's configured service
  attributes are the explicit fulfillment instructions. Reuse existing server cart key;
  authorized same-visitor cart rotation preserves groups, other carts/markets do not.
- Only a valid base line can change a group's quantity; removal removes its signed
  group. Checkout rejects unsigned/arbitrary/tampered/incomplete/stale/expired groups.
  Invalid lines remain removable. Keep the cart key stable during cart lifetimes; key
  or definition rotation invalidates old groups safely and requires removal/reselection.
- Commercial strings use existing i18n boundary, EN/FR/DE dictionaries chosen from the
  verified session tenant language, with the existing English fallback for unsupported/
  absent language. Locale never selects country/currency or substitutes browser geography.

## Real activation checklist — all NOT_RUN in this mission

1. Merchant supplies product/variant eligibility and accessory/bundle compatibility,
   priced service merchandise, exact attribute names and real fulfillment evidence.
   Verify supported Shopify API/market behavior and processing delays; approve a dated,
   expiring revision in operator-controlled configuration. Do not promote synthetic IDs.
2. Run authorized non-purchasing Shopify integration: live contextual options/prices/
   stock, engraving service attributes, independent group add/update/remove, conflict,
   rejected/partial mutation and readback, checkout handoff. No claim of atomic bundles.
   Actual purchase/payment remains separately authorized, not required or performed here.
3. Exercise existing PostgreSQL/RLS/fencing/idempotency/reconciliation/session-rotation
   gates with real storage and synthetic merchant rules; this mission uses memory ledger
   seams and does not recertify the database, migrations or deployment.
4. Review EN/FR/DE merchant terminology and real browser/a11y flows, stale surfaces,
   market/session rotation, expiration, and checkout hostname configuration. DOM tests
   are not a real browser certification.
5. Hermes inference/delegation stays disabled. Configuration does not authorize provider
   calls, purchases, deployment, CI, FL09 or additional capabilities.
