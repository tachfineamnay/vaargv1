
## 2026-11-28 (Arena session 2) — API, web studio, worker wiring, gates
- Fixed `prepareCampaignRevision` self-deadlock: two-phase (lock-free staleness
  read → evaluateSegment outside → re-verify under row locks). Found by the PG
  gate (hang), fixed, PASS_REAL.
- Recipient ledger now encrypts addresses at binding (AES-256-GCM, server-only
  key) and dispatch decrypts; fallback to the verified customer row; fail-closed
  when neither exists.
- Recovery: crash-before-send UNKNOWN rows (no deadline, key never used) may
  re-send once under the SAME key with a fresh deadline; genuinely ambiguous
  rows stay evidence-only.
- TEST_ALLOWLIST without an API key degrades to the labeled simulated port
  (still bounded to the allowlist).
- New: API marketing module (campaigns controller, public unsubscribe/opt-in,
  Svix webhook receiver), Campaign Studio pages + BFF allowlist + i18n
  (EN/FR/DE), worker marketing workflows + scheduler discovery, ops runbook,
  .env.example contracts.
- Gates: FL11 15/15, FL10 6/6, FL09 10/10 (PASS_REAL); tsc + eslint clean on all
  five packages. GRAPHIFY remains BLOCKED (binary absent; owner-authorized
  direct navigation).
