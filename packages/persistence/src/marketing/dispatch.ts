import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  type EmailPort,
  type EmailSendResult,
  type RecipientSuppressionReason,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { loadEmailCipher, logicalDispatchKey, marketingEmailHash, type EmailCipher } from './config.js';
import { CampaignError, verifyProductClaimsTx } from './campaigns.js';

/**
 * FL11 durable dispatch. Exactly one logical send operation per (store,
 * campaign revision, recipient) is enforced by the recipient ledger's primary
 * key; the external call happens strictly OUTSIDE any transaction with the
 * provider idempotency key derived from the logical dispatch.
 *
 * Admission (one store-scoped transaction, per recipient):
 *   1. lock the ledger row (single dispatcher per recipient),
 *   2. lock the marketing_permissions row — the durable consent-synchronization
 *      boundary: a concurrent withdrawal is ordered before or after admission,
 *      never around it,
 *   3. revalidate: approved revision + signature, no cancellation, current
 *      merchant authorization of the approver, customer active/non-erased,
 *      explicit opt-in, suppression list, frequency window, verified recipient
 *      email, product claims (campaign-wide gate before the batch), recipient
 *      + cost ceilings, send window,
 *   4. transition PENDING → EXECUTING with a lease holder + fence token.
 *
 * A provider-accepted email cannot be recalled — documented everywhere. A
 * timeout/uncertain provider response never triggers a blind retry: the row
 * becomes UNKNOWN with the provider idempotency retention deadline recorded,
 * and only reconciliation (authoritative lookup, or one re-send with the SAME
 * idempotency key inside the documented retention) may resolve it; otherwise
 * it stays RECONCILIATION_REQUIRED (blocked, operator evidence required).
 */

export const DISPATCH_LEASE_SECONDS = 120;
export const SEND_BATCH_LIMIT = 200;
const MAX_DISPATCH_ATTEMPTS = 5;

export interface DispatchEmailPort extends EmailPort {
  readonly idempotencyRetentionHours: number;
}

export interface DispatchOutcome {
  customerId: string;
  state: 'ACCEPTED' | 'DELIVERED' | 'SUPPRESSED' | 'FAILED' | 'UNKNOWN' | 'RECONCILIATION_REQUIRED' | 'SKIPPED_LEASE_LOST' | 'DEFERRED';
  suppressionReason?: RecipientSuppressionReason;
  providerMessageId?: string;
  errorCode?: string;
}

export interface DispatchRuntime {
  emailPort: DispatchEmailPort;
  fromAddress: string;
  /** Public unsubscribe base URL (login-free; GET renders a form, POST unsubscribes). */
  unsubscribeBaseUrl: string;
  /** Issues an opaque unsubscribe token bound to the customer (server-only secret). */
  issueUnsubscribeToken?: (customerId: string) => Promise<string>;
  /** Renders one recipient email (safe, sanitized React Email output). */
  renderRecipientEmail: (args: { storeId: string; campaignId: string; revision: number; customerId: string; token: string }) => Promise<{ html: string; text: string; subject: string }>;
}

