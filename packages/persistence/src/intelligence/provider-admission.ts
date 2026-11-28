import type { Pool, PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { AppError, type DirectModelProvider } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';

/**
 * FL07-FIX 05 — durable provider admission ledger.
 *
 * A provider call (embedding, model inference) is only allowed when an
 * operator-authorized, unexpired allocation exists for the exact
 * store + provider + model + scope. This is the PostgreSQL authority for
 * admission: it never trusts a client-supplied allow flag, and it fails
 * closed when no allocation is present. Allocations are append-audited
 * through `provider_admission_ledger` (never silently mutated).
 */

export interface ProviderAdmissionAllocation {
  allocationId: string;
  storeId: string;
  purpose: string;
  provider: string;
  model: string;
  scopeKey: string;
  maxRequests: number;
  maxCostUsd: number;
  usedRequests: number;
  usedCostUsd: number;
  activeRequests: number;
  authorized: boolean;
  expiresAt: Date;
}

export interface ProviderAdmissionDecision {
  /** True when an authorized, unexpired allocation with remaining capacity exists. */
  admitted: boolean;
  allocationId: string | null;
  reason: string;
}

export async function createProviderAdmissionAllocation(
  pool: Pool,
  params: {
    storeId: string;
    purpose: string;
    provider: DirectModelProvider | string;
    model: string;
    scopeKey: string;
    maxRequests: number;
    maxConcurrent?: number;
    maxCostUsd: number;
    expiresAt: Date;
    authorized: boolean;
  },
): Promise<ProviderAdmissionAllocation> {
  const allocationId = randomUUID();
  await scopedStoreTransaction(pool, params.storeId, async (client) => {
    await client.query(
      `INSERT INTO provider_admission_ledger (
         store_id, allocation_id, purpose, provider, model, scope_key,
         max_requests, max_cost_usd, used_requests, used_cost_usd, active_requests,
         authorized, expires_at, max_concurrent
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,0,0,$9,$10,$11)`,
      [
        params.storeId,
        allocationId,
        params.purpose.slice(0, 80),
        params.provider,
        params.model,
        params.scopeKey.slice(0, 200),
        params.maxRequests,
        params.maxCostUsd,
        params.authorized,
        params.expiresAt,
        params.maxConcurrent ?? 1,
      ],
    );
  });
  return {
    allocationId,
    storeId: params.storeId,
    purpose: params.purpose,
    provider: params.provider,
    model: params.model,
    scopeKey: params.scopeKey,
    maxRequests: params.maxRequests,
    maxCostUsd: params.maxCostUsd,
    usedRequests: 0,
    usedCostUsd: 0,
    activeRequests: 0,
    authorized: params.authorized,
    expiresAt: params.expiresAt,
  };
}

/**
 * FIX05: decide whether a provider call is admitted for the exact scope.
 * Fails closed: no authorized, unexpired allocation with remaining request
 * capacity ⇒ not admitted.
 */
export async function checkProviderAdmission(
  pool: Pool,
  params: {
    storeId: string;
    purpose: string;
    provider: DirectModelProvider | string;
    model: string;
    scopeKey: string;
  },
): Promise<ProviderAdmissionDecision> {
  return scopedStoreTransaction(pool, params.storeId, async (client) => {
    const { rows } = await client.query<{
      allocation_id: string;
      max_requests: number;
      used_requests: number;
      active_requests: number;
      max_cost_usd: string;
      used_cost_usd: string;
      authorized: boolean;
      expires_at: Date;
    }>(
      `SELECT allocation_id, max_requests, used_requests, active_requests,
              max_cost_usd, used_cost_usd, authorized, expires_at
         FROM provider_admission_ledger
        WHERE store_id = $1 AND purpose = $2 AND provider = $3 AND model = $4
          AND scope_key = $5
        ORDER BY created_at DESC
        LIMIT 1`,
      [
        params.storeId,
        params.purpose.slice(0, 80),
        params.provider,
        params.model,
        params.scopeKey.slice(0, 200),
      ],
    );
    const row = rows[0];
    if (!row) {
      return { admitted: false, allocationId: null, reason: 'NO_ADMISSION_ALLOCATION' };
    }
    if (!row.authorized) {
      return { admitted: false, allocationId: row.allocation_id, reason: 'ADMISSION_NOT_AUTHORIZED' };
    }
    if (row.expires_at.getTime() <= Date.now()) {
      return { admitted: false, allocationId: row.allocation_id, reason: 'ADMISSION_EXPIRED' };
    }
    const remainingRequests = row.max_requests - row.used_requests - row.active_requests;
    if (remainingRequests <= 0) {
      return { admitted: false, allocationId: row.allocation_id, reason: 'ADMISSION_REQUEST_CAPACITY_EXCEEDED' };
    }
    const remainingCost = Number(row.max_cost_usd) - Number(row.used_cost_usd);
    if (!(remainingCost > 0)) {
      return { admitted: false, allocationId: row.allocation_id, reason: 'ADMISSION_COST_CAPACITY_EXCEEDED' };
    }
    return { admitted: true, allocationId: row.allocation_id, reason: 'ADMISSION_GRANTED' };
  });
}

type ProviderCallRow = {
  provider_call_id: string;
  allocation_id: string;
  store_allocation_id: string;
  reserved_cost_usd: string;
};

async function settleHeldCall(
  client: PoolClient,
  storeId: string,
  call: ProviderCallRow,
  measuredCostUsd: number | null,
): Promise<void> {
  // Charge the maximum liability for UNKNOWN while preserving unknown usage.
  await client.query(
    `UPDATE provider_call_reservations SET usage_status=$3, measured_cost_usd=$4
     WHERE store_id=$1 AND provider_call_id=$2`,
    [storeId, call.provider_call_id, measuredCostUsd === null ? 'UNKNOWN' : 'MEASURED', measuredCostUsd],
  );
  await client.query(
    `UPDATE provider_global_budget SET active_requests=active_requests-1,
       reserved_cost_usd=reserved_cost_usd-$1, used_cost_usd=used_cost_usd+COALESCE($2,$1) WHERE singleton`,
    [call.reserved_cost_usd, measuredCostUsd],
  );
  await client.query(
    `UPDATE provider_admission_ledger SET active_requests=active_requests-1, used_requests=used_requests+1,
       reserved_cost_usd=reserved_cost_usd-$3, used_cost_usd=used_cost_usd+COALESCE($4,$3), updated_at=now()
       WHERE store_id=$1 AND allocation_id=ANY($2::uuid[])`,
    [storeId, [call.store_allocation_id, call.allocation_id], call.reserved_cost_usd, measuredCostUsd],
  );
}

async function settleExpiredCalls(client: PoolClient, storeId: string): Promise<void> {
  const expired = await client.query<ProviderCallRow>(
    `SELECT * FROM provider_call_reservations WHERE store_id=$1 AND usage_status='RESERVED'
     AND lease_expires_at<=clock_timestamp() FOR UPDATE`, [storeId],
  );
  for (const call of expired.rows) await settleHeldCall(client, storeId, call, null);
}

export async function settleAbandonedProviderCalls(pool: Pool, storeId: string): Promise<void> {
  await scopedStoreTransaction(pool, storeId, async (client) => {
    const lock = await client.query('SELECT 1 FROM provider_global_budget WHERE singleton FOR UPDATE');
    if (lock.rowCount) await settleExpiredCalls(client, storeId);
  });
}

/** true means this caller acquired the right to start exactly one provider request. */
export async function claimProviderAdmission(
  pool: Pool,
  params: {
    storeId: string;
    purpose: string;
    provider: DirectModelProvider;
    model: string;
    scopeKey: string;
    providerCallId: string;
    reservedCostUsd: number;
    timeoutMs: number;
  },
): Promise<boolean> {
  if (!Number.isFinite(params.reservedCostUsd) || params.reservedCostUsd <= 0) {
    throw AppError.forbidden('PROVIDER_PRICE_NOT_CONFIGURED');
  }
  const cost = Math.ceil(params.reservedCostUsd * 1_000_000) / 1_000_000;
  return scopedStoreTransaction(pool, params.storeId, async (client) => {
    const lock = await client.query('SELECT 1 FROM provider_global_budget WHERE singleton FOR UPDATE');
    if (!lock.rowCount) return false;
    await settleExpiredCalls(client, params.storeId);

    const global = await client.query(
      `SELECT 1 FROM provider_global_budget WHERE singleton AND expires_at>clock_timestamp()
       AND active_requests<max_concurrent AND used_cost_usd+reserved_cost_usd+$1<=max_cost_usd`, [cost],
    );
    if (!global.rowCount) return false;
    const ledger = await client.query<{ allocation_id: string; purpose: string }>(
      `SELECT allocation_id, purpose FROM provider_admission_ledger WHERE store_id=$1 AND
       (purpose='store_total' OR (purpose=$2 AND provider=$3 AND model=$4 AND scope_key=$5))
       AND authorized AND expires_at>clock_timestamp() AND active_requests<max_concurrent
       AND used_requests+active_requests<max_requests AND used_cost_usd+reserved_cost_usd+$6<=max_cost_usd
       ORDER BY allocation_id FOR UPDATE`,
      [params.storeId, params.purpose, params.provider, params.model, params.scopeKey, cost],
    );
    const store = ledger.rows.find((entry) => entry.purpose === 'store_total');
    const allocation = ledger.rows.find((entry) => entry.purpose === params.purpose && entry !== store);
    if (!store || !allocation) return false;
    const claimed = await client.query(
      `INSERT INTO provider_call_reservations (store_id,provider_call_id,allocation_id,store_allocation_id,
         reserved_cost_usd,lease_expires_at)
       VALUES ($1,$2,$3,$4,$5,clock_timestamp()+make_interval(secs=>$6))
       ON CONFLICT (store_id,provider_call_id) DO NOTHING`,
      [params.storeId, params.providerCallId, allocation.allocation_id,
        store.allocation_id, cost, Math.max(120, Math.ceil(params.timeoutMs / 1000) + 30)],
    );
    if (!claimed.rowCount) return false;
    await client.query(
      `UPDATE provider_global_budget SET active_requests=active_requests+1,
       reserved_cost_usd=reserved_cost_usd+$1 WHERE singleton`, [cost],
    );
    await client.query(
      `UPDATE provider_admission_ledger SET active_requests=active_requests+1,
       reserved_cost_usd=reserved_cost_usd+$3, updated_at=now()
       WHERE store_id=$1 AND allocation_id=ANY($2::uuid[])`,
      [params.storeId, [store.allocation_id, allocation.allocation_id], cost],
    );
    return true;
  });
}

export async function releaseProviderAdmission(pool: Pool, params: {
  storeId: string; providerCallId: string; measuredCostUsd: number | null;
}): Promise<void> {
  if (params.measuredCostUsd !== null && (!Number.isFinite(params.measuredCostUsd) || params.measuredCostUsd < 0)) {
    throw AppError.badRequest('INVALID_PROVIDER_USAGE');
  }
  await scopedStoreTransaction(pool, params.storeId, async (client) => {
    await client.query('SELECT 1 FROM provider_global_budget WHERE singleton FOR UPDATE');
    const call = (await client.query<ProviderCallRow>(
      `SELECT * FROM provider_call_reservations
       WHERE store_id=$1 AND provider_call_id=$2 AND usage_status='RESERVED' FOR UPDATE`,
      [params.storeId, params.providerCallId],
    )).rows[0];
    if (call) await settleHeldCall(client, params.storeId, call, params.measuredCostUsd);
  });
}
