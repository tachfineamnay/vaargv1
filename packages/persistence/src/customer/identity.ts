import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { generateSessionToken, hashToken } from '../auth/merchant-auth.js';
import { SESSION_TTL_MS } from '../sessions/visitor-sessions.js';
import {
  sha256Hex,
  subjectHash,
  type CustomerAccountReadyConfig,
  type CustomerTokenVault,
  type EncryptedSecret,
} from './config.js';
import {
  buildAuthorizationUrl,
  buildEndSessionUrl,
  CustomerAuthError,
  discoverCustomerAccount,
  exchangeAuthorizationCode,
  generatePkceMaterial,
  refreshCustomerTokens,
  verifyIdToken,
  type OidcFetcher,
} from './oidc.js';
import {
  createCustomerAccountApiClient,
  type CustomerAccountApiClient,
  type CustomerAccountProfile,
} from './customer-account-api.js';

/**
 * FL09 customer identity lifecycle on top of the existing visitor sessions:
 * login start (flow persisted with hashed state/nonce + encrypted PKCE
 * verifier, bound to the current visitor session), callback (single-use flow
 * consumption, token exchange, id_token verification, stable Shopify customer
 * id from the authenticated Customer Account API, identity binding, session
 * rotation = fixation prevention, encrypted token vault), token refresh and
 * logout. Identity is NEVER derived from email, name, chat, checkout redirects
 * or webhooks.
 */

export const AUTH_FLOW_TTL_MS = 10 * 60 * 1000;

export interface CustomerIdentityDeps {
  config: CustomerAccountReadyConfig;
  vault: CustomerTokenVault;
  fetcher?: OidcFetcher;
  now?: () => number;
  /** Test seam / alternative transport for the Customer Account GraphQL API. */
  customerApi?: CustomerAccountApiClient;
}

const returnPathSchema = z.string().regex(/^\/(?!\/)[A-Za-z0-9/_-]{0,200}$/).catch('/account');

function nowOf(deps: CustomerIdentityDeps): number {
  return deps.now ? deps.now() : Date.now();
}

async function customerApiOf(deps: CustomerIdentityDeps): Promise<CustomerAccountApiClient> {
  if (deps.customerApi) return deps.customerApi;
  const discovery = await discoverCustomerAccount(deps.config, deps.fetcher, nowOf(deps));
  if (!discovery.graphqlApi) throw new CustomerAuthError('CUSTOMER_API_FAILED');
  return createCustomerAccountApiClient({
    graphqlApi: discovery.graphqlApi,
    trustedHosts: deps.config.trustedEndpointHosts,
    origin: deps.config.storefrontOrigin,
    ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
  });
}

function secretColumns(value: EncryptedSecret) {
  return [value.ciphertext, value.nonce, value.tag] as const;
}

async function requireActiveSession(client: PoolClient, storeId: string, sessionId: string) {
  const row = await client.query<{ customer_id: string | null }>(
    `SELECT customer_id FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE`,
    [storeId, sessionId],
  );
  if (!row.rows[0]) throw new CustomerAuthError('SESSION_MISMATCH');
  return row.rows[0];
}

