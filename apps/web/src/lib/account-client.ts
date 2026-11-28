import {
  accountAddressesResponseSchema,
  accountCallbackResponseSchema,
  accountLoginStartResponseSchema,
  accountLogoutResponseSchema,
  accountMemoryDeleteResponseSchema,
  accountMemoryListResponseSchema,
  accountMemoryMutationResponseSchema,
  accountOrderDetailSchema,
  accountOrdersResponseSchema,
  accountOverviewResponseSchema,
  accountPersonalizationResponseSchema,
  accountPrivacyRequestListResponseSchema,
  accountExportResponseSchema,
  accountPrivacyRequestResponseSchema,
  type AccountDeclarePreferenceRequest,
} from '@vaarg/shared';
import { StorefrontError, storefrontErrorFromResponse } from './errors';

/**
 * Browser-side client for the FL09 customer-account BFF (`/api/account/*`).
 * Same-origin only; identity is never sent from the browser (the HttpOnly
 * visitor-session cookie is the only credential). Every response is parsed
 * against the shared contract; OAuth codes/tokens are never logged.
 */
export type AccountResult<T> = { ok: true; data: T } | { ok: false; error: StorefrontError; condition: AccountCondition };

/** UI-relevant failure classes derived from status + stable API error codes. */
export type AccountCondition =
  | 'NOT_CONFIGURED'
  | 'LIMITED_SCOPE'
  | 'REAUTH_REQUIRED'
  | 'SIGNED_OUT'
  | 'NOT_FOUND'
  | 'INVALID'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'ERROR';

export function accountCondition(error: StorefrontError): AccountCondition {
  const message = error.message;
  if (error.status === 503 && message === 'CUSTOMER_ACCOUNT_NOT_CONFIGURED') return 'NOT_CONFIGURED';
  if (error.status === 403 && message === 'LIMITED_SCOPE') return 'LIMITED_SCOPE';
  if (error.status === 401) return message === 'REAUTH_REQUIRED' ? 'REAUTH_REQUIRED' : 'SIGNED_OUT';
  if (error.status === 404) return 'NOT_FOUND';
  if (error.status === 409) return 'CONFLICT';
  if (error.status === 400 || error.status === 422) return 'INVALID';
  if (error.status === 503 || error.kind === 'network' || error.kind === 'timeout') return 'UNAVAILABLE';
  return 'ERROR';
}

async function call<T>(path: string, init: RequestInit, parse: (raw: unknown) => T): Promise<AccountResult<T>> {
  const fail = (error: StorefrontError): AccountResult<T> => ({ ok: false, error, condition: accountCondition(error) });
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch {
    return fail(new StorefrontError('network', 'Account service unreachable'));
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) return fail(storefrontErrorFromResponse(response.status, text));
  try {
    return { ok: true, data: parse(text ? JSON.parse(text) : null) };
  } catch {
    return fail(new StorefrontError('invalid_response', 'Account response failed contract validation', { status: response.status }));
  }
}

const readHeaders = { accept: 'application/json' };
const writeHeaders = { accept: 'application/json', 'content-type': 'application/json' };
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: writeHeaders, body: JSON.stringify(body) });

export const getAccountOverview = () =>
  call('/api/account', { headers: readHeaders }, (raw) => accountOverviewResponseSchema.parse(raw));

export const startAccountLogin = (returnPath?: string) =>
  call('/api/account/login', post(returnPath ? { returnPath } : {}), (raw) => accountLoginStartResponseSchema.parse(raw));

export const completeAccountLogin = (code: string, state: string) =>
  call('/api/account/callback', post({ code, state }), (raw) => accountCallbackResponseSchema.parse(raw));

export const logoutAccount = () =>
  call('/api/account/logout', { method: 'POST', headers: readHeaders }, (raw) => accountLogoutResponseSchema.parse(raw));

export const listAccountOrders = (after?: string) =>
  call(`/api/account/orders${after ? `?after=${encodeURIComponent(after)}` : ''}`, { headers: readHeaders }, (raw) =>
    accountOrdersResponseSchema.parse(raw),
  );

export const getAccountOrder = (orderId: string) => {
  if (!/^\d{1,20}$/.test(orderId)) {
    const error = new StorefrontError('not_found', 'ORDER_NOT_FOUND', { status: 404 });
    return Promise.resolve<AccountResult<never>>({ ok: false, error, condition: 'NOT_FOUND' });
  }
  return call(`/api/account/orders/${orderId}`, { headers: readHeaders }, (raw) => accountOrderDetailSchema.parse(raw));
};

export const listAccountAddresses = () =>
  call('/api/account/addresses', { headers: readHeaders }, (raw) => accountAddressesResponseSchema.parse(raw));

export const listAccountMemory = () =>
  call('/api/account/memory', { headers: readHeaders }, (raw) => accountMemoryListResponseSchema.parse(raw));

export const declareAccountPreference = (body: AccountDeclarePreferenceRequest) =>
  call('/api/account/memory', post(body), (raw) => accountMemoryMutationResponseSchema.parse(raw));

export const correctAccountMemory = (memoryId: string, body: { value: string; polarity: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL' }) =>
  call(`/api/account/memory/${encodeURIComponent(memoryId)}/correct`, post(body), (raw) =>
    accountMemoryMutationResponseSchema.parse(raw),
  );

export const deleteAccountMemory = (memoryId: string) =>
  call(`/api/account/memory/${encodeURIComponent(memoryId)}`, { method: 'DELETE', headers: readHeaders }, (raw) =>
    accountMemoryDeleteResponseSchema.parse(raw),
  );

export const setAccountPersonalization = (granted: boolean) =>
  call('/api/account/personalization', post({ granted }), (raw) => accountPersonalizationResponseSchema.parse(raw));

export const exportAccountData = () =>
  call('/api/account/export', { headers: readHeaders }, (raw) => accountExportResponseSchema.parse(raw));

export const listAccountPrivacyRequests = () =>
  call('/api/account/privacy-requests', { headers: readHeaders }, (raw) => accountPrivacyRequestListResponseSchema.parse(raw));

export const createAccountPrivacyRequest = (type: 'erasure' | 'rectification' | 'objection', detail?: string) =>
  call('/api/account/privacy-requests', post(detail ? { type, detail } : { type }), (raw) => accountPrivacyRequestResponseSchema.parse(raw));

/** Numeric order id for account URLs (the GID is rebuilt server-side). */
export function orderIdFromRef(orderRef: string): string | null {
  const match = /^gid:\/\/shopify\/Order\/(\d{1,20})$/.exec(orderRef);
  return match ? match[1]! : null;
}

/** Only same-origin relative account paths are followed after login. */
export function safeReturnPath(path: string | null | undefined): string {
  return path && /^\/(?!\/)[A-Za-z0-9/_-]{0,200}$/.test(path) ? path : '/account';
}