function hasUnsubscribeBoundary(runtime: DispatchRuntime): boolean {
  if (typeof runtime.issueUnsubscribeToken !== 'function') return false;
  try {
    const url = new URL(runtime.unsubscribeBaseUrl);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === '/api/marketing/unsubscribe' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Atomic admission + send (lease-claimed), outcome recorded with fencing
// ---------------------------------------------------------------------------

interface AdmissionRow {
  customer_id: string;
  email_ciphertext: Buffer | null;
  email_nonce: Buffer | null;
  email_tag: Buffer | null;
  email_key_version: string | null;
  provider_idempotency_key: string;
}

async function admitRecipient(
  client: PoolClient,
  storeId: string,
  campaignId: string,
  revision: number,
  options: { now: Date; maxAccepted?: number },
): Promise<{ kind: 'CLAIMED'; row: AdmissionRow; fence: bigint; email: string } | { kind: 'EXIT'; outcome: DispatchOutcome }> {
  const claimed = await client.query<AdmissionRow>(
    `SELECT customer_id, email_ciphertext, email_nonce, email_tag, email_key_version, provider_idempotency_key
     FROM campaign_recipients
     WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND state = 'PENDING'
     ORDER BY customer_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [storeId, campaignId, revision],
  );
  const row = claimed.rows[0];
  if (!row) return { kind: 'EXIT', outcome: { customerId: '', state: 'SKIPPED_LEASE_LOST' } };

  const suppress = async (reason: RecipientSuppressionReason): Promise<{ kind: 'EXIT'; outcome: DispatchOutcome }> => {
    await client.query(
      `UPDATE campaign_recipients SET state = 'SUPPRESSED', suppression_reason = $4, last_state_at = now(),
         dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL
       WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $5 AND state = 'PENDING'`,
      [storeId, campaignId, revision, reason, row.customer_id],
    );
    return { kind: 'EXIT', outcome: { customerId: row.customer_id, state: 'SUPPRESSED', suppressionReason: reason } };
  };

  // --- durable consent-synchronization boundary ------------------------------
  // FOR SHARE: a concurrent withdrawal takes FOR UPDATE on the same row, so a
  // withdrawal either commits before this transaction reads `granted` (and the
  // recipient is suppressed here) or waits until this admission commits.
  const permission = await client.query<{ granted: boolean | null }>(
    `SELECT granted FROM marketing_permissions
     WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email' FOR SHARE`,
    [storeId, row.customer_id],
  );
  const granted = permission.rows[0]?.granted ?? null;

  const customer = await client.query<{ status: string; erased_at: Date | null; email: string | null; email_verified_at: Date | null }>(
    `SELECT status, erased_at, email, email_verified_at FROM customers WHERE store_id = $1 AND customer_id = $2 FOR SHARE`,
    [storeId, row.customer_id],
  );
  const customerRow = customer.rows[0];
  const campaign = await client.query<{ status: string; cancelled_at: Date | null; frequency_policy: unknown }>(
    `SELECT status, cancelled_at, frequency_policy FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR SHARE`,
    [storeId, campaignId],
  );
  const campaignRow = campaign.rows[0];
  const approval = await client.query<{ approval_signature: string; approved_by: string; max_recipients: number; cost_ceiling_amount: string }>(
    `SELECT approval_signature, approved_by, max_recipients, cost_ceiling_amount
     FROM campaign_approvals WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 FOR SHARE`,
    [storeId, campaignId, revision],
  );
  const approvalRow = approval.rows[0];

  if (campaignRow?.cancelled_at !== null || campaignRow?.status === 'CANCELLED') return suppress('CAMPAIGN_CANCELLED');
  if (!campaignRow || !['DISPATCHING', 'SCHEDULED', 'APPROVED'].includes(campaignRow.status)) return suppress('CAMPAIGN_CANCELLED');
  if (!approvalRow) return suppress('CAMPAIGN_CANCELLED');
  // Current merchant authorization: the approver must still hold an active
  // membership with a role that may approve (owner) — a revoked or demoted
  // approver blocks the dispatch until a new approval is issued.
  const approver = await client.query<{ role: string; status: string }>(
    `SELECT m.role, mu.status FROM store_memberships m JOIN merchant_users mu ON mu.store_id = m.store_id AND mu.merchant_user_id = m.merchant_user_id
     WHERE m.store_id = $1 AND m.merchant_user_id = $2 AND m.status = 'active'`,
    [storeId, approvalRow.approved_by],
  );
  if (!approver.rows[0] || approver.rows[0].status !== 'active' || approver.rows[0].role !== 'owner') {
    return suppress('CAMPAIGN_CANCELLED');
  }
  if (granted !== true) return suppress(granted === false ? 'OPT_IN_WITHDRAWN' : 'NO_OPT_IN');
  if (!customerRow || customerRow.status !== 'active' || customerRow.erased_at !== null) return suppress('ERASED');

  const emailHash = marketingEmailHash(storeId, customerRow.email ?? '');
  const suppression = await client.query(`SELECT 1 FROM campaign_suppressions WHERE store_id = $1 AND email_hash = $2 LIMIT 1`, [storeId, emailHash]);
  if (suppression.rowCount) return suppress('SUPPRESSED_LIST');

  // Recipient address: decrypt the ledger ciphertext (server-only key).
  // The approved encrypted address must still match the verified customer.
  let recipientEmail: string | null = null;
  if (row.email_ciphertext && row.email_nonce && row.email_tag && row.email_key_version) {
    const cipher = loadEmailCipher();
    if (cipher) {
      try {
        recipientEmail = cipher.decrypt(storeId, `${campaignId}:r${revision}`, {
          ciphertext: row.email_ciphertext, nonce: row.email_nonce, tag: row.email_tag, keyVersion: row.email_key_version,
        });
      } catch {
        recipientEmail = null;
      }
    }
  }
  const usableEmail = recipientEmail;
  if (!usableEmail || !customerRow.email_verified_at || !customerRow.email || usableEmail !== customerRow.email.trim().toLowerCase()) {
    return suppress('NO_USABLE_EMAIL');
  }

  const frequency = (campaignRow.frequency_policy as { minIntervalDays?: number }) ?? {};
  const minIntervalDays = typeof frequency.minIntervalDays === 'number' ? frequency.minIntervalDays : 7;
  if (minIntervalDays > 0) {
    const recent = await client.query(
      `SELECT 1 FROM campaign_recipients prior
       WHERE prior.store_id = $1 AND prior.customer_id = $2 AND prior.state IN ('ACCEPTED','DELIVERED','UNKNOWN','EXECUTING')
         AND prior.sent_at > now() - make_interval(days => $3::int) AND prior.provider_idempotency_key <> $4 LIMIT 1`,
      [storeId, row.customer_id, minIntervalDays, row.provider_idempotency_key],
    );
    if (recent.rowCount) return suppress('FREQUENCY_LIMIT');
  }

  const ceilings = await client.query<{ n: number; accepted: number }>(
    `SELECT count(*) FILTER (WHERE state IN ('EXECUTING','ACCEPTED','DELIVERED','UNKNOWN'))::int AS n,
            count(*) FILTER (WHERE state IN ('ACCEPTED','DELIVERED'))::int AS accepted
     FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND revision = $3`,
    [storeId, campaignId, revision],
  );
  if ((ceilings.rows[0]?.n ?? 0) >= approvalRow.max_recipients) return suppress('RECIPIENT_CEILING');
  if (options.maxAccepted !== undefined && (ceilings.rows[0]?.accepted ?? 0) >= options.maxAccepted) return suppress('BUDGET_CEILING');

  const policy = (campaignRow.frequency_policy as { sendWindowStartHourUtc?: number; sendWindowEndHourUtc?: number }) ?? {};
  const startHour = typeof policy.sendWindowStartHourUtc === 'number' ? policy.sendWindowStartHourUtc : 0;
  const endHour = typeof policy.sendWindowEndHourUtc === 'number' ? policy.sendWindowEndHourUtc : 23;
  const hour = options.now.getUTCHours();
  if (hour < startHour || hour > endHour) {
    // The send window is a temporary deferral, never a suppression: the row
    // stays PENDING and the scheduler re-runs the dispatch inside the window.
    return { kind: 'EXIT', outcome: { customerId: row.customer_id, state: 'DEFERRED' } };
  }

  // PENDING → EXECUTING with lease + fence (single-row CAS; the ledger PK
  // guarantees one logical dispatch per revision/recipient forever).
  const fence = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const holder = randomUUID();
  const updated = await client.query(
    `UPDATE campaign_recipients SET state = 'EXECUTING', dispatch_holder = $5, dispatch_fence = $6,
       lease_expires_at = now() + ($7::text || ' seconds')::interval, dispatch_attempts = dispatch_attempts + 1, last_state_at = now(), sent_at = now()
     WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 AND state = 'PENDING'`,
    [storeId, campaignId, revision, row.customer_id, holder, fence.toString(), String(DISPATCH_LEASE_SECONDS)],
  );
  if ((updated.rowCount ?? 0) !== 1) {
    return { kind: 'EXIT', outcome: { customerId: row.customer_id, state: 'SKIPPED_LEASE_LOST' } };
  }
  return { kind: 'CLAIMED', row, fence, email: usableEmail };
}

/**
 * Campaign-wide product claims gate BEFORE any send: current commercial claims
 * (title/price/currency/availability) must match the approved revision
 * snapshot exactly; otherwise nothing is sent and the run is blocked.
 */
export async function verifyCampaignClaimsGate(pool: Pool, storeId: string, campaignId: string, revision: number): Promise<boolean> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rev = await client.query<{ product_claims: unknown }>(
      `SELECT product_claims FROM campaign_revisions WHERE store_id = $1 AND campaign_id = $2 AND revision = $3`,
      [storeId, campaignId, revision],
    );
    const r = rev.rows[0];
    if (!r) return false;
    const campaign = await client.query<{ market_country: string; language: string }>(
      `SELECT market_country, language FROM campaigns WHERE store_id = $1 AND campaign_id = $2`,
      [storeId, campaignId],
    );
    const claims = (Array.isArray(r.product_claims) ? r.product_claims : []) as { productGid: string }[];
    try {
      await verifyProductClaimsTx(client, storeId, campaign.rows[0]!.market_country, campaign.rows[0]!.language.toUpperCase(), claims.map((c) => c.productGid), r.product_claims as never);
      return true;
    } catch (error) {
      if (error instanceof CampaignError && error.code === 'PRODUCT_UNVERIFIED') return false;
      throw error;
    }
  });
}

