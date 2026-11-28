import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * Synthetic Shopify HTTP transport for FL09 tests. It is injected as the
 * `fetcher` of the real OIDC / Customer Account / Admin clients, so tests run
 * the production request/response code paths end-to-end, while every byte of
 * data is synthetic. It enforces the provider rules the clients rely on:
 * PKCE S256, single-use authorization codes, redirect_uri binding, client
 * auth, nonce echo in a signed id_token, and per-token customer isolation.
 *
 * Simulated provider evidence: never labelled PASS_REAL.
 */

export interface SyntheticCustomer {
  gid: string;
  sub: string;
  displayName: string;
  email: string;
  addresses: { id: string; formatted: string[] }[];
}

export interface SyntheticMoney { amount: string; currencyCode: string }

export interface SyntheticOrder {
  id: string;
  name: string;
  customerGid: string | null;
  currency: string;
  total: string;
  refunded: string;
  processedAt: string;
  updatedAt: string;
  cancelledAt?: string | null;
  financialStatus?: string;
  fulfillmentStatus?: string;
  refunds?: { id: string; amount: string; createdAt: string }[];
  lines?: { id: string; title: string; quantity: number; unit: string; total: string }[];
  fulfillments?: { status: string; company: string | null; number: string | null; url: string | null; eta: string | null; updatedAt: string | null }[];
  test?: boolean;
}

export interface SyntheticShopifyOptions {
  shopId?: string;
  storefrontHost?: string;
  clientId?: string;
  clientSecret?: string | null;
  adminToken?: string;
  adminScopes?: string[];
  /** Discovery returns this issuer instead of the real one (mismatch tests). */
  issuerOverride?: string;
  /** Discovery advertises a token endpoint on an untrusted host. */
  untrustedTokenEndpoint?: boolean;
  /** Customer Account API answers 403 (missing customer_read_orders). */
  customerApiForbidden?: boolean;
  /** Admin API answers with HTTP status (e.g. 429/503) for the next N calls. */
  adminFailures?: { status: number; remaining: number };
  accessTokenTtlSeconds?: number;
  issueRefreshTokens?: boolean;
}

interface CodeGrant {
  customer: SyntheticCustomer;
  challenge: string;
  nonce: string;
  redirectUri: string;
  used: boolean;
  /** Test hook: sign the id_token with a different nonce. */
  nonceOverride?: string;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class SyntheticShopify {
  readonly shopId: string;
  readonly storefrontHost: string;
  readonly clientId: string;
  readonly clientSecret: string | null;
  readonly adminToken: string;
  readonly shopDomain: string;
  adminScopes: string[];
  options: SyntheticShopifyOptions;
  readonly customers = new Map<string, SyntheticCustomer>();
  readonly orders = new Map<string, SyntheticOrder>();
  readonly requests: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  private readonly codes = new Map<string, CodeGrant>();
  private readonly accessTokens = new Map<string, { customer: SyntheticCustomer; expiresAt: number }>();
  private readonly refreshTokens = new Map<string, SyntheticCustomer>();
  private readonly privateKey: KeyObject;
  private readonly jwk: Record<string, unknown>;
  /** Test hook: swap the signing key (forged id_token). */
  forgeKey: KeyObject | null = null;
  now: () => number = () => Date.now();

  constructor(options: SyntheticShopifyOptions = {}) {
    this.options = options;
    this.shopId = options.shopId ?? '90000001';
    this.storefrontHost = options.storefrontHost ?? 'shop.synthetic.test';
    this.clientId = options.clientId ?? 'synthetic_client_0001';
    this.clientSecret = options.clientSecret === undefined ? 'synthetic-client-secret-0001' : options.clientSecret;
    this.adminToken = options.adminToken ?? 'shpat_synthetic_admin_token_0001';
    this.shopDomain = `synthetic-${this.shopId}.myshopify.com`;
    this.adminScopes = options.adminScopes ?? ['read_orders', 'read_customers', 'read_returns'];
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = privateKey;
    this.jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'synthetic-key-1', use: 'sig', alg: 'RS256' };
  }

  get issuer(): string {
    return `https://shopify.com/authentication/${this.shopId}`;
  }

