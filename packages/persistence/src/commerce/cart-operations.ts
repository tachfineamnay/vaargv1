import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { scopedStoreTransaction } from './scope.js';
import { payloadHash } from '../services/idempotency.js';
import type { createCartReferenceCipher } from './cart-reference.js';

const scopeSchema = z.strictObject({
  storeId: z.uuid(),
  sessionId: z.uuid(),
  country: z.string().regex(/^[A-Z]{2}$/),
  language: z.string().regex(/^[A-Z]{2,3}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const inputSchema = z.strictObject({
  idempotencyKey: z.string().min(1).max(200),
  kind: z.enum(['CREATE', 'ADD', 'UPDATE', 'REMOVE', 'BUYER_IDENTITY', 'CLEAR']),
  payload: z.unknown(),
});
const warningsSchema = z
  .array(z.enum(['STOCK_CHANGED', 'PRICE_CHANGED', 'PROVIDER_WARNING']))
  .max(3);
type CartWarning = z.infer<typeof warningsSchema>[number];

/** Claims are persisted before dispatch; unresolved operations block conflicting writes. */
export async function claimCartOperation(
  pool: Pool,
  rawScope: unknown,
  rawInput: unknown,
): Promise<{
  status:
    | 'CLAIMED'
    | 'PENDING'
    | 'CONFLICT'
    | 'BUSY'
    | 'ALREADY_EXISTS'
    | 'NO_CART'
    | 'APPLIED'
    | 'REJECTED'
    | 'UNKNOWN'
    | 'RECONCILIATION_REQUIRED';
  operationId?: string;
  warnings?: CartWarning[];
}> {
  const scope = scopeSchema.parse(rawScope);
  const input = inputSchema.parse(rawInput);
  const hash = payloadHash({
    kind: input.kind,
    payload: input.payload,
    country: scope.country,
    language: scope.language,
    currency: scope.currency,
  });
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query<{ expires_at: Date }>(
      "SELECT expires_at FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at > now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) throw new Error('SESSION_NOT_ACTIVE');
    await client.query(
      `INSERT INTO cart_links (store_id,cart_link_id,session_id,country,language,currency,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (store_id,session_id) DO NOTHING`,
      [
        scope.storeId,
        randomUUID(),
        scope.sessionId,
        scope.country,
        scope.language,
        scope.currency,
        session.rows[0]!.expires_at,
      ],
    );
    const links = await client.query<{
      cart_link_id: string;
      cart_version: string;
      country: string;
      language: string;
      currency: string;
      has_reference: boolean;
    }>(
      'SELECT cart_link_id,cart_version,country,language,currency,provider_reference_ciphertext IS NOT NULL AS has_reference FROM cart_links WHERE store_id=$1 AND session_id=$2 FOR UPDATE',
      [scope.storeId, scope.sessionId],
    );
    const link = links.rows[0];
    if (
      !link ||
      link.country !== scope.country ||
      link.language !== scope.language ||
      link.currency !== scope.currency
    )
      throw new Error('CART_MARKET_MISMATCH');
    await client.query(
      "UPDATE cart_operations SET status='UNKNOWN',lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE store_id=$1 AND cart_link_id=$2 AND status='EXECUTING' AND lease_until<=now()",
      [scope.storeId, link.cart_link_id],
    );
    const prior = await client.query<{
      operation_id: string;
      payload_hash: string;
      outcome_warnings: string[];
      status:
        'PENDING' | 'EXECUTING' | 'APPLIED' | 'REJECTED' | 'UNKNOWN' | 'RECONCILIATION_REQUIRED';
    }>(
      'SELECT operation_id,payload_hash,status,outcome_warnings FROM cart_operations WHERE store_id=$1 AND session_id=$2 AND idempotency_key=$3',
      [scope.storeId, scope.sessionId, input.idempotencyKey],
    );
    if (prior.rows[0]) {
      const op = prior.rows[0];
      if (op.payload_hash !== hash) return { status: 'CONFLICT' };
      return {
        status: op.status === 'EXECUTING' ? 'PENDING' : op.status,
        operationId: op.operation_id,
        warnings: warningsSchema.parse(op.outcome_warnings),
      };
    }
    const busy = await client.query(
      "SELECT 1 FROM cart_operations WHERE store_id=$1 AND cart_link_id=$2 AND status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED')",
      [scope.storeId, link.cart_link_id],
    );
    if (busy.rowCount) return { status: 'BUSY' };
    if (input.kind === 'CREATE' && link.has_reference) return { status: 'ALREADY_EXISTS' };
    if (input.kind !== 'CREATE' && !link.has_reference) return { status: 'NO_CART' };
    const operationId = randomUUID();
    await client.query(
      `INSERT INTO cart_operations (store_id,operation_id,session_id,cart_link_id,idempotency_key,payload_hash,kind,status,expected_version,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING',$8,$9)`,
      [
        scope.storeId,
        operationId,
        scope.sessionId,
        link.cart_link_id,
        input.idempotencyKey,
        hash,
        input.kind,
        link.cart_version,
        session.rows[0]!.expires_at,
      ],
    );
    return { status: 'CLAIMED', operationId };
  });
}

/** PENDING may start once. A lost lease is always UNKNOWN, never replayed. */
export async function startCartOperation(
  pool: Pool,
  rawScope: unknown,
  rawOperationId: string,
  rawOwner: string,
): Promise<{ status: 'EXECUTING' | 'PENDING' | 'UNKNOWN' | 'UNAVAILABLE'; fence?: number }> {
  const scope = scopeSchema.parse(rawScope);
  const operationId = z.uuid().parse(rawOperationId);
  const owner = z.uuid().parse(rawOwner);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) throw new Error('SESSION_NOT_ACTIVE');
    const op = await client.query<{ status: string; expired: boolean }>(
      'SELECT status,coalesce(lease_until<=now(),false) AS expired FROM cart_operations o WHERE store_id=$1 AND session_id=$2 AND operation_id=$3 AND EXISTS (SELECT 1 FROM cart_links l WHERE l.store_id=o.store_id AND l.cart_link_id=o.cart_link_id AND l.country=$4 AND l.language=$5 AND l.currency=$6) FOR UPDATE',
      [scope.storeId, scope.sessionId, operationId, scope.country, scope.language, scope.currency],
    );
    if (!op.rows[0]) return { status: 'UNAVAILABLE' };
    if (op.rows[0].status === 'EXECUTING' && op.rows[0].expired) {
      await client.query(
        "UPDATE cart_operations SET status='UNKNOWN',lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE store_id=$1 AND operation_id=$2",
        [scope.storeId, operationId],
      );
      return { status: 'UNKNOWN' };
    }
    if (op.rows[0].status === 'UNKNOWN' || op.rows[0].status === 'RECONCILIATION_REQUIRED')
      return { status: 'UNKNOWN' };
    if (op.rows[0].status === 'EXECUTING') return { status: 'PENDING' };
    if (op.rows[0].status !== 'PENDING') return { status: 'UNAVAILABLE' };
    const started = await client.query<{ fence: string }>(
      "UPDATE cart_operations SET status='EXECUTING',fence=fence+1,lease_owner=$3,lease_until=now()+interval '30 seconds',updated_at=now() WHERE store_id=$1 AND operation_id=$2 RETURNING fence",
      [scope.storeId, operationId, owner],
    );
    return { status: 'EXECUTING', fence: Number(started.rows[0]!.fence) };
  });
}