/**
 * Sends to up to `limit` PENDING recipients of one approved revision using the
 * configured EmailPort. Bounded, cancellable. Every send carries the logical
 * idempotency key; outcomes are fenced.
 */
export async function dispatchRecipientsBatch(
  pool: Pool,
  storeId: string,
  campaignId: string,
  revision: number,
  options: { limit: number; runtime: DispatchRuntime; cancelled?: () => boolean; now?: Date; maxAccepted?: number },
): Promise<{ outcomes: DispatchOutcome[]; remaining: boolean; blockedReason: string | null }> {
  const now = options.now ?? new Date();
  const outcomes: DispatchOutcome[] = [];
  let remaining = false;
  let blockedReason: string | null = null;

  if (!hasUnsubscribeBoundary(options.runtime)) return { outcomes, remaining: true, blockedReason: 'UNSUBSCRIBE_UNAVAILABLE' };

  const claimsOk = await verifyCampaignClaimsGate(pool, storeId, campaignId, revision);
  if (!claimsOk) {
    return { outcomes, remaining: true, blockedReason: 'PRODUCT_CLAIMS_CHANGED' };
  }

  for (let i = 0; i < Math.min(Math.max(options.limit, 1), SEND_BATCH_LIMIT); i += 1) {
    if (options.cancelled?.()) {
      remaining = true;
      break;
    }
    const admitted = await scopedStoreTransaction(pool, storeId, (client) => admitRecipient(client, storeId, campaignId, revision, options.maxAccepted === undefined ? { now } : { now, maxAccepted: options.maxAccepted }));
    if (admitted.kind === 'EXIT') {
      if (admitted.outcome.state === 'SKIPPED_LEASE_LOST') break; // no more PENDING rows
      if (admitted.outcome.state === 'DEFERRED') {
        remaining = true;
        blockedReason = 'SEND_WINDOW';
        break; // stop the batch; the scheduler re-runs inside the window
      }
      outcomes.push(admitted.outcome);
      continue;
    }
    const { row, fence, email } = admitted;
    const token = await options.runtime.issueUnsubscribeToken!(row.customer_id);
    if (!/^[A-Za-z0-9_-]{20,256}$/.test(token)) throw new Error('UNSUBSCRIBE_TOKEN_INVALID');
    const rendered = await options.runtime.renderRecipientEmail({ storeId, campaignId, revision, customerId: row.customer_id, token });

    // External dispatch STRICTLY outside any transaction.
    const sendResult: EmailSendResult = await options.runtime.emailPort.send({
      idempotencyKey: row.provider_idempotency_key,
      from: options.runtime.fromAddress,
      to: email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers: {
        listUnsubscribe: `<${options.runtime.unsubscribeBaseUrl}?token=${token}>`,
        listUnsubscribePost: 'One-Click',
        extra: {},
      },
    });

    const outcome = await scopedStoreTransaction(pool, storeId, (client) =>
      recordSendOutcome(client, storeId, campaignId, revision, row.customer_id, fence, sendResult, options.runtime.emailPort.idempotencyRetentionHours),
    );
    outcomes.push(outcome);
  }

  const left = await scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<{ pending: number }>(
      `SELECT count(*)::int AS pending FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND state = 'PENDING'`,
      [storeId, campaignId, revision],
    );
    return (row.rows[0]?.pending ?? 0) > 0;
  });
  return { outcomes, remaining: remaining || left, blockedReason };
}

