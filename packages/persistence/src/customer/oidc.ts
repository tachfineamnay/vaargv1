import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey,
} from 'node:crypto';
import { z } from 'zod';
import { CUSTOMER_ACCOUNT_SCOPES, type CustomerAccountReadyConfig } from './config.js';

/**
 * Shopify Customer Account API OAuth 2.0 / OpenID Connect client (verified
 * against shopify.dev Customer Account API 2026-10 authentication docs):
 * discovery on the storefront domain, Authorization Code + PKCE (S256),
 * state + nonce, token exchange/refresh at the discovered token endpoint,
 * id_token signature/claims verification against the discovered JWKS, and
 * logout through the discovered end_session_endpoint.
 *
 * Every discovered endpoint must be HTTPS on an operator-allowlisted host and
 * redirects are refused. Nothing here touches the database.
 */

export type OidcFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class CustomerAuthError extends Error {
  constructor(
    readonly code:
      | 'DISCOVERY_FAILED'
      | 'UNTRUSTED_ENDPOINT'
      | 'ISSUER_MISMATCH'
      | 'TOKEN_EXCHANGE_FAILED'
      | 'TOKEN_REFRESH_FAILED'
      | 'INVALID_ID_TOKEN'
      | 'NONCE_MISMATCH'
      | 'STATE_INVALID'
      | 'STATE_REPLAYED'
      | 'FLOW_EXPIRED'
      | 'SESSION_MISMATCH'
      | 'LIMITED_SCOPE'
      | 'CUSTOMER_API_FAILED'
      | 'IDENTITY_CONFLICT'
      | 'ERASED_SUBJECT'
      | 'NOT_CONFIGURED',
    message: string = code,
  ) {
    super(message);
    this.name = 'CustomerAuthError';
  }
}

const MAX_RESPONSE_BYTES = 256 * 1024;
const USER_AGENT = 'VAARG-Storefront/1.0 (+customer-account)';

export async function boundedJsonFetch(
  fetcher: OidcFetcher,
  url: string,
  init: RequestInit,
  timeoutMs = 8_000,
): Promise<{ status: number; json: unknown }> {
  const response = await fetcher(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('RESPONSE_TOO_LARGE');
  let json: unknown = null;
  try {
    json = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

export function assertTrustedEndpoint(raw: string, trustedHosts: readonly string[]): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CustomerAuthError('UNTRUSTED_ENDPOINT');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port) {
    throw new CustomerAuthError('UNTRUSTED_ENDPOINT');
  }
  if (!trustedHosts.includes(url.hostname.toLowerCase())) {
    throw new CustomerAuthError('UNTRUSTED_ENDPOINT');
  }
  return url.toString();
}

const discoverySchema = z.object({
  issuer: z.string().url(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  end_session_endpoint: z.string().url(),
  jwks_uri: z.string().url(),
});
export interface OidcDiscovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string;
  jwksUri: string;
  graphqlApi: string | null;
  fetchedAt: number;
}

const customerAccountApiDiscoverySchema = z.object({ graphql_api: z.string().url() });

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const discoveryCache = new Map<string, OidcDiscovery>();
const jwksCache = new Map<string, { keys: JsonWebKey[]; fetchedAt: number }>();

/** Test seam: clears in-process discovery and JWKS caches. */
export function clearOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

export async function discoverCustomerAccount(
  config: CustomerAccountReadyConfig,
  fetcher: OidcFetcher = fetch,
  now: number = Date.now(),
): Promise<OidcDiscovery> {
  const cacheKey = `${config.storeId}:${config.discoveryOrigin}:${config.issuer}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < DISCOVERY_TTL_MS) return cached;
  let parsed: z.infer<typeof discoverySchema>;
  try {
    const res = await boundedJsonFetch(fetcher, `${config.discoveryOrigin}/.well-known/openid-configuration`, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    parsed = discoverySchema.parse(res.json);
  } catch (error) {
    if (error instanceof CustomerAuthError) throw error;
    throw new CustomerAuthError('DISCOVERY_FAILED');
  }
  if (parsed.issuer !== config.issuer) throw new CustomerAuthError('ISSUER_MISMATCH');
  const trusted = config.trustedEndpointHosts;
  let graphqlApi: string | null = null;
  try {
    const api = await boundedJsonFetch(fetcher, `${config.discoveryOrigin}/.well-known/customer-account-api`, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });
    if (api.status === 200) {
      graphqlApi = assertTrustedEndpoint(customerAccountApiDiscoverySchema.parse(api.json).graphql_api, trusted);
    }
  } catch (error) {
    if (error instanceof CustomerAuthError) throw error;
    graphqlApi = null;
  }
  const discovery: OidcDiscovery = {
    issuer: parsed.issuer,
    authorizationEndpoint: assertTrustedEndpoint(parsed.authorization_endpoint, trusted),
    tokenEndpoint: assertTrustedEndpoint(parsed.token_endpoint, trusted),
    endSessionEndpoint: assertTrustedEndpoint(parsed.end_session_endpoint, trusted),
    jwksUri: assertTrustedEndpoint(parsed.jwks_uri, trusted),
    graphqlApi,
    fetchedAt: now,
  };
  discoveryCache.set(cacheKey, discovery);
  return discovery;
}

export function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface PkceMaterial {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
}

/** 256-bit state/nonce/verifier; S256 challenge without padding (Shopify requirement). */
export function generatePkceMaterial(random: (n: number) => Buffer = randomBytes): PkceMaterial {
  const codeVerifier = base64Url(random(32));
  return {
    state: base64Url(random(32)),
    nonce: base64Url(random(32)),
    codeVerifier,
    codeChallenge: base64Url(createHash('sha256').update(codeVerifier).digest()),
  };
}

export function buildAuthorizationUrl(
  config: CustomerAccountReadyConfig,
  discovery: OidcDiscovery,
  material: Pick<PkceMaterial, 'state' | 'nonce' | 'codeChallenge'>,
  locale?: string,
): string {
  const url = new URL(discovery.authorizationEndpoint);
  url.searchParams.set('scope', CUSTOMER_ACCOUNT_SCOPES.join(' '));
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('state', material.state);
  url.searchParams.set('nonce', material.nonce);
  url.searchParams.set('code_challenge', material.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (locale && /^[a-z]{2}(-[A-Z]{2})?$/.test(locale)) url.searchParams.set('locale', locale);
  return url.toString();
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(16).max(8192),
  expires_in: z.number().int().positive().max(60 * 60 * 24 * 30),
  id_token: z.string().min(16).max(16384).optional(),
  refresh_token: z.string().min(16).max(8192).optional(),
  scope: z.string().max(1000).optional(),
});
export interface CustomerTokenSet {
  accessToken: string;
  expiresAt: Date;
  idToken: string | null;
  refreshToken: string | null;
  scope: string;
}

function tokenHeaders(config: CustomerAccountReadyConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    'user-agent': USER_AGENT,
    origin: config.storefrontOrigin,
  };
  if (config.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`;
  }
  return headers;
}

