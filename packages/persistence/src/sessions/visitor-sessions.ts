import { eq, and, lt, sql } from 'drizzle-orm';
import { visitorSessions } from '../schema/experience.js';
import { generateSessionToken, hashToken } from '../auth/merchant-auth.js';
import type { AppDb } from '../db/client.js';

/** Default anonymous session lifetime (24h). */
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface VisitorSessionRecord {
  sessionId: string;
  storeId: string;
  customerId: string | null;
  status: string;
  context: string;
  expiresAt: Date;
  createdAt: Date;
}

/**
 * Create an anonymous visitor session scoped to a store. The raw token is
 * returned once; only its hash is stored.
 */
export async function createVisitorSession(
  db: AppDb,
  storeId: string,
  customerId: string | null = null,
  context: string = 'default',
  ttlMs: number = SESSION_TTL_MS,
): Promise<{ sessionId: string; token: string; expiresAt: Date }> {
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + ttlMs);

  const [session] = await db
    .insert(visitorSessions)
    .values({ storeId, customerId, tokenHash, context, expiresAt })
    .returning();

  return { sessionId: session!.sessionId, token, expiresAt };
}

/** Resolve a session by token hash within the store scope. */
export async function resolveVisitorSession(
  db: AppDb,
  storeId: string,
  token: string,
): Promise<VisitorSessionRecord | null> {
  const tokenHash = hashToken(token);
  const session = await db.query.visitorSessions.findFirst({
    where: and(
      eq(visitorSessions.storeId, storeId),
      eq(visitorSessions.tokenHash, tokenHash),
      eq(visitorSessions.status, 'active'),
      sql`${visitorSessions.expiresAt} > now()`,
    ),
  });
  if (!session) return null;

  return session;
}

/**
 * Rotate a session: revoke the old token and issue a fresh one. This is the
 * session rotation required for security (PRD §11).
 */
export async function rotateVisitorSession(
  db: AppDb,
  storeId: string,
  oldToken: string,
  ttlMs: number = SESSION_TTL_MS,
): Promise<{ sessionId: string; token: string; expiresAt: Date } | null> {
  const token = generateSessionToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + ttlMs);
  // Separate statements are intentional: acquire the session lock BEFORE the
  // unresolved-operation snapshot. An UPDATE predicate alone can retain a
  // pre-wait READ COMMITTED snapshot when another claimant only locked the row.
  const locked = await db.execute<{
    session_id: string;
  }>(sql`SELECT session_id FROM visitor_sessions
    WHERE store_id=${storeId} AND token_hash=${hashToken(oldToken)} AND status='active' AND expires_at>now() FOR UPDATE`);
  if (!locked.rows[0]) return null;
  const unresolved = await db.execute(sql`SELECT 1 FROM cart_operations WHERE store_id=${storeId}
    AND session_id=${locked.rows[0].session_id} AND status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED') LIMIT 1`);
  if (unresolved.rows.length) return null;
  const result = await db.execute<{ session_id: string }>(sql`
    WITH old AS (
      UPDATE visitor_sessions SET status = 'rotated', updated_at = now()
      WHERE store_id = ${storeId} AND token_hash = ${hashToken(oldToken)}
        AND status = 'active' AND expires_at > now()
        AND NOT EXISTS (SELECT 1 FROM cart_operations o WHERE o.store_id=visitor_sessions.store_id
          AND o.session_id=visitor_sessions.session_id AND o.status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED'))
      RETURNING session_id, store_id, customer_id, context
    )
    INSERT INTO visitor_sessions (store_id, customer_id, token_hash, context, expires_at, rotated_from)
    SELECT store_id, customer_id, ${tokenHash}, context, ${expiresAt}, session_id FROM old
    RETURNING session_id
  `);
  const session = result.rows[0];
  if (session) {
    // This function is called inside the existing store transaction. The old
    // session is locked by the rotation CTE; unrelated visitors cannot transfer.
    await db.execute(sql`UPDATE cart_links SET session_id=${session.session_id},updated_at=now()
      WHERE store_id=${storeId} AND session_id=(SELECT rotated_from FROM visitor_sessions
        WHERE store_id=${storeId} AND session_id=${session.session_id})`);
  }
  if (session)
    await db.execute(sql`INSERT INTO experience_revisions(store_id,session_id,state,context_version,expires_at)
    SELECT store_id,session_id,jsonb_build_object('cartRef',jsonb_build_object('cartId',cart_link_id::text,'revision',cart_version)),1,expires_at
    FROM cart_links WHERE store_id=${storeId} AND session_id=${session.session_id}
    ON CONFLICT(store_id,session_id) DO NOTHING`);
  return session ? { sessionId: session.session_id, token, expiresAt } : null;
}

/** Revoke a session by id (within store scope). */
export async function revokeVisitorSession(
  db: AppDb,
  storeId: string,
  sessionId: string,
): Promise<boolean> {
  const rows = await db
    .update(visitorSessions)
    .set({ status: 'revoked' })
    .where(and(eq(visitorSessions.storeId, storeId), eq(visitorSessions.sessionId, sessionId)))
    .returning({ sessionId: visitorSessions.sessionId });
  return rows.length > 0;
}

/** List expired sessions for cleanup (within store scope). */
export async function listExpiredSessions(
  db: AppDb,
  storeId: string,
): Promise<VisitorSessionRecord[]> {
  return db.query.visitorSessions.findMany({
    where: and(
      eq(visitorSessions.storeId, storeId),
      eq(visitorSessions.status, 'active'),
      lt(visitorSessions.expiresAt, new Date()),
    ),
  });
}
