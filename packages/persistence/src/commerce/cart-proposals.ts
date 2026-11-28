import {
  cartProposalConfirmationSchema,
  cartProposalPayloadSchema,
  cartProposalViewSchema,
} from '@vaarg/shared';
import type { Pool } from 'pg';
import { scopedStoreTransaction } from './scope.js';
import { payloadHash } from '../services/idempotency.js';

/** Explicit shopper confirmation only. Never exposed as an agent capability. */
export async function confirmCommercialProposal(
  pool: Pool,
  scope: {
    storeId: string;
    sessionId: string;
    country: string;
    language: string;
    currency: string;
  },
  raw: unknown,
) {
  const input = cartProposalConfirmationSchema.parse(raw);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const active = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!active.rowCount) return null;
    const result = await client.query<{ payload: unknown; status: string }>(
      `SELECT payload,status FROM action_proposals WHERE store_id=$1 AND session_id=$2 AND proposal_id=$3
      AND proposal_type IN ('cart_change','checkout_start') AND requires_confirmation=true AND status IN ('pending_confirmation','confirmed') AND expires_at>now() FOR UPDATE`,
      [scope.storeId, scope.sessionId, input.proposalId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const payload = cartProposalPayloadSchema.parse(row.payload);
    if (
      payloadHash(payload) !== payloadHash(input.payload) ||
      payload.country !== scope.country ||
      payload.language !== scope.language ||
      payload.currency !== scope.currency
    )
      return null;
    // Confirmed retries execute the same ledger key, even after its version advance.
    if (row.status !== 'confirmed') {
      const cart = await client.query<{ cart_version: string }>(
        `SELECT cart_version FROM cart_links l WHERE store_id=$1 AND session_id=$2
        AND country=$3 AND language=$4 AND currency=$5 AND NOT EXISTS(SELECT 1 FROM cart_operations o WHERE o.store_id=l.store_id AND o.cart_link_id=l.cart_link_id AND o.status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED'))`,
        [scope.storeId, scope.sessionId, scope.country, scope.language, scope.currency],
      );
      if (Number(cart.rows[0]?.cart_version ?? -1) !== payload.expectedVersion) return null;
      await client.query(
        "UPDATE action_proposals SET status='confirmed',resolved_at=now(),updated_at=now() WHERE store_id=$1 AND proposal_id=$2",
        [scope.storeId, input.proposalId],
      );
    }
    return payload;
  });
}
export async function listCommercialProposals(
  pool: Pool,
  scope: { storeId: string; sessionId: string },
) {
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const rows = await client.query<{ proposal_id: string; expires_at: Date; payload: unknown }>(
      `SELECT p.proposal_id,p.expires_at,p.payload FROM action_proposals p JOIN visitor_sessions s USING(store_id,session_id)
      WHERE p.store_id=$1 AND p.session_id=$2 AND s.status='active' AND s.expires_at>now() AND p.expires_at>now()
      AND p.proposal_type IN ('cart_change','checkout_start') AND p.requires_confirmation=true AND p.status IN ('pending_confirmation','confirmed') ORDER BY p.created_at DESC LIMIT 10`,
      [scope.storeId, scope.sessionId],
    );
    return rows.rows.map((row) =>
      cartProposalViewSchema.parse({
        proposalId: row.proposal_id,
        expiresAt: row.expires_at.toISOString(),
        payload: row.payload,
      }),
    );
  });
}