/** Only the current unexpired execution may commit a provider outcome. */
export async function finishCartOperation(
  pool: Pool,
  rawScope: unknown,
  rawOperationId: string,
  rawOwner: string,
  rawFence: number,
  outcome:
    | { status: 'APPLIED'; providerReference?: string; warnings?: CartWarning[] }
    | { status: 'REJECTED' | 'UNKNOWN' },
  cipher: ReturnType<typeof createCartReferenceCipher>,
): Promise<boolean> {
  const scope = scopeSchema.parse(rawScope);
  const operationId = z.uuid().parse(rawOperationId);
  const owner = z.uuid().parse(rawOwner);
  const fence = z.number().int().positive().safe().parse(rawFence);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) return false;
    const operations = await client.query<{
      cart_link_id: string;
      kind: string;
      expected_version: string;
    }>(
      "SELECT cart_link_id,kind,expected_version FROM cart_operations o WHERE store_id=$1 AND session_id=$2 AND operation_id=$3 AND status='EXECUTING' AND lease_owner=$4 AND fence=$5 AND lease_until>now() AND EXISTS (SELECT 1 FROM cart_links l WHERE l.store_id=o.store_id AND l.cart_link_id=o.cart_link_id AND l.country=$6 AND l.language=$7 AND l.currency=$8) FOR UPDATE",
      [
        scope.storeId,
        scope.sessionId,
        operationId,
        owner,
        fence,
        scope.country,
        scope.language,
        scope.currency,
      ],
    );
    const operation = operations.rows[0];
    if (!operation) return false;
    if (outcome.status === 'APPLIED') {
      if ((operation.kind === 'CREATE') !== Boolean(outcome.providerReference))
        throw new Error('INVALID_CART_OUTCOME');
      const reference = outcome.providerReference
        ? cipher.encrypt(
            { storeId: scope.storeId, cartLinkId: operation.cart_link_id },
            outcome.providerReference,
          )
        : null;
      const updated = await client.query(
        `UPDATE cart_links SET cart_version=cart_version+1,updated_at=now(),
        provider_reference_ciphertext=COALESCE($4,provider_reference_ciphertext),provider_reference_nonce=COALESCE($5,provider_reference_nonce),
        provider_reference_tag=COALESCE($6,provider_reference_tag),key_version=COALESCE($7,key_version)
        WHERE store_id=$1 AND session_id=$2 AND cart_link_id=$3 AND cart_version=$8`,
        [
          scope.storeId,
          scope.sessionId,
          operation.cart_link_id,
          reference?.ciphertext ?? null,
          reference?.nonce ?? null,
          reference?.tag ?? null,
          reference?.keyVersion ?? null,
          operation.expected_version,
        ],
      );
      if (updated.rowCount !== 1) throw new Error('CART_VERSION_CONFLICT');
    }
    const warnings =
      outcome.status === 'APPLIED' ? warningsSchema.parse(outcome.warnings ?? []) : [];
    await client.query(
      'UPDATE cart_operations SET status=$3,outcome_warnings=$4,lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE store_id=$1 AND operation_id=$2',
      [scope.storeId, operationId, outcome.status, warnings],
    );
    if (outcome.status === 'APPLIED')
      await projectConfirmedCart(
        client,
        scope,
        operation.cart_link_id,
        Number(operation.expected_version) + 1,
      );
    return true;
  });
}

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Record opaque keyed digests before dispatch; no shopper text is retained here. */
export async function recordCartEffect(
  pool: Pool,
  rawScope: unknown,
  rawOperationId: string,
  rawOwner: string,
  rawFence: number,
  rawBaseline: string,
  rawExpected: string,
): Promise<boolean> {
  const scope = scopeSchema.parse(rawScope);
  const operationId = z.uuid().parse(rawOperationId);
  const owner = z.uuid().parse(rawOwner);
  const fence = z.number().int().positive().safe().parse(rawFence);
  const baseline = digestSchema.parse(rawBaseline);
  const expected = digestSchema.parse(rawExpected);
  if (baseline === expected) throw new Error('EFFECT_NOT_DISTINCT');
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) return false;
    const result = await client.query(
      `UPDATE cart_operations o SET baseline_effect_hash=$6,expected_effect_hash=$7,updated_at=now()
      WHERE o.store_id=$1 AND o.session_id=$2 AND o.operation_id=$3 AND o.lease_owner=$4 AND o.fence=$5 AND o.status='EXECUTING' AND o.lease_until>now()
        AND o.baseline_effect_hash IS NULL AND o.kind <> 'CREATE'
        AND EXISTS (SELECT 1 FROM cart_links l WHERE l.store_id=o.store_id AND l.cart_link_id=o.cart_link_id AND l.country=$8 AND l.language=$9 AND l.currency=$10)`,
      [
        scope.storeId,
        scope.sessionId,
        operationId,
        owner,
        fence,
        baseline,
        expected,
        scope.country,
        scope.language,
        scope.currency,
      ],
    );
    return result.rowCount === 1;
  });
}