async function recordSendOutcome(
  client: PoolClient,
  storeId: string,
  campaignId: string,
  revision: number,
  customerId: string,
  fence: bigint,
  result: EmailSendResult,
  retentionHours: number,
): Promise<DispatchOutcome> {
  const fencePredicate = `AND dispatch_fence = $5::numeric AND state = 'EXECUTING'`;
  switch (result.status) {
    case 'ACCEPTED':
    case 'SIMULATED': {
      const providerMessageId = result.status === 'ACCEPTED' ? result.providerMessageId : result.providerMessageId;
      const updated = await client.query(
        `UPDATE campaign_recipients SET state = 'ACCEPTED', provider_message_id = $6, accepted_at = now(), last_state_at = now(),
           dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL, last_error_code = $7
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 ${fencePredicate}`,
        [storeId, campaignId, revision, customerId, fence.toString(), providerMessageId, result.status === 'SIMULATED' ? 'SIMULATED' : null],
      );
      if ((updated.rowCount ?? 0) !== 1) return { customerId, state: 'SKIPPED_LEASE_LOST' };
      return { customerId, state: 'ACCEPTED', providerMessageId, ...(result.status === 'SIMULATED' ? { errorCode: 'SIMULATED' } : {}) };
    }
    case 'REJECTED': {
      const updated = await client.query(
        `UPDATE campaign_recipients SET state = 'FAILED', suppression_reason = 'NO_USABLE_EMAIL', last_state_at = now(), last_error_code = $6,
           dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 ${fencePredicate}`,
        [storeId, campaignId, revision, customerId, fence.toString(), result.error.code],
      );
      if ((updated.rowCount ?? 0) !== 1) return { customerId, state: 'SKIPPED_LEASE_LOST' };
      return { customerId, state: 'FAILED', errorCode: result.error.code };
    }
    case 'UNCERTAIN': {
      // Never a blind retry: UNKNOWN with the provider idempotency deadline.
      const updated = await client.query(
        `UPDATE campaign_recipients SET state = 'UNKNOWN', last_state_at = now(), last_error_code = $6,
           provider_idempotency_until = CASE WHEN sent_at IS NULL THEN NULL ELSE
             LEAST(COALESCE(provider_idempotency_until, sent_at + ($7::text || ' hours')::interval), sent_at + ($7::text || ' hours')::interval) END,
           dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 ${fencePredicate}`,
        [storeId, campaignId, revision, customerId, fence.toString(), result.error.code, String(retentionHours)],
      );
      if ((updated.rowCount ?? 0) !== 1) return { customerId, state: 'SKIPPED_LEASE_LOST' };
      return { customerId, state: 'UNKNOWN', errorCode: result.error.code };
    }
    case 'MODE_DISABLED': {
      const updated = await client.query(
        `UPDATE campaign_recipients SET state = 'RECONCILIATION_REQUIRED', last_state_at = now(), last_error_code = $6,
           dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 ${fencePredicate}`,
        [storeId, campaignId, revision, customerId, fence.toString(), 'EMAIL_MODE_DISABLED'],
      );
      if ((updated.rowCount ?? 0) !== 1) return { customerId, state: 'SKIPPED_LEASE_LOST' };
      return { customerId, state: 'RECONCILIATION_REQUIRED', errorCode: 'EMAIL_MODE_DISABLED' };
    }
  }
}

