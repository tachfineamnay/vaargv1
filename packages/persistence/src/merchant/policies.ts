import type { Pool, PoolClient } from 'pg';
import {
  merchantPolicyDraftRequestSchema,
  merchantPolicySchema,
  merchantPolicyVerifyRequestSchema,
  policyResolutionSchema,
  type MerchantPolicy,
  type MerchantPolicyKind,
  type PolicyResolution,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, iso, merchantAudit, requirePermission, type MerchantPrincipal } from './access.js';

/**
 * Verified merchant policies. Support (human UI and agent) may only quote a
 * VERIFIED policy verbatim; a DRAFT is never shown to customers. When no
 * verified policy exists the answer is MISSING → human escalation. VAARG
 * never derives eligibility, deadlines or refund amounts from policy text.
 */

interface PolicyRow {
  policy_id: string;
  kind: MerchantPolicyKind;
  locale: string;
  version: number;
  status: 'DRAFT' | 'VERIFIED' | 'ARCHIVED';
  title: string;
  body: string;
  verified_at: Date | null;
  verified_by: string | null;
  created_at: Date;
}
const COLUMNS = 'policy_id, kind, locale, version, status, title, body, verified_at, verified_by, created_at';

function toPolicy(r: PolicyRow): MerchantPolicy {
  return merchantPolicySchema.parse({
    policyId: r.policy_id,
    kind: r.kind,
    locale: r.locale,
    version: r.version,
    status: r.status,
    title: r.title,
    body: r.body,
    verifiedAt: iso(r.verified_at),
    verifiedBy: r.verified_by,
    createdAt: r.created_at.toISOString(),
  });
}

export async function listMerchantPolicies(pool: Pool, principal: MerchantPrincipal, storeId: string): Promise<MerchantPolicy[]> {
  requirePermission(principal, storeId, 'settings:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<PolicyRow>(
      `SELECT ${COLUMNS} FROM merchant_policies WHERE store_id = $1 ORDER BY kind, locale, version DESC LIMIT 100`,
      [storeId],
    );
    return rows.rows.map(toPolicy);
  });
}

export async function draftMerchantPolicy(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown): Promise<MerchantPolicy> {
  requirePermission(principal, storeId, 'settings:write');
  const input = merchantPolicyDraftRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`policy:${storeId}:${input.kind}:${input.locale}`]);
    const row = await client.query<PolicyRow>(
      `INSERT INTO merchant_policies (store_id, kind, locale, version, status, title, body, created_by)
       VALUES ($1,$2::text,$3::text,(SELECT COALESCE(max(version),0)+1 FROM merchant_policies WHERE store_id=$1 AND kind=$2::text AND locale=$3::text),'DRAFT',$4,$5,$6)
       RETURNING ${COLUMNS}`,
      [storeId, input.kind, input.locale, input.title, input.body, principal.merchantUserId],
    );
    await merchantAudit(client, principal, 'settings.policy.drafted', 'merchant_policy', row.rows[0]!.policy_id, { kind: input.kind });
    return toPolicy(row.rows[0]!);
  });
}

/** Owner verification: the new version becomes the single VERIFIED one; the previous is archived. */
export async function verifyMerchantPolicy(pool: Pool, principal: MerchantPrincipal, storeId: string, policyId: string, raw: unknown): Promise<MerchantPolicy> {
  requirePermission(principal, storeId, 'settings:write');
  const input = merchantPolicyVerifyRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const current = await client.query<PolicyRow>(`SELECT ${COLUMNS} FROM merchant_policies WHERE store_id = $1 AND policy_id = $2 FOR UPDATE`, [storeId, policyId]);
    const p = current.rows[0];
    if (!p) throw new MerchantAccessError('NOT_FOUND');
    if (p.version !== input.expectedVersion || p.status !== 'DRAFT') throw new MerchantAccessError('CONFLICT');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`policy:${storeId}:${p.kind}:${p.locale}`]);
    await client.query(
      `UPDATE merchant_policies SET status = 'ARCHIVED', archived_at = now() WHERE store_id = $1 AND kind = $2 AND locale = $3 AND status = 'VERIFIED'`,
      [storeId, p.kind, p.locale],
    );
    const row = await client.query<PolicyRow>(
      `UPDATE merchant_policies SET status = 'VERIFIED', verified_at = now(), verified_by = $3 WHERE store_id = $1 AND policy_id = $2 RETURNING ${COLUMNS}`,
      [storeId, policyId, principal.merchantUserId],
    );
    await merchantAudit(client, principal, 'settings.policy.verified', 'merchant_policy', policyId, { kind: p.kind, version: p.version });
    return toPolicy(row.rows[0]!);
  });
}

export async function archiveMerchantPolicy(pool: Pool, principal: MerchantPrincipal, storeId: string, policyId: string): Promise<MerchantPolicy> {
  requirePermission(principal, storeId, 'settings:write');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<PolicyRow>(
      `UPDATE merchant_policies SET status = 'ARCHIVED', archived_at = now() WHERE store_id = $1 AND policy_id = $2 AND status <> 'ARCHIVED' RETURNING ${COLUMNS}`,
      [storeId, policyId],
    );
    if (!row.rows[0]) throw new MerchantAccessError('NOT_FOUND');
    await merchantAudit(client, principal, 'settings.policy.archived', 'merchant_policy', policyId, {});
    return toPolicy(row.rows[0]);
  });
}

/**
 * Resolve the VERIFIED policy for a kind: exact locale first, then English,
 * then any verified locale (still merchant-verified text). Otherwise MISSING.
 */
export async function resolveVerifiedPolicyTx(client: PoolClient, storeId: string, kind: MerchantPolicyKind, locale: string | null): Promise<PolicyResolution> {
  const lang = (locale ?? 'en').split('-')[0]!.toLowerCase();
  const row = await client.query<PolicyRow>(
    `SELECT ${COLUMNS} FROM merchant_policies WHERE store_id = $1 AND kind = $2 AND status = 'VERIFIED'
     ORDER BY (locale = $3) DESC, (locale = 'en') DESC, locale LIMIT 1`,
    [storeId, kind, lang],
  );
  const p = row.rows[0];
  if (!p) return policyResolutionSchema.parse({ status: 'MISSING', kind, escalation: 'HUMAN_REQUIRED' });
  return policyResolutionSchema.parse({
    status: 'VERIFIED',
    policy: { policyId: p.policy_id, kind: p.kind, locale: p.locale, version: p.version, title: p.title, body: p.body, verifiedAt: iso(p.verified_at) },
  });
}

export async function resolveVerifiedPolicy(pool: Pool, storeId: string, kind: MerchantPolicyKind, locale: string | null): Promise<PolicyResolution> {
  return scopedStoreTransaction(pool, storeId, (client) => resolveVerifiedPolicyTx(client, storeId, kind, locale));
}