/** Caller must derive observed digest from a fresh authoritative read, not user input. */
export async function reconcileCartOperation(
  pool: Pool,
  rawScope: unknown,
  rawOperationId: string,
  rawObserved: string,
): Promise<'APPLIED' | 'UNKNOWN'> {
  const scope = scopeSchema.parse(rawScope);
  const operationId = z.uuid().parse(rawOperationId);
  const observed = digestSchema.parse(rawObserved);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) throw new Error('SESSION_NOT_ACTIVE');
    const operations = await client.query<{
      cart_link_id: string;
      expected_version: string;
      baseline_effect_hash: string | null;
      expected_effect_hash: string | null;
    }>(
      `SELECT o.cart_link_id,o.expected_version,o.baseline_effect_hash,o.expected_effect_hash
      FROM cart_operations o JOIN cart_links l ON l.store_id=o.store_id AND l.cart_link_id=o.cart_link_id
      WHERE o.store_id=$1 AND o.session_id=$2 AND o.operation_id=$3 AND o.status IN ('UNKNOWN','RECONCILIATION_REQUIRED')
        AND l.country=$4 AND l.language=$5 AND l.currency=$6 FOR UPDATE OF o,l`,
      [scope.storeId, scope.sessionId, operationId, scope.country, scope.language, scope.currency],
    );
    const operation = operations.rows[0];
    if (
      !operation ||
      !operation.baseline_effect_hash ||
      !operation.expected_effect_hash ||
      operation.baseline_effect_hash === operation.expected_effect_hash ||
      operation.expected_effect_hash !== observed
    )
      return 'UNKNOWN';
    const update = await client.query(
      'UPDATE cart_links SET cart_version=cart_version+1,updated_at=now() WHERE store_id=$1 AND session_id=$2 AND cart_link_id=$3 AND cart_version=$4',
      [scope.storeId, scope.sessionId, operation.cart_link_id, operation.expected_version],
    );
    if (update.rowCount !== 1) return 'UNKNOWN';
    await client.query(
      "UPDATE cart_operations SET status='APPLIED',updated_at=now() WHERE store_id=$1 AND operation_id=$2",
      [scope.storeId, operationId],
    );
    await projectConfirmedCart(
      client,
      scope,
      operation.cart_link_id,
      Number(operation.expected_version) + 1,
    );
    return 'APPLIED';
  });
}