/** Start Authorization Code + PKCE. Returns the provider authorization URL. */
export async function startCustomerLogin(
  pool: Pool,
  deps: CustomerIdentityDeps,
  input: { storeId: string; sessionId: string; returnPath?: string; locale?: string },
): Promise<{ authorizationUrl: string; flowId: string; expiresAt: Date }> {
  const discovery = await discoverCustomerAccount(deps.config, deps.fetcher, nowOf(deps));
  const material = generatePkceMaterial();
  const flowId = randomUUID();
  const created = new Date(nowOf(deps));
  const expiresAt = new Date(created.getTime() + AUTH_FLOW_TTL_MS);
  const verifier = deps.vault.encrypt(input.storeId, 'pkce_verifier', flowId, material.codeVerifier);
  await scopedStoreTransaction(pool, input.storeId, async (client) => {
    await requireActiveSession(client, input.storeId, input.sessionId);
    await client.query(
      `INSERT INTO customer_account_auth_flows (store_id, flow_id, session_id, state_hash, nonce_hash,
         verifier_ciphertext, verifier_nonce, verifier_tag, key_version, issuer, return_path, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        input.storeId, flowId, input.sessionId, sha256Hex(material.state), sha256Hex(material.nonce),
        ...secretColumns(verifier), verifier.keyVersion, deps.config.issuer,
        returnPathSchema.parse(input.returnPath ?? '/account'), created, expiresAt,
      ],
    );
  });
  return {
    authorizationUrl: buildAuthorizationUrl(deps.config, discovery, material, input.locale),
    flowId,
    expiresAt,
  };
}

interface ConsumedFlow {
  flowId: string;
  nonceHash: string;
  verifier: string;
  returnPath: string;
}

/** Single-use consumption: the flow is marked CONSUMED before any network call. */
async function consumeFlow(
  pool: Pool,
  deps: CustomerIdentityDeps,
  storeId: string,
  sessionId: string,
  state: string,
): Promise<ConsumedFlow> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new CustomerAuthError('STATE_INVALID');
  const outcome = await scopedStoreTransaction(pool, storeId, async (client) => {
    const found = await client.query<{
      flow_id: string; session_id: string; status: string; expires_at: Date; nonce_hash: string;
      verifier_ciphertext: Buffer; verifier_nonce: Buffer; verifier_tag: Buffer; key_version: string; return_path: string; issuer: string;
    }>(
      `SELECT flow_id, session_id, status, expires_at, nonce_hash, verifier_ciphertext, verifier_nonce, verifier_tag,
              key_version, return_path, issuer
       FROM customer_account_auth_flows WHERE store_id=$1 AND state_hash=$2 FOR UPDATE`,
      [storeId, sha256Hex(state)],
    );
    const flow = found.rows[0];
    if (!flow) return { error: 'STATE_INVALID' as const };
    if (flow.status !== 'PENDING') return { error: 'STATE_REPLAYED' as const };
    const mark = async (status: string, code: string | null) =>
      client.query(
        `UPDATE customer_account_auth_flows SET status=$3, failure_code=$4, consumed_at=now() WHERE store_id=$1 AND flow_id=$2`,
        [storeId, flow.flow_id, status, code],
      );
    if (flow.expires_at.getTime() <= nowOf(deps)) {
      await mark('EXPIRED', 'FLOW_EXPIRED');
      return { error: 'FLOW_EXPIRED' as const };
    }
    if (flow.session_id !== sessionId) {
      // A flow started in another browser/session can never complete here.
      await mark('FAILED', 'SESSION_MISMATCH');
      return { error: 'SESSION_MISMATCH' as const };
    }
    if (flow.issuer !== deps.config.issuer) {
      await mark('FAILED', 'ISSUER_MISMATCH');
      return { error: 'ISSUER_MISMATCH' as const };
    }
    await mark('CONSUMED', null);
    return { flow };
  });
  if ('error' in outcome) throw new CustomerAuthError(outcome.error);
  const flow = outcome.flow;
  return {
    flowId: flow.flow_id,
    nonceHash: flow.nonce_hash,
    returnPath: flow.return_path,
    verifier: deps.vault.decrypt(storeId, 'pkce_verifier', flow.flow_id, {
      keyVersion: flow.key_version,
      ciphertext: flow.verifier_ciphertext,
      nonce: flow.verifier_nonce,
      tag: flow.verifier_tag,
    }),
  };
}

export interface CompletedCustomerLogin {
  customerId: string;
  sessionId: string;
  /** New visitor session token (rotation); the pre-login token is dead. */
  sessionToken: string;
  sessionExpiresAt: Date;
  previousSessionId: string;
  returnPath: string;
  profile: CustomerAccountProfile;
  linkedOrders: number;
}

/**
 * Callback: verify everything, then atomically bind identity, rotate the
 * visitor session (fixation prevention, cart continuity only for the same
 * verified browser session) and store encrypted tokens.
 */
export async function completeCustomerLogin(
  pool: Pool,
  deps: CustomerIdentityDeps,
  input: { storeId: string; sessionId: string; code: string; state: string },
): Promise<CompletedCustomerLogin> {
  const flow = await consumeFlow(pool, deps, input.storeId, input.sessionId, input.state);
  const discovery = await discoverCustomerAccount(deps.config, deps.fetcher, nowOf(deps));
  const tokens = await exchangeAuthorizationCode(deps.config, discovery, input.code, flow.verifier, deps.fetcher, nowOf(deps));
  if (!tokens.idToken) throw new CustomerAuthError('INVALID_ID_TOKEN');
  const claims = await verifyIdToken(
    tokens.idToken,
    { issuer: deps.config.issuer, clientId: deps.config.clientId, nonceSha256: flow.nonceHash, jwksUri: discovery.jwksUri },
    deps.fetcher,
    nowOf(deps),
  );
  const api = await customerApiOf(deps);
  let profile: CustomerAccountProfile;
  try {
    profile = await api.readProfile(tokens.accessToken);
  } catch {
    throw new CustomerAuthError('CUSTOMER_API_FAILED');
  }
  const accountSessionId = randomUUID();
  const access = deps.vault.encrypt(input.storeId, 'access_token', accountSessionId, tokens.accessToken);
  const idToken = deps.vault.encrypt(input.storeId, 'id_token', accountSessionId, tokens.idToken);
  const refresh = tokens.refreshToken
    ? deps.vault.encrypt(input.storeId, 'refresh_token', accountSessionId, tokens.refreshToken)
    : null;
  const newToken = generateSessionToken();
  const sessionExpiresAt = new Date(nowOf(deps) + SESSION_TTL_MS);

  const bound = await scopedStoreTransaction(pool, input.storeId, async (client) => {
    const session = await requireActiveSession(client, input.storeId, input.sessionId);
    // Customer projection keyed ONLY by the stable Shopify customer id.
    const customer = await client.query<{ customer_id: string; status: string }>(
      `INSERT INTO customers (store_id, external_id, status) VALUES ($1,$2,'active')
       ON CONFLICT (store_id, external_id) DO UPDATE SET updated_at=now()
       RETURNING customer_id, status`,
      [input.storeId, profile.customerGid],
    );
    const customerId = customer.rows[0]!.customer_id;
    if (customer.rows[0]!.status !== 'active') throw new CustomerAuthError('ERASED_SUBJECT');
    const erased = await client.query(
      `SELECT 1 FROM privacy_erasure_tombstones WHERE store_id=$1 AND subject_kind='CUSTOMER' AND subject_hash=$2`,
      [input.storeId, subjectHash(input.storeId, 'CUSTOMER', customerId)],
    );
    if (erased.rowCount) throw new CustomerAuthError('ERASED_SUBJECT');
    if (session.customer_id && session.customer_id !== customerId) {
      // Never silently swap identities on an authenticated session.
      throw new CustomerAuthError('IDENTITY_CONFLICT');
    }
    const identity = await client.query<{ customer_id: string }>(
      `INSERT INTO customer_identities (store_id, customer_id, issuer, subject, verified, verified_at, last_login_at)
       VALUES ($1,$2,$3,$4,true,now(),now())
       ON CONFLICT (store_id, issuer, subject) DO UPDATE SET verified=true, last_login_at=now()
       RETURNING customer_id`,
      [input.storeId, customerId, deps.config.issuer, claims.sub],
    );
    if (identity.rows[0]!.customer_id !== customerId) throw new CustomerAuthError('IDENTITY_CONFLICT');
    await client.query(
      `INSERT INTO customer_profiles (store_id, customer_id, shopify_customer_gid, first_verified_at, last_seen_at)
       VALUES ($1,$2,$3,now(),now())
       ON CONFLICT (store_id, customer_id) DO UPDATE SET last_seen_at=now(), updated_at=now(),
         first_verified_at=COALESCE(customer_profiles.first_verified_at, now())`,
      [input.storeId, customerId, profile.customerGid],
    );
    const pending = await client.query(
      `SELECT 1 FROM cart_operations WHERE store_id=$1 AND session_id=$2
         AND status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED') LIMIT 1`,
      [input.storeId, input.sessionId],
    );
    if (pending.rowCount) throw new CustomerAuthError('SESSION_MISMATCH', 'CART_OPERATION_UNRESOLVED');
    // Rotation: old token dies, a fresh customer-bound session is issued.
    await client.query(
      `UPDATE visitor_sessions SET status='rotated', updated_at=now() WHERE store_id=$1 AND session_id=$2`,
      [input.storeId, input.sessionId],
    );
    const created = await client.query<{ session_id: string }>(
      `INSERT INTO visitor_sessions (store_id, customer_id, token_hash, context, expires_at, rotated_from)
       SELECT store_id, $3, $4, 'account', $5, session_id FROM visitor_sessions WHERE store_id=$1 AND session_id=$2
       RETURNING session_id`,
      [input.storeId, input.sessionId, customerId, hashToken(newToken), sessionExpiresAt],
    );
    const newSessionId = created.rows[0]!.session_id;
    // Verified continuity: the cart of THIS browser session follows the login.
    await client.query(
      `UPDATE cart_links SET session_id=$3, customer_id=$4, updated_at=now() WHERE store_id=$1 AND session_id=$2`,
      [input.storeId, input.sessionId, newSessionId, customerId],
    );
    await client.query(
      `INSERT INTO experience_revisions (store_id, session_id, state, context_version, experience_revision, expires_at)
       SELECT store_id, $3, state, context_version, experience_revision, expires_at FROM experience_revisions
       WHERE store_id=$1 AND session_id=$2 ON CONFLICT (store_id, session_id) DO NOTHING`,
      [input.storeId, input.sessionId, newSessionId],
    );
    await client.query(
      `UPDATE customer_account_sessions SET status='REVOKED', revoked_at=now(), updated_at=now()
       WHERE store_id=$1 AND session_id=$2 AND status='ACTIVE'`,
      [input.storeId, input.sessionId],
    );
    await client.query(
      `INSERT INTO customer_account_sessions (store_id, account_session_id, session_id, customer_id, issuer, subject,
         access_ciphertext, access_nonce, access_tag, refresh_ciphertext, refresh_nonce, refresh_tag,
         id_token_ciphertext, id_token_nonce, id_token_tag, key_version, granted_scopes, access_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        input.storeId, accountSessionId, newSessionId, customerId, deps.config.issuer, claims.sub,
        ...secretColumns(access),
        refresh?.ciphertext ?? null, refresh?.nonce ?? null, refresh?.tag ?? null,
        ...secretColumns(idToken), deps.vault.keyVersion, tokens.scope.slice(0, 1000), tokens.expiresAt,
      ],
    );
    const linked = await linkVerifiedCustomerOrders(client, input.storeId, customerId, profile.customerGid);
    await client.query(
      `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
       VALUES ($1,$2,'ACCOUNT_LINKED',$3,$4,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
      [input.storeId, customerId, deps.config.issuer, `account_linked:${customerId}:${claims.sub}`],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata)
       VALUES ($1,$2,'customer.login',$3,$4,$5)`,
      [input.storeId, `visitor:${input.sessionId}`, 'customer', customerId, JSON.stringify({ rotatedTo: newSessionId, linkedOrders: linked })],
    );
    return { customerId, newSessionId, linked };
  });
  return {
    customerId: bound.customerId,
    sessionId: bound.newSessionId,
    sessionToken: newToken,
    sessionExpiresAt,
    previousSessionId: input.sessionId,
    returnPath: returnPathSchema.parse(flow.returnPath),
    profile,
    linkedOrders: bound.linked,
  };
}

/**
 * Associate projected orders to a verified customer by the stable Shopify
 * customer id only. Orders erased/redacted or older than an erasure tombstone
 * are never re-associated.
 */
export async function linkVerifiedCustomerOrders(
  client: PoolClient,
  storeId: string,
  customerId: string,
  customerGid: string,
): Promise<number> {
  const verified = await client.query(
    `SELECT 1 FROM customer_identities WHERE store_id=$1 AND customer_id=$2 AND verified LIMIT 1`,
    [storeId, customerId],
  );
  if (!verified.rowCount) return 0;
  const result = await client.query(
    `UPDATE customer_orders o SET customer_id=$2
     WHERE o.store_id=$1 AND o.shopify_customer_gid=$3 AND o.customer_id IS NULL AND o.redacted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.store_id=o.store_id
         AND t.subject_kind='SHOPIFY_CUSTOMER' AND t.subject_hash=$4 AND o.provider_updated_at <= t.erased_at)`,
    [storeId, customerId, customerGid, subjectHash(storeId, 'SHOPIFY_CUSTOMER', customerGid)],
  );
  return result.rowCount ?? 0;
}

export interface AccountSessionState {
  state: 'ANONYMOUS' | 'AUTHENTICATED' | 'REAUTH_REQUIRED';
  customerId: string | null;
  accountSessionId: string | null;
}

export async function readAccountSessionState(
  pool: Pool,
  storeId: string,
  sessionId: string,
): Promise<AccountSessionState> {
  return scopedStoreTransaction(pool, storeId, (client) => readAccountSessionStateTx(client, storeId, sessionId));
}

/**
 * Authoritative account-session state for a visitor session. AUTHENTICATED
 * requires an ACTIVE account session bound to the same customer as the
 * visitor session, an active customer projection, and a usable credential
 * (unexpired access token or a refresh token). Anything else is
 * REAUTH_REQUIRED (credential no longer usable) or ANONYMOUS (revoked,
 * erased, expired or never linked) — callers must not read private
 * customer context in either case.
 */
export async function readAccountSessionStateTx(
  client: PoolClient,
  storeId: string,
  sessionId: string,
): Promise<AccountSessionState> {
  const row = await client.query<{ customer_id: string | null; account_session_id: string | null; status: string | null; usable: boolean | null }>(
    `SELECT v.customer_id, a.account_session_id, a.status,
            (a.access_expires_at > now() OR a.refresh_ciphertext IS NOT NULL) AS usable
     FROM visitor_sessions v
     JOIN customers c ON c.store_id=v.store_id AND c.customer_id=v.customer_id AND c.status='active'
     LEFT JOIN customer_account_sessions a ON a.store_id=v.store_id AND a.session_id=v.session_id
       AND a.customer_id=v.customer_id AND a.status IN ('ACTIVE','REAUTH_REQUIRED')
     WHERE v.store_id=$1 AND v.session_id=$2 AND v.status='active' AND v.expires_at>now()
     ORDER BY a.created_at DESC NULLS LAST LIMIT 1`,
    [storeId, sessionId],
  );
  const r = row.rows[0];
  if (!r || !r.customer_id || !r.account_session_id) return { state: 'ANONYMOUS', customerId: null, accountSessionId: null };
  return {
    state: r.status === 'ACTIVE' && r.usable === true ? 'AUTHENTICATED' : 'REAUTH_REQUIRED',
    customerId: r.customer_id,
    accountSessionId: r.account_session_id,
  };
}

/**
 * Return a usable access token for the session's verified customer, refreshing
 * under a row lock when expired. Without a refresh token the session moves to
 * REAUTH_REQUIRED (Shopify only issues refresh tokens to some client types).
 */
export async function resolveCustomerAccessToken(
  pool: Pool,
  deps: CustomerIdentityDeps,
  input: { storeId: string; sessionId: string },
): Promise<{ customerId: string; accessToken: string }> {
  const loaded = await scopedStoreTransaction(pool, input.storeId, async (client) => {
    const row = await client.query<{
      account_session_id: string; customer_id: string; access_ciphertext: Buffer; access_nonce: Buffer; access_tag: Buffer;
      refresh_ciphertext: Buffer | null; refresh_nonce: Buffer | null; refresh_tag: Buffer | null; key_version: string;
      access_expires_at: Date; token_version: number;
    }>(
      `SELECT a.account_session_id, a.customer_id, a.access_ciphertext, a.access_nonce, a.access_tag, a.refresh_ciphertext,
              a.refresh_nonce, a.refresh_tag, a.key_version, a.access_expires_at, a.token_version
       FROM customer_account_sessions a JOIN visitor_sessions v ON v.store_id=a.store_id AND v.session_id=a.session_id
       WHERE a.store_id=$1 AND a.session_id=$2 AND a.status='ACTIVE' AND v.status='active' AND v.expires_at>now()
         AND v.customer_id=a.customer_id
       FOR UPDATE OF a`,
      [input.storeId, input.sessionId],
    );
    const r = row.rows[0];
    if (!r) return null;
    const ref = r.account_session_id;
    const read = (purpose: 'access_token' | 'refresh_token', c: Buffer, n: Buffer, t: Buffer) =>
      deps.vault.decrypt(input.storeId, purpose, ref, { keyVersion: r.key_version, ciphertext: c, nonce: n, tag: t });
    if (r.access_expires_at.getTime() - 30_000 > nowOf(deps)) {
      return { customerId: r.customer_id, accessToken: read('access_token', r.access_ciphertext, r.access_nonce, r.access_tag) };
    }
    if (!r.refresh_ciphertext || !r.refresh_nonce || !r.refresh_tag) {
      await client.query(
        `UPDATE customer_account_sessions SET status='REAUTH_REQUIRED', updated_at=now() WHERE store_id=$1 AND account_session_id=$2`,
        [input.storeId, ref],
      );
      return { reauth: true as const };
    }
    const discovery = await discoverCustomerAccount(deps.config, deps.fetcher, nowOf(deps));
    let refreshed;
    try {
      refreshed = await refreshCustomerTokens(
        deps.config, discovery, read('refresh_token', r.refresh_ciphertext, r.refresh_nonce, r.refresh_tag), deps.fetcher, nowOf(deps),
      );
    } catch {
      await client.query(
        `UPDATE customer_account_sessions SET status='REAUTH_REQUIRED', updated_at=now() WHERE store_id=$1 AND account_session_id=$2`,
        [input.storeId, ref],
      );
      return { reauth: true as const };
    }
    const access = deps.vault.encrypt(input.storeId, 'access_token', ref, refreshed.accessToken);
    const nextRefresh = refreshed.refreshToken
      ? deps.vault.encrypt(input.storeId, 'refresh_token', ref, refreshed.refreshToken)
      : null;
    await client.query(
      `UPDATE customer_account_sessions SET access_ciphertext=$3, access_nonce=$4, access_tag=$5,
         refresh_ciphertext=COALESCE($6, refresh_ciphertext), refresh_nonce=COALESCE($7, refresh_nonce), refresh_tag=COALESCE($8, refresh_tag),
         access_expires_at=$9, token_version=token_version+1, updated_at=now()
       WHERE store_id=$1 AND account_session_id=$2`,
      [input.storeId, ref, ...secretColumns(access), nextRefresh?.ciphertext ?? null, nextRefresh?.nonce ?? null, nextRefresh?.tag ?? null, refreshed.expiresAt],
    );
    return { customerId: r.customer_id, accessToken: refreshed.accessToken };
  });
  if (!loaded) throw new CustomerAuthError('SESSION_MISMATCH', 'NOT_AUTHENTICATED');
  if ('reauth' in loaded) throw new CustomerAuthError('TOKEN_REFRESH_FAILED', 'REAUTH_REQUIRED');
  return loaded;
}

/**
 * Logout: revoke the account session and the visitor session atomically.
 * Returns the provider end-session URL (id_token_hint) when available.
 */
export async function logoutCustomer(
  pool: Pool,
  deps: CustomerIdentityDeps | null,
  input: { storeId: string; sessionId: string; postLogoutRedirectUri: string },
): Promise<{ customerId: string | null; endSessionUrl: string | null }> {
  const revoked = await scopedStoreTransaction(pool, input.storeId, async (client) => {
    const row = await client.query<{
      account_session_id: string; customer_id: string; id_token_ciphertext: Buffer; id_token_nonce: Buffer; id_token_tag: Buffer; key_version: string;
    }>(
      `UPDATE customer_account_sessions SET status='REVOKED', revoked_at=now(), updated_at=now()
       WHERE store_id=$1 AND session_id=$2 AND status IN ('ACTIVE','REAUTH_REQUIRED')
       RETURNING account_session_id, customer_id, id_token_ciphertext, id_token_nonce, id_token_tag, key_version`,
      [input.storeId, input.sessionId],
    );
    const session = await client.query<{ customer_id: string | null }>(
      `UPDATE visitor_sessions SET status='revoked', updated_at=now() WHERE store_id=$1 AND session_id=$2 RETURNING customer_id`,
      [input.storeId, input.sessionId],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id) VALUES ($1,$2,'customer.logout','visitor_session',$3)`,
      [input.storeId, `visitor:${input.sessionId}`, input.sessionId],
    );
    return { account: row.rows[0] ?? null, customerId: session.rows[0]?.customer_id ?? null };
  });
  let endSessionUrl: string | null = null;
  if (deps && revoked.account) {
    try {
      const idToken = deps.vault.decrypt(input.storeId, 'id_token', revoked.account.account_session_id, {
        keyVersion: revoked.account.key_version,
        ciphertext: revoked.account.id_token_ciphertext,
        nonce: revoked.account.id_token_nonce,
        tag: revoked.account.id_token_tag,
      });
      const discovery = await discoverCustomerAccount(deps.config, deps.fetcher, nowOf(deps));
      endSessionUrl = buildEndSessionUrl(discovery, idToken, input.postLogoutRedirectUri);
    } catch {
      endSessionUrl = null;
    }
  }
  return { customerId: revoked.customerId, endSessionUrl };
}

/** Customer Account API client for an already-resolved access token. */
export async function customerAccountClient(deps: CustomerIdentityDeps): Promise<CustomerAccountApiClient> {
  return customerApiOf(deps);
}

/** Retention: purge expired/consumed auth flows (no secrets kept longer than needed). */
export async function purgeExpiredAuthFlows(pool: Pool, storeId: string): Promise<number> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query(
      `DELETE FROM customer_account_auth_flows WHERE store_id=$1 AND (expires_at < now() - interval '1 hour' OR status <> 'PENDING')`,
      [storeId],
    );
    return r.rowCount ?? 0;
  });
}