// ---------------------------------------------------------------------------
// Recovery: expired leases and UNKNOWN reconciliation (no blind retry)
// ---------------------------------------------------------------------------

/**
 * Reclaims EXECUTING rows whose lease expired (worker restart / crash). The
 * outcome of the in-flight provider call is unknown by definition: the row
 * becomes UNKNOWN with the idempotency deadline recorded — only reconciliation
 * may resolve it, never a resend without evidence.
 */
export async function reclaimExpiredLeases(pool: Pool, storeId: string, campaignId: string, revision: number, retentionHours: number): Promise<number> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const result = await client.query(
      `UPDATE campaign_recipients SET state = 'UNKNOWN', last_state_at = now(), last_error_code = 'LEASE_EXPIRED',
         provider_idempotency_until = CASE WHEN sent_at IS NULL THEN NULL ELSE
           LEAST(COALESCE(provider_idempotency_until, sent_at + ($4::text || ' hours')::interval), sent_at + ($4::text || ' hours')::interval) END,
         dispatch_holder = NULL, dispatch_fence = NULL, lease_expires_at = NULL
       WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND state = 'EXECUTING' AND lease_expires_at < now()`,
      [storeId, campaignId, revision, String(retentionHours)],
    );
    return result.rowCount ?? 0;
  });
}

