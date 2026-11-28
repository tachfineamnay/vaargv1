import {
  customerSupportCaseViewSchema,
  customerSupportListResponseSchema,
  supportProposalListResponseSchema,
  type SupportCaseCategory,
  type SupportProposalPayload,
} from '@vaarg/shared';
import { accountCondition, type AccountResult } from './account-client';
import { StorefrontError, storefrontErrorFromResponse } from './errors';

/**
 * FL10 customer support client (`/api/account/support/*`). Identity comes only
 * from the HttpOnly visitor session (verified customer server-side).
 */
export type SupportResult<T> = AccountResult<T>;

async function call<T>(path: string, init: RequestInit, parse: (raw: unknown) => T): Promise<SupportResult<T>> {
  const fail = (error: StorefrontError): SupportResult<T> => ({ ok: false, error, condition: accountCondition(error) });
  let response: Response;
  try {
    response = await fetch(`/api/account/support${path}`, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch {
    return fail(new StorefrontError('network', 'Support service unreachable'));
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) return fail(storefrontErrorFromResponse(response.status, text));
  try {
    return { ok: true, data: parse(text ? JSON.parse(text) : null) };
  } catch {
    return fail(new StorefrontError('invalid_response', 'Support response failed contract validation', { status: response.status }));
  }
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
const key = (prefix: string) => `${prefix}-${globalThis.crypto.randomUUID()}`;
const view = (raw: unknown) => customerSupportCaseViewSchema.parse(raw);

export const listMySupportCases = () => call('', { headers: { accept: 'application/json' } }, (raw) => customerSupportListResponseSchema.parse(raw));
export const getMySupportCase = (id: string) => call(`/${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } }, view);
export const createMySupportCase = (input: { category: SupportCaseCategory; subject: string; message: string; orderId?: string }, idempotencyKey = key('case')) =>
  call('', post({ ...input, idempotencyKey }), view);
export const replyMySupportCase = (id: string, body: string) => call(`/${encodeURIComponent(id)}/replies`, post({ body, idempotencyKey: key('reply') }), view);
export const escalateMySupportCase = (id: string, expectedVersion: number, reason?: string) =>
  call(`/${encodeURIComponent(id)}/escalate`, post(reason ? { expectedVersion, reason } : { expectedVersion }), view);
export const reopenMySupportCase = (id: string, expectedVersion: number) => call(`/${encodeURIComponent(id)}/reopen`, post({ expectedVersion }), view);
export const listMySupportProposals = () => call('/proposals', { headers: { accept: 'application/json' } }, (raw) => supportProposalListResponseSchema.parse(raw));
export const confirmMySupportProposal = (proposalId: string, payload: SupportProposalPayload) => call('/proposals/confirm', post({ proposalId, payload }), view);