async function postToken(
  config: CustomerAccountReadyConfig,
  discovery: OidcDiscovery,
  form: URLSearchParams,
  failure: 'TOKEN_EXCHANGE_FAILED' | 'TOKEN_REFRESH_FAILED',
  fetcher: OidcFetcher,
  now: number,
): Promise<CustomerTokenSet> {
  let parsed: z.infer<typeof tokenResponseSchema>;
  try {
    const res = await boundedJsonFetch(fetcher, discovery.tokenEndpoint, {
      method: 'POST',
      headers: tokenHeaders(config),
      body: form.toString(),
    });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    parsed = tokenResponseSchema.parse(res.json);
  } catch {
    throw new CustomerAuthError(failure);
  }
  return {
    accessToken: parsed.access_token,
    expiresAt: new Date(now + parsed.expires_in * 1000),
    idToken: parsed.id_token ?? null,
    refreshToken: parsed.refresh_token ?? null,
    scope: parsed.scope ?? CUSTOMER_ACCOUNT_SCOPES.join(' '),
  };
}

export function exchangeAuthorizationCode(
  config: CustomerAccountReadyConfig,
  discovery: OidcDiscovery,
  code: string,
  codeVerifier: string,
  fetcher: OidcFetcher = fetch,
  now: number = Date.now(),
): Promise<CustomerTokenSet> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    code,
    code_verifier: codeVerifier,
  });
  return postToken(config, discovery, form, 'TOKEN_EXCHANGE_FAILED', fetcher, now);
}

export function refreshCustomerTokens(
  config: CustomerAccountReadyConfig,
  discovery: OidcDiscovery,
  refreshToken: string,
  fetcher: OidcFetcher = fetch,
  now: number = Date.now(),
): Promise<CustomerTokenSet> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: config.clientId,
    refresh_token: refreshToken,
  });
  return postToken(config, discovery, form, 'TOKEN_REFRESH_FAILED', fetcher, now);
}

const jwtHeaderSchema = z.object({ alg: z.enum(['RS256', 'ES256']), kid: z.string().min(1).max(200).optional(), typ: z.string().optional() });
const idTokenClaimsSchema = z.object({
  iss: z.string(),
  sub: z.string().min(1).max(200),
  aud: z.union([z.string(), z.array(z.string()).min(1)]),
  exp: z.number().int(),
  iat: z.number().int(),
  nonce: z.string().min(1).max(200),
  email: z.string().max(320).optional(),
});
export type VerifiedIdTokenClaims = z.infer<typeof idTokenClaimsSchema>;
const jwksSchema = z.object({ keys: z.array(z.record(z.string(), z.unknown())).min(1).max(20) });