  addCustomer(index: number): SyntheticCustomer {
    const c: SyntheticCustomer = {
      gid: `gid://shopify/Customer/${7000 + index}`,
      sub: `synthetic-sub-${index}`,
      displayName: `Synthetic Customer ${index}`,
      email: `synthetic.customer.${index}@example.invalid`,
      addresses: [{ id: `gid://shopify/CustomerAddress/${8000 + index}`, formatted: [`${index} Synthetic Street`, 'Synthetic City'] }],
    };
    this.customers.set(c.gid, c);
    return c;
  }

  putOrder(order: SyntheticOrder): void {
    this.orders.set(order.id, order);
  }

  /** Simulate the browser leg: the customer authenticates at Shopify and is redirected back. */
  authorize(authorizationUrl: string, customer: SyntheticCustomer, hooks: { nonceOverride?: string } = {}): { code: string; state: string } {
    const url = new URL(authorizationUrl);
    if (url.searchParams.get('client_id') !== this.clientId) throw new Error('synthetic: wrong client_id');
    if (url.searchParams.get('code_challenge_method') !== 'S256') throw new Error('synthetic: PKCE S256 required');
    const scope = url.searchParams.get('scope') ?? '';
    if (!scope.split(' ').includes('openid') || !scope.includes('customer-account-api:full')) throw new Error('synthetic: scope');
    const code = b64url(randomBytes(24));
    this.codes.set(code, {
      customer,
      challenge: url.searchParams.get('code_challenge') ?? '',
      nonce: url.searchParams.get('nonce') ?? '',
      redirectUri: url.searchParams.get('redirect_uri') ?? '',
      used: false,
      ...(hooks.nonceOverride ? { nonceOverride: hooks.nonceOverride } : {}),
    });
    return { code, state: url.searchParams.get('state') ?? '' };
  }

  expireAccessTokens(): void {
    for (const value of this.accessTokens.values()) value.expiresAt = 0;
  }

