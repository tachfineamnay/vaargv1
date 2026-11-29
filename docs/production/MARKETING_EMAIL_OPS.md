# Marketing email operations (FL11)

Operator runbook for the FL11 marketing campaign email dispatch
(Resend-compatible provider, Svix-signed webhooks). Everything here is
server-only configuration for `apps/api` and `apps/worker`; no value is ever
exposed to the browser, to Hermes, or to logs.

## Send modes (fail closed)

`MARKETING_EMAIL_MODE` — one of:

| Mode | Behavior |
| --- | --- |
| `DISABLED` (default) | No send is ever attempted; dispatch admission records `RECONCILIATION_REQUIRED` and the run reports `MODE_DISABLED`. |
| `SIMULATED` | Sends are rendered and recorded with a clearly-labeled `SIMULATED` marker; no provider call is made. |
| `TEST_ALLOWLIST` | Sends are permitted ONLY to the exact addresses in `MARKETING_EMAIL_TEST_ALLOWLIST` (≤50, comma-separated). Anything else is REJECTED. Without an API key the send is simulated. |
| `LIVE` | Real provider sends. Activation additionally requires `MARKETING_EMAIL_SENDER_DOMAIN` to be set (approved sender domain) and a valid API key; a malformed configuration fails closed to DISABLED. |

Malformed or missing configuration NEVER fails open: the effective config
degrades to `DISABLED`.

## Sender domain verification (before LIVE)

1. Verify the sending domain at the provider (Resend: Domains → Add domain).
2. Publish the DNS records the provider returns: **SPF** (`v=spf1 include:...`),
   **DKIM** (the provider-generated selector/CNAME or TXT records) and
   **DMARC** (`_dmarc.<domain>` TXT, e.g. `v=DMARC1; p=quarantine; rua=...`).
3. Set `MARKETING_EMAIL_SENDER_DOMAIN=<verified domain>` and
   `MARKETING_EMAIL_FROM_ADDRESS=<address@verified-domain>`.
4. Keep `MARKETING_EMAIL_MODE=TEST_ALLOWLIST` until a test send to an
   allowlisted address succeeds end to end (webhooks included), then flip to
   `LIVE` deliberately. LIVE is an operator action; nothing in the app flips it.

## Webhook registration

1. Register the provider webhook endpoint at `https://<api-host>/v1/marketing/email-events`
   (Svix delivery; subscribe at minimum to `email.sent`, `email.delivered`,
   `email.bounced`, `email.complained`, `email.failed`).
2. Copy the signing secret into `MARKETING_EMAIL_WEBHOOK_SECRET`
   (`whsec_...`). The API verifies HMAC-SHA256 over
   `{svix-id}.{svix-timestamp}.{raw-body}` with a 5-minute tolerance on the
   untouched raw body BEFORE parsing, and stores the minimized event before
   acknowledging. A missing secret disables the endpoint (503), never a
   silent accept.
3. On secret rotation, the endpoint accepts both signatures for the provider's
   overlap window automatically (any valid `v1,` token).

## Quotas, idempotency and budgets

- `MARKETING_EMAIL_TIMEOUT_MS` (1s–60s, default 15s) bounds every provider call.
- `MARKETING_EMAIL_IDEMPOTENCY_RETENTION_HOURS` (1–72, default 24) must match
  the provider's idempotency-key retention (Resend: 24h). Recovery and
  UNKNOWN reconciliation re-send with the SAME key only inside this window;
  past it, ambiguous outcomes stay UNKNOWN/RECONCILIATION_REQUIRED.
- Per-campaign ceilings are merchant-approved at approval time (max recipients,
  cost ceiling) and re-checked atomically per send.
- Hard bounces and complaints suppress the address store-wide
  (`campaign_suppressions`, hash-only) and block future sends.

## Unsubscribe surface

- Public, login-free: `GET /v1/marketing/unsubscribe?token=...` renders a
  confirmation form only (link scanners can never unsubscribe);
  `POST /v1/marketing/unsubscribe` performs the atomic withdrawal
  (RFC 8058 one-click and the rendered form).
- Public newsletter opt-in currently returns 503: secure server-controlled
  confirmation delivery is not implemented. Do not issue confirmation tokens
  to the requester or represent double opt-in as available.
- Draft preparation defaults to the unavailable marketing agent while Hermes
  remains confined. Synthetic fixture generation requires an explicit setting
  in development or test and is never selected in production.

## Checklists

- [ ] `MARKETING_EMAIL_MODE` intent recorded by the operator (default DISABLED).
- [ ] Sender domain verified: SPF + DKIM + DMARC published and passing.
- [ ] `MARKETING_EMAIL_WEBHOOK_SECRET` registered and reachable from the provider.
- [ ] `MARKETING_EMAIL_RECIPIENT_KEY` (32 bytes, base64) + version set for api AND worker.
- [ ] Test send through `POST /v1/marketing/campaigns/{id}/test-send` with
      `TEST_ALLOWLIST` succeeded and produced the expected webhook events.
- [ ] Idempotency retention hours matches the provider contract.
