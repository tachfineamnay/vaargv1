import type { Pool } from 'pg';
import type {
  AccountOrderDetail,
  AccountOrderSummary,
  AccountOverviewResponse,
  BrokerGetOrderStatusOutput,
  CustomerIntegrationStatus,
} from '@vaarg/shared';
import { readOrderSyncStatus } from './cdp.js';
import { CustomerAccountApiError, type CustomerAccountProfile } from './customer-account-api.js';
import {
  customerAccountClient,
  readAccountSessionState,
  resolveCustomerAccessToken,
  type CustomerIdentityDeps,
} from './identity.js';
import { CustomerAuthError } from './oidc.js';
import { scopedStoreTransaction } from '../commerce/scope.js';

/**
 * FL09 account read service. Every customer-facing read goes through the
 * verified account session → server-held access token → Customer Account API
 * (the customer's own authorization). No fallback to unverified data: when
 * the integration is not configured or lacks scope, honest statuses are
 * returned and the storefront keeps working without auth.
 */

export type AccountReadStatus = CustomerIntegrationStatus | 'REAUTH_REQUIRED' | 'ANONYMOUS';

export class AccountReadError extends Error {
  constructor(readonly code: 'ANONYMOUS' | 'REAUTH_REQUIRED' | 'NOT_CONFIGURED' | 'LIMITED_SCOPE' | 'UNAVAILABLE' | 'NOT_FOUND') {
    super(code);
  }
}

function mapError(error: unknown): AccountReadError {
  if (error instanceof AccountReadError) return error;
  if (error instanceof CustomerAuthError) {
    return new AccountReadError(error.code === 'TOKEN_REFRESH_FAILED' ? 'REAUTH_REQUIRED' : 'ANONYMOUS');
  }
  if (error instanceof CustomerAccountApiError) {
    if (error.code === 'UNAUTHORIZED') return new AccountReadError('REAUTH_REQUIRED');
    if (error.code === 'LIMITED_SCOPE') return new AccountReadError('LIMITED_SCOPE');
    if (error.code === 'NOT_FOUND') return new AccountReadError('NOT_FOUND');
    return new AccountReadError('UNAVAILABLE');
  }
  return new AccountReadError('UNAVAILABLE');
}

async function withAccessToken<T>(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
  action: (token: string, customerId: string) => Promise<T>,
): Promise<T> {
  if (!deps) throw new AccountReadError('NOT_CONFIGURED');
  try {
    const { accessToken, customerId } = await resolveCustomerAccessToken(pool, deps, { storeId, sessionId });
    return await action(accessToken, customerId);
  } catch (error) {
    const mapped = mapError(error);
    if (mapped.code === 'REAUTH_REQUIRED') {
      await scopedStoreTransaction(pool, storeId, async (client) => {
        await client.query(
          `UPDATE customer_account_sessions SET status='REAUTH_REQUIRED', updated_at=now()
           WHERE store_id=$1 AND session_id=$2 AND status='ACTIVE'`,
          [storeId, sessionId],
        );
      });
    }
    throw mapped;
  }
}

export async function readAccountOverview(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
): Promise<AccountOverviewResponse> {
  if (!deps) return { state: 'NOT_CONFIGURED', customer: null, personalization: null, ordersCoverage: null };
  const state = await readAccountSessionState(pool, storeId, sessionId);
  if (state.state === 'ANONYMOUS' || !state.customerId) {
    return { state: 'ANONYMOUS', customer: null, personalization: null, ordersCoverage: null };
  }
  const customerId = state.customerId;
  const personalization = await scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ granted: boolean }>(
      `SELECT granted FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2 AND purpose='personalization'`,
      [storeId, customerId],
    );
    return r.rows[0]?.granted ?? null;
  });
  const sync = await readOrderSyncStatus(pool, storeId);
  const coverageStatus: CustomerIntegrationStatus = !sync
    ? 'NOT_CONFIGURED'
    : sync.status === 'LIMITED_SCOPE'
      ? 'LIMITED_SCOPE'
      : sync.status === 'NOT_CONFIGURED'
        ? 'NOT_CONFIGURED'
        : sync.status === 'FAILED'
          ? 'UNAVAILABLE'
          : 'READY';
  const ordersCoverage = {
    status: coverageStatus,
    windowDays: sync?.window_days ?? null,
    syncedAt: sync?.synced_at?.toISOString() ?? null,
  };
  if (state.state === 'REAUTH_REQUIRED') {
    return { state: 'REAUTH_REQUIRED', customer: { customerId, displayName: null, email: null }, personalization, ordersCoverage };
  }
  let profile: CustomerAccountProfile | null = null;
  try {
    profile = await withAccessToken(pool, deps, storeId, sessionId, async (token) => (await customerAccountClient(deps)).readProfile(token));
  } catch (error) {
    if (error instanceof AccountReadError && error.code === 'REAUTH_REQUIRED') {
      return { state: 'REAUTH_REQUIRED', customer: { customerId, displayName: null, email: null }, personalization, ordersCoverage };
    }
    profile = null; // Provider temporarily unavailable: identity stays verified; PII simply not shown.
  }
  return {
    state: 'AUTHENTICATED',
    customer: { customerId, displayName: profile?.displayName ?? null, email: profile?.email ?? null },
    personalization,
    ordersCoverage,
  };
}