  private signIdToken(customer: SyntheticCustomer, nonce: string): string {
    const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'synthetic-key-1', typ: 'JWT' }));
    const nowSec = Math.floor(this.now() / 1000);
    const payload = b64url(JSON.stringify({ iss: this.issuer, sub: customer.sub, aud: this.clientId, exp: nowSec + 3600, iat: nowSec, nonce, email: customer.email }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${b64url(signer.sign(this.forgeKey ?? this.privateKey))}`;
  }

  private issueTokens(customer: SyntheticCustomer, nonce: string | null): Record<string, unknown> {
    const access = `shcat_${b64url(randomBytes(24))}`;
    const ttl = this.options.accessTokenTtlSeconds ?? 3600;
    this.accessTokens.set(access, { customer, expiresAt: this.now() + ttl * 1000 });
    const out: Record<string, unknown> = { access_token: access, expires_in: ttl, scope: 'openid email customer-account-api:full' };
    if (nonce !== null) out.id_token = this.signIdToken(customer, nonce);
    if (this.options.issueRefreshTokens !== false) {
      const refresh = `shcrt_${b64url(randomBytes(24))}`;
      this.refreshTokens.set(refresh, customer);
      out.refresh_token = refresh;
    }
    return out;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = typeof init?.body === 'string' ? init.body : '';
    this.requests.push({ url: url.toString(), method: init?.method ?? 'GET', headers, body });
    if (init?.redirect !== 'error') return json(500, { error: 'redirects must be disabled' });
    if (url.protocol !== 'https:') return json(400, { error: 'https required' });

    if (url.hostname === this.storefrontHost && url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: this.options.issuerOverride ?? this.issuer,
        authorization_endpoint: `https://shopify.com/authentication/${this.shopId}/oauth/authorize`,
        token_endpoint: this.options.untrustedTokenEndpoint ? 'https://evil.example.invalid/token' : `https://shopify.com/authentication/${this.shopId}/oauth/token`,
        end_session_endpoint: `https://shopify.com/authentication/${this.shopId}/logout`,
        jwks_uri: `https://shopify.com/authentication/${this.shopId}/.well-known/jwks.json`,
      });
    }
    if (url.hostname === this.storefrontHost && url.pathname === '/.well-known/customer-account-api') {
      return json(200, { graphql_api: `https://shopify.com/${this.shopId}/account/customer/api/2026-10/graphql`, mcp_api: `https://shopify.com/${this.shopId}/account/customer/api/mcp` });
    }
    if (url.hostname === 'shopify.com' && url.pathname === `/authentication/${this.shopId}/.well-known/jwks.json`) {
      return json(200, { keys: [this.jwk] });
    }
    if (url.hostname === 'shopify.com' && url.pathname === `/authentication/${this.shopId}/oauth/token`) {
      if (!headers['origin']) return json(401, { error: 'invalid_token' });
      if (!headers['user-agent']) return json(403, { error: 'forbidden' });
      if (this.clientSecret) {
        const expected = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`;
        if (headers['authorization'] !== expected) return json(401, { error: 'invalid_client' });
      }
      const form = new URLSearchParams(body);
      if (form.get('client_id') !== this.clientId) return json(400, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const grant = this.codes.get(form.get('code') ?? '');
        if (!grant || grant.used) return json(400, { error: 'invalid_grant' });
        grant.used = true;
        const challenge = b64url(createHash('sha256').update(form.get('code_verifier') ?? '').digest());
        if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE' });
        if (form.get('redirect_uri') !== grant.redirectUri) return json(400, { error: 'invalid_grant' });
        return json(200, this.issueTokens(grant.customer, grant.nonceOverride ?? grant.nonce));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const customer = this.refreshTokens.get(form.get('refresh_token') ?? '');
        if (!customer) return json(400, { error: 'invalid_grant' });
        this.refreshTokens.delete(form.get('refresh_token') ?? '');
        return json(200, this.issueTokens(customer, null));
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (url.hostname === 'shopify.com' && url.pathname === `/${this.shopId}/account/customer/api/2026-10/graphql`) {
      return this.customerApi(headers, body);
    }
    if (url.hostname === this.shopDomain && url.pathname === '/admin/api/2026-10/graphql.json') {
      return this.adminApi(headers, body);
    }
    return json(404, { error: 'synthetic: unknown endpoint' });
  };

  private customerApi(headers: Record<string, string>, body: string): Response {
    const auth = headers['authorization'] ?? '';
    if (auth.startsWith('Bearer ')) return json(401, { errors: [{ message: 'raw token expected' }] });
    const token = this.accessTokens.get(auth);
    if (!token || token.expiresAt <= this.now()) return json(401, { errors: [{ message: 'Unauthorized' }] });
    if (this.options.customerApiForbidden) return json(403, { errors: [{ message: 'Forbidden' }] });
    const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
    const c = token.customer;
    const money = (amount: string, currencyCode: string): SyntheticMoney => ({ amount, currencyCode });
    const own = [...this.orders.values()].filter((o) => o.customerGid === c.gid).sort((a, b) => b.processedAt.localeCompare(a.processedAt));
    const summary = (o: SyntheticOrder) => ({
      id: o.id, name: o.name, processedAt: o.processedAt, financialStatus: o.financialStatus ?? 'PAID',
      fulfillmentStatus: o.fulfillmentStatus ?? 'UNFULFILLED', cancelledAt: o.cancelledAt ?? null,
      totalPrice: money(o.total, o.currency), totalRefunded: money(o.refunded, o.currency),
    });
    if (query.includes('query VaargCustomerOrders')) {
      const first = Number(variables.first ?? 10);
      return json(200, { data: { customer: { orders: { nodes: own.slice(0, first).map(summary), pageInfo: { hasNextPage: own.length > first, endCursor: own.length > first ? 'cursor-1' : null } } } } });
    }
    if (query.includes('query VaargCustomerOrder(')) {
      const o = own.find((x) => x.id === variables.id);
      // Foreign order ids are invisible to this customer (provider-enforced isolation).
      if (!o) return json(200, { data: { order: null } });
      return json(200, {
        data: {
          order: {
            ...summary(o),
            statusPageUrl: `https://${this.storefrontHost}/orders/status/${o.id.split('/').pop()}`,
            lineItems: { nodes: (o.lines ?? []).map((l) => ({ title: l.title, variantTitle: null, quantity: l.quantity, totalPrice: money(l.total, o.currency) })) },
            fulfillments: { nodes: (o.fulfillments ?? []).map((f) => ({ status: f.status, updatedAt: f.updatedAt, estimatedDeliveryAt: f.eta, trackingInformation: [{ company: f.company, number: f.number, url: f.url }] })) },
            refunds: (o.refunds ?? []).map((r) => ({ createdAt: r.createdAt, totalRefunded: money(r.amount, o.currency) })),
          },
        },
      });
    }
    if (query.includes('query VaargCustomer')) {
      return json(200, {
        data: {
          customer: {
            id: c.gid, displayName: c.displayName, emailAddress: { emailAddress: c.email },
            defaultAddress: c.addresses[0] ? { id: c.addresses[0].id } : null,
            addresses: { nodes: c.addresses },
          },
        },
      });
    }
    return json(200, { errors: [{ message: 'unknown query' }] });
  }

  private adminNode(o: SyntheticOrder) {
    const m = (amount: string) => ({ shopMoney: { amount, currencyCode: o.currency } });
    return {
      id: o.id, name: o.name, createdAt: o.processedAt, processedAt: o.processedAt, updatedAt: o.updatedAt,
      cancelledAt: o.cancelledAt ?? null, cancelReason: o.cancelledAt ? 'CUSTOMER' : null, currencyCode: o.currency, test: o.test ?? false,
      displayFinancialStatus: o.financialStatus ?? 'PAID', displayFulfillmentStatus: o.fulfillmentStatus ?? 'UNFULFILLED', returnStatus: 'NO_RETURN',
      customer: o.customerGid ? { id: o.customerGid } : null,
      totalPriceSet: m(o.total), subtotalPriceSet: m(o.total), totalRefundedSet: m(o.refunded),
      lineItems: { nodes: (o.lines ?? []).map((l) => ({ id: l.id, title: l.title, variantTitle: null, sku: null, quantity: l.quantity, refundableQuantity: l.quantity, product: null, variant: null, originalUnitPriceSet: m(l.unit), discountedTotalSet: m(l.total) })) },
      refunds: (o.refunds ?? []).map((r) => ({ id: r.id, createdAt: r.createdAt, totalRefundedSet: m(r.amount) })),
      returns: { nodes: [] },
      transactions: [],
      fulfillments: (o.fulfillments ?? []).map((f) => ({ status: f.status, displayStatus: f.status, updatedAt: f.updatedAt, estimatedDeliveryAt: f.eta, trackingInfo: [{ company: f.company, number: f.number, url: f.url }] })),
    };
  }

  private adminApi(headers: Record<string, string>, body: string): Response {
    if (headers['x-shopify-access-token'] !== this.adminToken) return json(401, { errors: [{ message: 'Invalid API key or access token' }] });
    const failure = this.options.adminFailures;
    if (failure && failure.remaining > 0) {
      failure.remaining -= 1;
      return json(failure.status, { errors: [{ message: 'synthetic failure' }] });
    }
    const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
    if (/mutation/i.test(query)) return json(400, { errors: [{ message: 'synthetic: mutations are not allowed in FL09' }] });
    if (query.includes('currentAppInstallation')) {
      return json(200, { data: { currentAppInstallation: { accessScopes: this.adminScopes.map((handle) => ({ handle })) } } });
    }
    if (!this.adminScopes.includes('read_orders') && query.includes('order')) {
      return json(200, { errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }] });
    }
    if (query.includes('query VaargOrder(')) {
      const o = this.orders.get(String(variables.id));
      return json(200, { data: { order: o ? this.adminNode(o) : null } });
    }
    if (query.includes('query VaargOrders')) {
      const since = /updated_at:>='([^']+)'/.exec(String(variables.query))?.[1] ?? '1970-01-01T00:00:00Z';
      const all = [...this.orders.values()].filter((o) => o.updatedAt >= since && (this.adminScopes.includes('read_all_orders') || Date.parse(o.processedAt) >= this.now() - 60 * 86_400_000)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      const start = variables.after ? Number(String(variables.after).replace('page-', '')) : 0;
      const first = Number(variables.first ?? 25);
      const slice = all.slice(start, start + first);
      const more = start + first < all.length;
      return json(200, { data: { orders: { nodes: slice.map((o) => this.adminNode(o)), pageInfo: { hasNextPage: more, endCursor: more ? `page-${start + first}` : null } } } });
    }
    if (query.includes('query VaargCustomer(')) {
      const c = this.customers.get(String(variables.id));
      return json(200, { data: { customer: c ? { id: c.gid, state: 'ENABLED', locale: 'fr', updatedAt: new Date(this.now()).toISOString() } : null } });
    }
    return json(200, { errors: [{ message: 'unknown query' }] });
  }
}
