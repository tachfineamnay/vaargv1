import { BadRequestException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AppError, type MerchantIdentity, type TenantContext } from '@vaarg/shared';
import { MerchantAccessError, type MerchantPrincipal } from '@vaarg/persistence';
import { assertSafeCookieMutation } from '../common/csrf.js';
import { merchantCredential } from '../common/request-context.js';

/**
 * FL10 HTTP helpers for the merchant workspace. The principal is built only
 * from the PostgreSQL-verified merchant session attached by MerchantAuthGuard
 * for the Host-resolved tenant (never from the request body/query).
 */
export function principalOf(request: FastifyRequest): { principal: MerchantPrincipal; tenant: TenantContext; identity: MerchantIdentity } {
  const merchant = request.vaarg?.merchant;
  const tenant = request.vaarg?.tenant;
  if (!merchant || !tenant) throw AppError.unauthorized();
  if (merchant.storeId !== tenant.storeId) throw AppError.forbidden('Cross-store access denied');
  return { principal: { storeId: tenant.storeId, merchantUserId: merchant.merchantUserId, role: merchant.role }, tenant, identity: merchant };
}

/** Cookie-authenticated mutations require same-origin (CSRF); bearer clients are exempt. */
export function assertMerchantMutation(request: FastifyRequest): void {
  const credential = merchantCredential(request);
  const tenant = request.vaarg?.tenant;
  if (credential?.via === 'cookie' && tenant) assertSafeCookieMutation(request, tenant.host);
}

/** Stable, non-leaking mapping of persistence/validation errors to HTTP. */
export function toHttpError(error: unknown): unknown {
  if (error instanceof MerchantAccessError) {
    switch (error.code) {
      case 'FORBIDDEN':
      case 'CROSS_STORE':
        return AppError.forbidden('Insufficient permissions');
      case 'NOT_FOUND':
        return AppError.notFound(error.message === 'NOT_FOUND' ? 'Resource not found' : error.message);
      case 'CONFLICT':
        return AppError.conflict(error.message === 'CONFLICT' ? 'VERSION_CONFLICT' : error.message);
      case 'INVALID_TRANSITION':
      case 'POLICY_REQUIRED':
        return AppError.conflict(error.code);
      case 'INVALID':
        return AppError.badRequest(error.message === 'INVALID' ? 'Invalid request' : error.message);
    }
  }
  if (error && typeof error === 'object' && (error as { name?: string }).name === 'ZodError') {
    const issue = (error as { issues?: { message?: string; path?: unknown[] }[] }).issues?.[0];
    return new BadRequestException(issue?.message ? `Invalid request: ${issue.message}`.slice(0, 200) : 'Invalid request');
  }
  if (error instanceof Error && /^SEGMENT_(TOO_DEEP|TOO_MANY_CONDITIONS)$/.test(error.message)) return AppError.badRequest(error.message);
  return error;
}

export async function handle<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw toHttpError(error);
  }
}

export function uuidParam(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw AppError.notFound('Resource not found');
  return value.toLowerCase();
}