export async function listAccountOrders(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
  options: { first?: number; after?: string | null } = {},
): Promise<{ status: CustomerIntegrationStatus; source: 'CUSTOMER_ACCOUNT_API' | 'NONE'; orders: AccountOrderSummary[]; nextCursor: string | null }> {
  if (!deps) return { status: 'NOT_CONFIGURED', source: 'NONE', orders: [], nextCursor: null };
  try {
    const page = await withAccessToken(pool, deps, storeId, sessionId, async (token) =>
      (await customerAccountClient(deps)).listOrders(token, Math.min(Math.max(options.first ?? 20, 1), 50), options.after ?? null),
    );
    return { status: 'READY', source: 'CUSTOMER_ACCOUNT_API', orders: page.orders, nextCursor: page.nextCursor };
  } catch (error) {
    const mapped = mapError(error);
    if (mapped.code === 'LIMITED_SCOPE') return { status: 'LIMITED_SCOPE', source: 'NONE', orders: [], nextCursor: null };
    if (mapped.code === 'UNAVAILABLE') return { status: 'UNAVAILABLE', source: 'NONE', orders: [], nextCursor: null };
    throw mapped;
  }
}

/** Verified order detail/tracking; a foreign order GID resolves to NOT_FOUND (provider-enforced). */
export async function readAccountOrder(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
  orderGid: string,
): Promise<AccountOrderDetail> {
  const detail = await withAccessToken(pool, deps, storeId, sessionId, async (token) =>
    (await customerAccountClient(deps!)).readOrder(token, orderGid),
  );
  if (!detail) throw new AccountReadError('NOT_FOUND');
  return detail;
}

export async function listAccountAddresses(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
): Promise<{ status: CustomerIntegrationStatus; addresses: CustomerAccountProfile['addresses'] }> {
  if (!deps) return { status: 'NOT_CONFIGURED', addresses: [] };
  try {
    const profile = await withAccessToken(pool, deps, storeId, sessionId, async (token) => (await customerAccountClient(deps)).readProfile(token));
    return { status: 'READY', addresses: profile.addresses };
  } catch (error) {
    const mapped = mapError(error);
    if (mapped.code === 'LIMITED_SCOPE') return { status: 'LIMITED_SCOPE', addresses: [] };
    if (mapped.code === 'UNAVAILABLE') return { status: 'UNAVAILABLE', addresses: [] };
    throw mapped;
  }
}

/**
 * Read-only order status for the OrderTracking A2UI surface / ToolBroker.
 * Only the authenticated session's own orders are returned, through the
 * customer's own Customer Account API authorization.
 */
export async function readVerifiedOrderStatus(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  storeId: string,
  sessionId: string,
  input: { orderRef?: string; limit: number },
): Promise<BrokerGetOrderStatusOutput> {
  if (!deps) return { status: 'NOT_CONFIGURED', authenticated: false, orders: [] };
  const state = await readAccountSessionState(pool, storeId, sessionId);
  if (state.state !== 'AUTHENTICATED') return { status: 'READY', authenticated: false, orders: [] };
  try {
    const details = await withAccessToken(pool, deps, storeId, sessionId, async (token) => {
      const client = await customerAccountClient(deps);
      if (input.orderRef) {
        const d = await client.readOrder(token, input.orderRef);
        return d ? [d] : [];
      }
      const page = await client.listOrders(token, Math.min(Math.max(input.limit, 1), 5), null);
      const out: AccountOrderDetail[] = [];
      for (const summary of page.orders) {
        const d = await client.readOrder(token, summary.orderRef);
        if (d) out.push(d);
      }
      return out;
    });
    return {
      status: 'READY',
      authenticated: true,
      orders: details.slice(0, 5).map((d) => {
        const latest = d.fulfillments[0] ?? null;
        return {
          orderRef: d.orderRef,
          name: d.name,
          processedAt: d.processedAt,
          fulfillmentStatus: d.fulfillmentStatus,
          cancelled: d.cancelled,
          carrier: latest?.carrier ?? null,
          trackingNumber: latest?.trackingNumber ?? null,
          estimatedDeliveryAt: latest?.estimatedDeliveryAt ?? null,
          updatedAt: latest?.updatedAt ?? null,
        };
      }),
    };
  } catch (error) {
    const mapped = mapError(error);
    if (mapped.code === 'LIMITED_SCOPE') return { status: 'LIMITED_SCOPE', authenticated: true, orders: [] };
    if (mapped.code === 'REAUTH_REQUIRED' || mapped.code === 'ANONYMOUS') return { status: 'READY', authenticated: false, orders: [] };
    return { status: 'UNAVAILABLE', authenticated: true, orders: [] };
  }
}
