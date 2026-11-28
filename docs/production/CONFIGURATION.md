# VAARG V1 — Operator configuration: customer accounts (FL09)

Scope: Shopify Customer Account (OIDC), Admin GraphQL `2026-10` reads,
webhooks, privacy and durable recovery. Values go in the deployment secret
store (Coolify / uncommitted `.env`). This repository is public: never commit
real values. Placeholders live in `.env.example`.

## 1. Fail-closed behaviour

Every customer feature resolves its configuration **per store at runtime**.
Missing or malformed values never crash the storefront and never create
placeholder clients:

| Missing / invalid | Effect |
|---|---|
| `CUSTOMER_TOKEN_KEY` / `_VERSION` | Account login + private routes → `NOT_CONFIGURED` (HTTP 503 `CUSTOMER_ACCOUNT_NOT_CONFIGURED`); storefront + anonymous cart keep working |
| Customer Account client id/secret, or no `customerAccount` binding | Same as above |
| Admin token / no `admin` binding | Order-history sync + webhook reconciliation → `NOT_CONFIGURED`; account orders still come from the Customer Account API |
| Webhook secret | `POST /v1/webhooks/shopify` rejects every delivery (401); nothing is ingested |
| `read_all_orders` not approved | History limited to 60 days (`LIMITED_SCOPE` coverage), shown to the customer |

At API start-up one `customer_integration_config` log line per store reports
**codes only** (e.g. `tokenKey: MISSING`, `admin: ADMIN_TOKEN_MISSING`).
Values, codes and tokens are never logged.

## 2. Variables and where they are injected

| Variable | api | worker | web | hermes | Notes |
|---|:-:|:-:|:-:|:-:|---|
| `CUSTOMER_TOKEN_KEY` | ✅ | — | — | — | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts provider tokens and PKCE verifiers (AES-256-GCM, AAD bound to store/purpose/row) |
| `CUSTOMER_TOKEN_KEY_VERSION` | ✅ | — | — | — | `[A-Za-z0-9_-]{1,64}`, e.g. `v1`. Stored with each ciphertext |
| `SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_ID` | ✅ | — | — | — | Headless / Customer Account API client id |
| `SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET` | ✅ | — | — | — | Confidential client (≥16 chars). Omit `clientSecretEnv` only for a public PKCE client |
| `SHOPIFY_ADMIN_ACCESS_TOKEN` | ✅ | ✅ | — | — | Admin API token; least-privilege scopes below |
| `SHOPIFY_WEBHOOK_SECRET` | ✅ | — | — | — | App client secret used for webhook HMAC (≥16 chars) |
| `CUSTOMER_RECOVERY_INTERVAL_SECONDS` | — | ✅ | — | — | Default 300; `0` disables; clamped to 60..3600 |
| `CUSTOMER_ACCOUNT_STOREFRONT_SCHEME` | dev | — | — | — | `http` only for local development; ignored in production (always `https`) |

`web` only receives `API_BASE_URL`; the browser bundle never contains a
customer secret (no `NEXT_PUBLIC_*`). `hermes` receives no customer
configuration and no customer data beyond the bounded, consent-gated memory
summary that the API passes in a run context.
`docker-compose.prod.yml` follows this table, and
`packages/persistence/test/customer-runtime-config.test.ts` checks it.

### Binding (`STOREFRONT_BINDINGS_JSON`)

Secrets are referenced **by environment-variable name** (names must start
with `SHOPIFY_`):

```json
{
  "host": "<storefront-host>",
  "storeId": "<store-uuid>",
  "country": "FR", "language": "FR", "currency": "EUR",
  "shopifyDomain": "<shop>.myshopify.com",
  "tokenEnv": "SHOPIFY_STOREFRONT_TOKEN",
  "customerAccount": {
    "shopId": "<numeric-shop-id>",
    "clientIdEnv": "SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_ID",
    "clientSecretEnv": "SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET",
    "discoveryHost": "<storefront-host>",
    "trustedEndpointHosts": ["shopify.com"]
  },
  "admin": {
    "tokenEnv": "SHOPIFY_ADMIN_ACCESS_TOKEN",
    "webhookSecretEnv": "SHOPIFY_WEBHOOK_SECRET",
    "readAllOrdersApproved": false
  }
}
```

For multiple stores, use distinct names per store (e.g.
`SHOPIFY_FR_ADMIN_ACCESS_TOKEN`) and add matching lines to the `api` (and,
for Admin tokens only, `worker`) environment in the Compose override.

## 3. Shopify settings

