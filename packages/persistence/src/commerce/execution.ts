import type { Pool } from 'pg';
import { z } from 'zod';
import { importCatalogPage, readCatalogSnapshot, startCatalogSweep } from './import.js';
import type { RateLimitClient } from './rate-limit.js';
import { parseStorefrontBindings, type StorefrontBinding } from './store-config.js';
import { resolveCommerceGateway } from './gateway.js';
import { loadCommerceCredentialVault } from './integration-config.js';

/** Trusted callers resolve a configured binding and authorize the operation first. */
export async function executeCatalogStep(pool: Pool, rateClient: RateLimitClient, rawBinding: StorefrontBinding, env: NodeJS.ProcessEnv, rawAction: 'start' | 'step' | 'status', signal?: AbortSignal, jobId?: string, expectedGeneration?: string) {
  const binding = parseStorefrontBindings([rawBinding])[0]!;
  // Server-owned credentials are checked before any database or provider
  // access: a storefront without credentials can never run a catalog step.
  if (
    !loadCommerceCredentialVault(env) &&
    binding.shopifyDomain &&
    (!binding.tokenEnv || !env[binding.tokenEnv])
  ) {
    throw new Error('NOT_CONFIGURED');
  }
  const action = z.enum(['start', 'step', 'status']).parse(rawAction);
  const gateway = await resolveCommerceGateway(pool, rateClient, binding, env);
  if (!gateway?.catalog) throw new Error('NOT_CONFIGURED');
  if (signal?.aborted) throw new Error('CANCELLED');
  const input = { storeId: binding.storeId, country: binding.country, language: binding.language };
  if (action === 'status') {
    const state = await readCatalogSnapshot(pool, input, 3600000);
    return { status: state.freshness, completedAt: state.completedAt };
  }
  if (action === 'start') {
    const generation = await startCatalogSweep(pool, input, jobId, gateway.provider);
    return { generation, status: 'STARTED_OR_RESUMED' as const, completedAt: null };
  }
  const state = await importCatalogPage(pool, gateway.catalog, input, signal, jobId, expectedGeneration, gateway.provider);
  return { status: state.phase, completedAt: state.completed_at };
}
