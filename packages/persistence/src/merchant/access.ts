import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { permissionAllowedForRole, type MerchantRole, type Permission } from '@vaarg/shared';

/**
 * FL10 merchant authorization at the persistence boundary (defense in depth
 * behind the API guards). A principal is only ever built by the API from a
 * PostgreSQL-verified merchant session for the Host-resolved tenant; this
 * layer re-checks store ownership, role-derived permissions and purpose.
 */
export interface MerchantPrincipal {
  storeId: string;
  merchantUserId: string;
  role: MerchantRole;
}

export class MerchantAccessError extends Error {
  constructor(
    readonly code:
      | 'FORBIDDEN'
      | 'CROSS_STORE'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'INVALID'
      | 'INVALID_TRANSITION'
      | 'POLICY_REQUIRED',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MerchantAccessError';
  }
}

export function can(principal: MerchantPrincipal, permission: Permission): boolean {
  return permissionAllowedForRole(principal.role, permission);
}

export function requirePermission(principal: MerchantPrincipal, storeId: string, ...permissions: Permission[]): void {
  if (principal.storeId !== storeId) throw new MerchantAccessError('CROSS_STORE');
  for (const permission of permissions) {
    if (!can(principal, permission)) throw new MerchantAccessError('FORBIDDEN', `missing ${permission}`);
  }
}

/** Redacted operational audit: ids and counts only, never free text or PII. */
export async function merchantAudit(
  client: PoolClient,
  principal: MerchantPrincipal,
  action: string,
  targetType: string,
  targetId: string | null,
  metadata: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,$3,$4,$5,$6)`,
    [principal.storeId, `merchant:${principal.merchantUserId}`, action.slice(0, 120), targetType.slice(0, 120), targetId, JSON.stringify(metadata)],
  );
}

// ---------------------------------------------------------------------------
// Opaque keyset cursors (store-scoped queries; tampering only moves position)
// ---------------------------------------------------------------------------

export function encodeMerchantCursor(value: Record<string, string | number | null>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeMerchantCursor<T extends z.ZodType>(raw: string | undefined, schema: T): z.infer<T> | null {
  if (!raw) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    if (!parsed.success) throw new MerchantAccessError('INVALID', 'INVALID_CURSOR');
    return parsed.data;
  } catch (error) {
    if (error instanceof MerchantAccessError) throw error;
    throw new MerchantAccessError('INVALID', 'INVALID_CURSOR');
  }
}

export function stableHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
export const money = (amount: string | null | undefined, currencyCode: string) => ({ amount: normalizeDecimal(amount ?? '0'), currencyCode });

/** Normalize a PostgreSQL numeric string to a bounded exact decimal (max 6 fraction digits, no trailing zeros). */
export function normalizeDecimal(raw: string): string {
  const s = String(raw).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return '0';
  const [int, frac = ''] = s.split('.');
  const trimmed = frac.slice(0, 6).replace(/0+$/, '');
  const intPart = int!.replace(/^(-?)0+(?=\d)/, '$1');
  return trimmed ? `${intPart}.${trimmed}` : intPart;
}