export interface ReconciliationDecision {
  customerId: string;
  action: 'SET_ACCEPTED' | 'SET_DELIVERED' | 'SET_FAILED' | 'BLOCKED' | 'KEEP_UNKNOWN';
  reason: string;
}

/**
 * Reconciles one UNKNOWN recipient using provider evidence ONLY:
 * - authoritative provider lookup found the message → move to evidence state
 *   (hard bounce/complaint also create suppression evidence);
 * - outside retention with no evidence → RECONCILIATION_REQUIRED (blocked);
 * - inside retention → KEEP_UNKNOWN; the workflow may run one idempotent
 *   re-send with the SAME logical key (provider-safe) via resendUnknownIdempotent.
 */
export async function reconcileUnknownRecipient(
  pool: Pool,
  storeId: string,
  campaignId: string,
  revision: number,
  customerId: string,
  emailPort: EmailPort,
): Promise<ReconciliationDecision> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<{ state: string; provider_message_id: string | null; provider_idempotency_until: Date | null; dispatch_attempts: number }>(
      `SELECT state, provider_message_id, provider_idempotency_until, dispatch_attempts FROM campaign_recipients
       WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 FOR UPDATE`,
      [storeId, campaignId, revision, customerId],
    );
    const r = row.rows[0];
    if (!r || r.state !== 'UNKNOWN') return { customerId, action: 'KEEP_UNKNOWN', reason: 'NOT_IN_UNKNOWN_STATE' };

    if (r.provider_message_id) {
      const lookup = await emailPort.lookupDelivery(r.provider_message_id);
      if (lookup.status === 'FOUND') {
        const state = lookup.delivery === 'DELIVERED' ? 'DELIVERED' : lookup.delivery === 'BOUNCED' || lookup.delivery === 'COMPLAINED' || lookup.delivery === 'FAILED' ? 'FAILED' : 'ACCEPTED';
        const reason: RecipientSuppressionReason | null = lookup.delivery === 'BOUNCED' ? 'HARD_BOUNCE' : lookup.delivery === 'COMPLAINED' ? 'COMPLAINT' : lookup.delivery === 'FAILED' ? 'HARD_BOUNCE' : null;
        await client.query(
          `UPDATE campaign_recipients SET state = $4, suppression_reason = $5,
             delivered_at = CASE WHEN $4 = 'DELIVERED' THEN now() ELSE delivered_at END,
             last_state_at = now(), last_error_code = NULL
           WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $6 AND state = 'UNKNOWN'`,
          [storeId, campaignId, revision, state, reason, customerId],
        );
        if (reason) {
          const email = await client.query<{ email: string | null }>(`SELECT email FROM customers WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
          await client.query(
            `INSERT INTO campaign_suppressions (store_id, email_hash, reason, source) VALUES ($1,$2,$3,'SYSTEM') ON CONFLICT (store_id, email_hash) DO NOTHING`,
            [storeId, marketingEmailHash(storeId, email.rows[0]?.email ?? ''), reason],
          );
        }
        return { customerId, action: state === 'DELIVERED' ? 'SET_DELIVERED' : state === 'FAILED' ? 'SET_FAILED' : 'SET_ACCEPTED', reason: `provider_evidence:${lookup.delivery}` };
      }
    }

    const insideRetention = r.provider_idempotency_until !== null && r.provider_idempotency_until.getTime() > Date.now();
    if (!insideRetention || r.dispatch_attempts >= MAX_DISPATCH_ATTEMPTS) {
      await client.query(
        `UPDATE campaign_recipients SET state = 'RECONCILIATION_REQUIRED', last_state_at = now(), last_error_code = 'INSUFFICIENT_PROVIDER_EVIDENCE'
         WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 AND state = 'UNKNOWN'`,
        [storeId, campaignId, revision, customerId],
      );
      return { customerId, action: 'BLOCKED', reason: 'INSUFFICIENT_PROVIDER_EVIDENCE' };
    }
    return { customerId, action: 'KEEP_UNKNOWN', reason: 'IDEMPOTENT_RESEND_PENDING' };
  });
}

export async function listUnknownRecipients(pool: Pool, storeId: string, campaignId: string, revision: number, limit = 100): Promise<string[]> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<{ customer_id: string }>(
      `SELECT customer_id FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND state = 'UNKNOWN' ORDER BY customer_id LIMIT $4`,
      [storeId, campaignId, revision, Math.min(Math.max(limit, 1), 500)],
    );
    return rows.rows.map((r) => r.customer_id);
  });
}

/**
 * One idempotent re-send for an UNKNOWN row inside the provider retention
 * window, using the SAME logical idempotency key. If the first attempt actually
 * reached the provider, the provider returns the original response — no double
 * send. Fenced and attempts-capped.
 */
export async function resendUnknownIdempotent(
  pool: Pool,
  storeId: string,
  campaignId: string,
  revision: number,
  customerId: string,
  runtime: DispatchRuntime,
): Promise<DispatchOutcome> {
  if (!hasUnsubscribeBoundary(runtime)) return { customerId, state: 'RECONCILIATION_REQUIRED', errorCode: 'UNSUBSCRIBE_UNAVAILABLE' };
  const now = new Date();
  const admitted = await scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<{ provider_idempotency_key: string; dispatch_attempts: number; email_ciphertext: Buffer | null; email_nonce: Buffer | null; email_tag: Buffer | null; email_key_version: string | null; provider_idempotency_until: Date | null }>(
      `SELECT provider_idempotency_key, dispatch_attempts, email_ciphertext, email_nonce, email_tag, email_key_version, provider_idempotency_until
       FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 AND state = 'UNKNOWN' FOR UPDATE`,
      [storeId, campaignId, revision, customerId],
    );
    const r = row.rows[0];
    if (!r) return null;
    if (r.dispatch_attempts >= MAX_DISPATCH_ATTEMPTS) return null;
    // An absent provider receipt does not prove that the first call was never
    // made. Without a current recorded window, only evidence can reconcile it.
    if (!r.provider_idempotency_until || r.provider_idempotency_until.getTime() <= now.getTime()) return null;
    // Recovery is another admission, so serialize it with withdrawal and
    // recheck the campaign, approver and current recipient before any send.
    const permission = await client.query<{ granted: boolean }>(
      `SELECT granted FROM marketing_permissions WHERE store_id = $1 AND customer_id = $2 AND purpose = 'marketing_email' FOR SHARE`,
      [storeId, customerId],
    );
    if (permission.rows[0]?.granted !== true) return null;
    const customer = await client.query<{ email: string | null; status: string; erased_at: Date | null; email_verified_at: Date | null }>(
      `SELECT email, status, erased_at, email_verified_at FROM customers WHERE store_id = $1 AND customer_id = $2 FOR SHARE`, [storeId, customerId],
    );
    const currentCustomer = customer.rows[0];
    if (!currentCustomer?.email || currentCustomer.status !== 'active' || currentCustomer.erased_at || !currentCustomer.email_verified_at || !r.email_ciphertext || !r.email_nonce || !r.email_tag || !r.email_key_version) return null;
    const cipher = loadEmailCipher();
    if (!cipher) return null;
    let recipientEmail: string;
    try {
      recipientEmail = cipher.decrypt(storeId, `${campaignId}:r${revision}`, { ciphertext: r.email_ciphertext, nonce: r.email_nonce, tag: r.email_tag, keyVersion: r.email_key_version });
    } catch {
      return null;
    }
    if (recipientEmail !== currentCustomer.email.trim().toLowerCase()) return null;
    const campaign = await client.query(
      `SELECT 1 FROM campaigns c JOIN campaign_approvals a ON a.store_id = c.store_id AND a.campaign_id = c.campaign_id AND a.revision = $3
       JOIN store_memberships m ON m.store_id = a.store_id AND m.merchant_user_id = a.approved_by AND m.status = 'active' AND m.role = 'owner'
       JOIN merchant_users u ON u.store_id = m.store_id AND u.merchant_user_id = m.merchant_user_id AND u.status = 'active'
       WHERE c.store_id = $1 AND c.campaign_id = $2 AND c.current_revision = $3 AND c.cancelled_at IS NULL AND c.status IN ('APPROVED','SCHEDULED','DISPATCHING') FOR SHARE OF c`,
      [storeId, campaignId, revision],
    );
    if (!campaign.rowCount) return null;
    const suppression = await client.query(`SELECT 1 FROM campaign_suppressions WHERE store_id = $1 AND email_hash = $2 LIMIT 1`, [storeId, marketingEmailHash(storeId, currentCustomer.email)]);
    if (suppression.rowCount) return null;
    const fence = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
    const holder = randomUUID();
    const updated = await client.query(
      `UPDATE campaign_recipients SET state = 'EXECUTING', dispatch_holder = $6, dispatch_fence = $7, lease_expires_at = now() + ($8::text || ' seconds')::interval,
         dispatch_attempts = dispatch_attempts + 1, last_state_at = now()
       WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND customer_id = $4 AND state = 'UNKNOWN' AND dispatch_attempts = $5`,
      [storeId, campaignId, revision, customerId, r.dispatch_attempts, holder, fence.toString(), String(DISPATCH_LEASE_SECONDS)],
    );
    if ((updated.rowCount ?? 0) !== 1) return null;
    return { key: r.provider_idempotency_key, fence, email: recipientEmail };
  });
  if (!admitted) return { customerId, state: 'RECONCILIATION_REQUIRED', errorCode: 'INSUFFICIENT_PROVIDER_EVIDENCE' };
  const token = await runtime.issueUnsubscribeToken!(customerId);
  if (!/^[A-Za-z0-9_-]{20,256}$/.test(token)) throw new Error('UNSUBSCRIBE_TOKEN_INVALID');
  const rendered = await runtime.renderRecipientEmail({ storeId, campaignId, revision, customerId, token });
  const result = await runtime.emailPort.send({
    idempotencyKey: admitted.key,
    from: runtime.fromAddress,
    to: admitted.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: { listUnsubscribe: `<${runtime.unsubscribeBaseUrl}?token=${token}>`, listUnsubscribePost: 'One-Click', extra: {} },
  });
  return scopedStoreTransaction(pool, storeId, (client) =>
    recordSendOutcome(client, storeId, campaignId, revision, customerId, admitted.fence, result, runtime.emailPort.idempotencyRetentionHours),
  );
}

export function logicalKeyFor(storeId: string, campaignId: string, revision: number, customerId: string): string {
  return logicalDispatchKey(storeId, campaignId, revision, customerId);
}

/** Resolves the server-only recipient email cipher (required for dispatch). */
export function requireEmailCipher(env: NodeJS.ProcessEnv = process.env): EmailCipher {
  const cipher = loadEmailCipher(env);
  if (!cipher) throw new CampaignError('EMAIL_CIPHER_UNAVAILABLE');
  return cipher;
}