/** Server-only reference lookup. Never serialize this return value to a shopper. */
export async function readCartReference(
  pool: Pool,
  rawScope: unknown,
  cipher: ReturnType<typeof createCartReferenceCipher>,
): Promise<{
  cartLinkId: string;
  version: number;
  reference: string | null;
  pending: boolean;
} | null> {
  const scope = scopeSchema.parse(rawScope);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR SHARE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) throw new Error('SESSION_NOT_ACTIVE');
    const result = await client.query<{
      cart_link_id: string;
      cart_version: string;
      country: string;
      language: string;
      currency: string;
      provider_reference_ciphertext: Buffer | null;
      provider_reference_nonce: Buffer | null;
      provider_reference_tag: Buffer | null;
      key_version: string | null;
      pending: boolean;
    }>(
      `SELECT l.cart_link_id,l.cart_version,l.country,l.language,l.currency,l.provider_reference_ciphertext,l.provider_reference_nonce,l.provider_reference_tag,l.key_version,
      EXISTS (SELECT 1 FROM cart_operations o WHERE o.store_id=l.store_id AND o.cart_link_id=l.cart_link_id AND o.status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED')) AS pending
      FROM cart_links l WHERE l.store_id=$1 AND l.session_id=$2`,
      [scope.storeId, scope.sessionId],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (
      row.country !== scope.country ||
      row.language !== scope.language ||
      row.currency !== scope.currency
    )
      throw new Error('CART_MARKET_MISMATCH');
    const version = Number(row.cart_version);
    if (!Number.isSafeInteger(version)) throw new Error('INVALID_CART_VERSION');
    let reference: string | null = null;
    if (row.provider_reference_ciphertext) {
      if (!row.provider_reference_nonce || !row.provider_reference_tag || !row.key_version)
        throw new Error('INVALID_CART_REFERENCE');
      reference = cipher.decrypt(
        { storeId: scope.storeId, cartLinkId: row.cart_link_id },
        {
          ciphertext: row.provider_reference_ciphertext,
          nonce: row.provider_reference_nonce,
          tag: row.provider_reference_tag,
          keyVersion: row.key_version,
        },
      );
    }
    return { cartLinkId: row.cart_link_id, version, reference, pending: row.pending };
  });
}

