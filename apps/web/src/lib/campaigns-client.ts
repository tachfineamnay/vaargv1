import {
  campaignApproveRequestSchema,
  campaignContentUpdateRequestSchema,
  campaignCreateRequestSchema,
  campaignDetailSchema,
  campaignListResponseSchema,
  campaignMetricsSchema,
  campaignPrepareResponseSchema,
  campaignRecipientPageSchema,
  campaignTestSendRequestSchema,
  campaignTestSendResponseSchema,
  type CampaignContentBlock,
  type CampaignDetail,
  type CampaignListResponse,
  type CampaignMetrics,
  type CampaignPrepareResponse,
  type CampaignRecipientPage,
  type CampaignTestSendResponse,
  type VerifiedProductClaim,
} from '@vaarg/shared';
import { get, post, qs, type MerchantResult } from './merchant-client';

/**
 * FL11 Campaign Studio browser client (`/api/merchant/campaigns/*`). Every
 * response is validated against the shared contract before use; the API and
 * persistence layers independently re-check permissions, store scope and
 * approval binding.
 */

export const campaigns = {
  list: (): Promise<MerchantResult<CampaignListResponse>> => get('campaigns', campaignListResponseSchema.parse),
  detail: (id: string): Promise<MerchantResult<CampaignDetail>> => get(`campaigns/${id}`, campaignDetailSchema.parse),
  create: (body: unknown): Promise<MerchantResult<CampaignDetail>> => post('campaigns', body, campaignDetailSchema.parse),
  update: (id: string, body: unknown): Promise<MerchantResult<CampaignDetail>> => post(`campaigns/${id}`, body, campaignDetailSchema.parse),
  saveContent: (id: string, body: unknown): Promise<MerchantResult<unknown>> => post(`campaigns/${id}/content`, body, (raw) => raw),
  prepare: (id: string): Promise<MerchantResult<CampaignPrepareResponse>> => post(`campaigns/${id}/prepare`, null, campaignPrepareResponseSchema.parse),
  recipients: (id: string, cursor?: string): Promise<MerchantResult<CampaignRecipientPage>> => get(`campaigns/${id}/recipients${qs({ cursor })}`, campaignRecipientPageSchema.parse),
  metrics: (id: string): Promise<MerchantResult<CampaignMetrics>> => get(`campaigns/${id}/metrics`, campaignMetricsSchema.parse),
  approve: (id: string, body: unknown): Promise<MerchantResult<unknown>> => post(`campaigns/${id}/approvals`, body, (raw) => raw),
  schedule: (id: string, body: unknown): Promise<MerchantResult<unknown>> => post(`campaigns/${id}/schedule`, body, (raw) => raw),
  cancel: (id: string, reason: string | null): Promise<MerchantResult<unknown>> => post(`campaigns/${id}/cancel`, { reason }, (raw) => raw),
  dispatch: (id: string): Promise<MerchantResult<unknown>> => post(`campaigns/${id}/dispatch`, null, (raw) => raw),
  testSend: (id: string, body: unknown): Promise<MerchantResult<CampaignTestSendResponse>> => post(`campaigns/${id}/test-send`, body, campaignTestSendResponseSchema.parse),
  preview: (id: string, revision: number): Promise<MerchantResult<{ subject: string; html: string; text: string; revision: number; draftEngine: string }>> => get(`campaigns/${id}/preview${qs({ revision })}`, (raw) => raw as { subject: string; html: string; text: string; revision: number; draftEngine: string }),
} as const;

/** Local pre-validation only; the server re-validates everything. */
export function parseContentDraft(body: unknown): { ok: true } | { ok: false; message: string } {
  const parsed = campaignContentUpdateRequestSchema.safeParse(body);
  return parsed.success ? { ok: true } : { ok: false, message: parsed.error.issues[0]?.message ?? 'Invalid content' };
}

export function parseCreateDraft(body: unknown): { ok: true } | { ok: false; message: string } {
  const parsed = campaignCreateRequestSchema.safeParse(body);
  return parsed.success ? { ok: true } : { ok: false, message: parsed.error.issues[0]?.message ?? 'Invalid campaign' };
}

export function parseApprovalDraft(body: unknown): { ok: true } | { ok: false; message: string } {
  const parsed = campaignApproveRequestSchema.safeParse(body);
  return parsed.success ? { ok: true } : { ok: false, message: parsed.error.issues[0]?.message ?? 'Invalid approval' };
}

export function parseTestSendDraft(body: unknown): { ok: true } | { ok: false; message: string } {
  const parsed = campaignTestSendRequestSchema.safeParse(body);
  return parsed.success ? { ok: true } : { ok: false, message: parsed.error.issues[0]?.message ?? 'Invalid test send' };
}

export type { CampaignContentBlock, VerifiedProductClaim };