function decodeSegment(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new CustomerAuthError('INVALID_ID_TOKEN');
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
}

async function loadJwks(jwksUri: string, fetcher: OidcFetcher, now: number, force: boolean): Promise<JsonWebKey[]> {
  const cached = jwksCache.get(jwksUri);
  if (!force && cached && now - cached.fetchedAt < DISCOVERY_TTL_MS) return cached.keys;
  const res = await boundedJsonFetch(fetcher, jwksUri, { method: 'GET', headers: { accept: 'application/json', 'user-agent': USER_AGENT } });
  if (res.status !== 200) throw new CustomerAuthError('INVALID_ID_TOKEN');
  const keys = jwksSchema.parse(res.json).keys as JsonWebKey[];
  jwksCache.set(jwksUri, { keys, fetchedAt: now });
  return keys;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Verify a Customer Account id_token: compact JWS (RS256/ES256) signature
 * against the discovered JWKS, then iss/aud/exp/iat/nonce. Never decodes
 * claims as trusted before the signature check succeeds.
 */
export async function verifyIdToken(
  idToken: string,
  expected: {
    issuer: string;
    clientId: string;
    /** Raw expected nonce, or the stored SHA-256 hex of it (preferred: no raw nonce at rest). */
    nonce?: string;
    nonceSha256?: string;
    jwksUri: string;
  },
  fetcher: OidcFetcher = fetch,
  now: number = Date.now(),
  skewSeconds = 120,
): Promise<VerifiedIdTokenClaims> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new CustomerAuthError('INVALID_ID_TOKEN');
  const [h, p, sig] = parts as [string, string, string];
  let header: z.infer<typeof jwtHeaderSchema>;
  try {
    header = jwtHeaderSchema.parse(decodeSegment(h));
  } catch {
    throw new CustomerAuthError('INVALID_ID_TOKEN');
  }
  const signature = Buffer.from(sig, 'base64url');
  const signed = Buffer.from(`${h}.${p}`, 'utf8');
  const tryKeys = (keys: JsonWebKey[]): boolean => {
    const wantedKty = header.alg === 'RS256' ? 'RSA' : 'EC';
    const candidates = keys.filter((k) => k.kty === wantedKty && (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
    for (const jwk of candidates) {
      try {
        const key = createPublicKey({ key: jwk, format: 'jwk' });
        const ok = header.alg === 'RS256'
          ? verifySignature('sha256', signed, key, signature)
          : verifySignature('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature);
        if (ok) return true;
      } catch {
        continue;
      }
    }
    return false;
  };
  let verified = false;
  try {
    verified = tryKeys(await loadJwks(expected.jwksUri, fetcher, now, false));
    if (!verified) verified = tryKeys(await loadJwks(expected.jwksUri, fetcher, now, true));
  } catch {
    throw new CustomerAuthError('INVALID_ID_TOKEN');
  }
  if (!verified) throw new CustomerAuthError('INVALID_ID_TOKEN');
  let claims: VerifiedIdTokenClaims;
  try {
    claims = idTokenClaimsSchema.parse(decodeSegment(p));
  } catch {
    throw new CustomerAuthError('INVALID_ID_TOKEN');
  }
  const nowSec = Math.floor(now / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== expected.issuer) throw new CustomerAuthError('ISSUER_MISMATCH');
  if (!audiences.includes(expected.clientId)) throw new CustomerAuthError('INVALID_ID_TOKEN');
  if (claims.exp <= nowSec - skewSeconds || claims.iat > nowSec + skewSeconds) {
    throw new CustomerAuthError('INVALID_ID_TOKEN');
  }
  if (expected.nonce !== undefined) {
    if (!constantTimeEqual(claims.nonce, expected.nonce)) throw new CustomerAuthError('NONCE_MISMATCH');
  } else if (expected.nonceSha256 !== undefined) {
    const actual = createHash('sha256').update(claims.nonce, 'utf8').digest('hex');
    if (!constantTimeEqual(actual, expected.nonceSha256)) throw new CustomerAuthError('NONCE_MISMATCH');
  } else {
    throw new CustomerAuthError('NONCE_MISMATCH');
  }
  return claims;
}

export function buildEndSessionUrl(
  discovery: OidcDiscovery,
  idTokenHint: string,
  postLogoutRedirectUri: string,
): string {
  const url = new URL(discovery.endSessionEndpoint);
  url.searchParams.set('id_token_hint', idTokenHint);
  url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
  return url.toString();
}