/** Expire leases before read-back; never adopt or replay an executing worker. */
export async function cartRecoveryOperation(pool: Pool, rawScope: unknown): Promise<string | null> {
  const scope = scopeSchema.parse(rawScope);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) throw new Error('SESSION_NOT_ACTIVE');
    const links = await client.query<{ country: string; language: string; currency: string }>(
      'SELECT country,language,currency FROM cart_links WHERE store_id=$1 AND session_id=$2 FOR UPDATE',
      [scope.storeId, scope.sessionId],
    );
    const link = links.rows[0];
    if (
      link &&
      (link.country !== scope.country ||
        link.language !== scope.language ||
        link.currency !== scope.currency)
    )
      throw new Error('CART_MARKET_MISMATCH');
    await client.query(
      "UPDATE cart_operations SET status='UNKNOWN',lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE store_id=$1 AND session_id=$2 AND status='EXECUTING' AND lease_until<=now()",
      [scope.storeId, scope.sessionId],
    );
    // A PENDING row cannot have dispatched: startCartOperation is the sole
    // transition to execution. Fenced cancellation lets expired proposal intents
    // unblock without replaying a mutation or deleting its idempotency record.
    await client.query(
      "UPDATE cart_operations SET status='REJECTED',fence=fence+1,updated_at=now() WHERE store_id=$1 AND session_id=$2 AND status='PENDING' AND created_at<=now()-interval '30 seconds'",
      [scope.storeId, scope.sessionId],
    );
    const result = await client.query<{ operation_id: string }>(
      `SELECT o.operation_id FROM cart_operations o JOIN cart_links l USING(store_id,cart_link_id)
      WHERE o.store_id=$1 AND o.session_id=$2 AND l.country=$3 AND l.language=$4 AND l.currency=$5
      AND o.status IN ('UNKNOWN','RECONCILIATION_REQUIRED') AND o.kind<>'CREATE'`,
      [scope.storeId, scope.sessionId, scope.country, scope.language, scope.currency],
    );
    return result.rows[0]?.operation_id ?? null;
  });
}

/** Explicitly abandon an unreferenced empty CREATE, fencing out its former worker.
 * The orphan, if Shopify created one, is not recovered or claimed to be deleted. */
export async function abandonUnknownCartCreation(pool: Pool, rawScope: unknown): Promise<boolean> {
  const scope = scopeSchema.parse(rawScope);
  await cartRecoveryOperation(pool, scope);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
      [scope.storeId, scope.sessionId],
    );
    if (!session.rowCount) return false;
    const result = await client.query(
      `UPDATE cart_operations o SET status='REJECTED',fence=fence+1,lease_owner=NULL,lease_until=NULL,updated_at=now()
      FROM cart_links l WHERE o.store_id=$1 AND o.session_id=$2 AND o.kind='CREATE' AND o.status='UNKNOWN'
      AND l.store_id=o.store_id AND l.cart_link_id=o.cart_link_id AND l.provider_reference_ciphertext IS NULL
      AND l.country=$3 AND l.language=$4 AND l.currency=$5`,
      [scope.storeId, scope.sessionId, scope.country, scope.language, scope.currency],
    );
    return result.rowCount === 1;
  });
}

/** Essential transactional context only: no behavioral profiling or provider IDs.
 * Session lock is already held by the confirmed ledger transition. This version
 * bump invalidates stale composition CAS, independently of adaptive rendering. */
async function projectConfirmedCart(
  client: PoolClient,
  scope: z.infer<typeof scopeSchema>,
  cartId: string,
  revision: number,
) {
  await client.query(
    `INSERT INTO experience_revisions(store_id,session_id,state,context_version,expires_at)
    SELECT $1,$2,jsonb_build_object('cartRef',jsonb_build_object('cartId',$3::text,'revision',$4::bigint)),1,expires_at FROM visitor_sessions
    WHERE store_id=$1 AND session_id=$2
    ON CONFLICT(store_id,session_id) DO UPDATE SET
      state=jsonb_set(CASE WHEN experience_revisions.expires_at<=now() THEN '{}'::jsonb ELSE experience_revisions.state END,
        '{cartRef}',EXCLUDED.state->'cartRef'),context_version=experience_revisions.context_version+1,expires_at=GREATEST(experience_revisions.expires_at,EXCLUDED.expires_at),updated_at=now()
    WHERE (experience_revisions.state->'cartRef'->>'cartId') IS DISTINCT FROM $3
      OR COALESCE((experience_revisions.state->'cartRef'->>'revision')::bigint,-1)<$4`,
    [scope.storeId, scope.sessionId, cartId, revision],
  );
}