* **Callback (redirect) URI:** `https://<storefront-host>/account/callback`
  (exact match; the API derives it from the bound host).
* **Logout URI:** `https://<storefront-host>/`. Logout revokes the VAARG
  account session and the stored tokens, clears the HttpOnly cookie, then
  redirects to Shopify `end_session_endpoint` with `id_token_hint`.
* **Scopes (Customer Account):** `openid email customer-account-api:full`.
* **Admin scopes (least privilege):** `read_customers`, `read_orders`.
  Add `read_all_orders` only if Shopify approved it, and then set
  `readAllOrdersApproved: true`.
* **Webhooks** (`2026-10`, HTTPS, endpoint `https://<api-or-storefront>/v1/webhooks/shopify`):
  `customers/create|update|delete`, `orders/create|updated|paid|cancelled|fulfilled`,
  `refunds/create`, plus the mandatory compliance topics `customers/data_request`,
  `customers/redact` and `shop/redact`.

## 4. Durable workflows and recovery

* `vaarg.shopify.webhook_reconciliation` is dispatched per inbox row after
  ingest. If the dispatch fails, the row stays durable in `webhook_inbox`.
* Each claim takes a 5-minute lease (`lease_token`, migration `0028`), which
  is longer than the 2-minute execution timeout. Projections are fenced by the
  token: a worker that loses its lease (`LEASE_LOST`) commits nothing.
  Interrupted `processing` rows can be reclaimed once their lease expires. A
  lease that expires after the final attempt becomes an explicit
  `DEAD_LETTER`.
* The worker schedules `vaarg.shopify.order_history_sync` in `RECOVERY` mode
  once per interval per bound store. It uses the time-bucketed idempotency key
  `recovery:{storeId}:{bucket}`, so several replicas still produce one run.
  Each run is bounded: 50 inbox rows, 10 erasures and 25 customers' memory
  candidates. It covers:
  * due, stranded and never-dispatched webhooks;
  * `pending` or `in_progress` erasures (step-idempotent);
  * stranded `PENDING` memory candidates.
  It only performs provider **reads**; no external mutation is replayed.
* Operators can trigger a `FULL` run (recovery plus bounded Admin order-history
  page sync) with a merchant `owner` or `marketing` credential:
  `POST /v1/workflows/order-history-sync`
  `{"idempotencyKey":"ops-2026-11-28","maxPages":10,"restart":false}`. Track it
  with `GET /v1/workflows/{executionId}`.
* All of this needs Hatchet (`HATCHET_ENABLED=true` and client token). Without
  Hatchet, recovery is not scheduled (logged `ORCHESTRATION_NOT_READY`) and
  the work stays durable in PostgreSQL until a worker is available.

## 5. Key rotation

Changing `CUSTOMER_TOKEN_KEY` or `_VERSION` makes existing encrypted tokens
unreadable. Affected sessions become `REAUTH_REQUIRED` and customers simply
sign in again. No private context is served meanwhile. Rotate during
low traffic, and never reuse a key across environments.

## 6. FL10 merchant workspace and support

* **Merchant workspace** (`/merchant`) uses the existing merchant authentication
  (`/v1/merchant/auth/*`, HttpOnly `vaarg_merchant_session` cookie). It is a
  separate plane from customer sessions. Roles are `owner`, `marketing` and
  `support`. Each role's effective permissions are its granted permissions
  restricted to its data purposes (`packages/shared/src/application.ts`):
  marketing gets no support/SAV data, and support gets no profiling, value or
  segment data. Merchant users and memberships are provisioned by the operator.
  There is no self-signup.
* **Support policies.** Support only quotes merchant-**verified** return,
  refund, shipping or warranty policies, verbatim. An owner drafts and
  verifies them in `/merchant/settings`. Policy-dependent requests without a
  verified policy are escalated to a person automatically. VAARG never
  executes refunds, cancellations or any other Shopify mutation.
* **Retention:** `SUPPORT_CLOSED_RETENTION_DAYS` (api + worker, default 180).
  Resolved cases auto-close after 14 days. Closed cases are redacted once
  retention expires.
* **Durable jobs** (Hatchet, scheduled per store per interval with the FL09
  recovery cadence):
  * `vaarg.cdp.customer_segmentation`: bounded recomputation of stale segments.
  * `vaarg.support.case_processing`: retention.
* **Dashboard evidence.** Prepared checkouts and new visitor sessions are
  counted in `commerce_daily_counters` from migration 0029 onward. Earlier
  windows report `LIMITED_SCOPE`.
