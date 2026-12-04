import type { Pool } from 'pg';
import { resolveStorefrontByDomain } from '../services/store-lifecycle.js';
import { resolveStorefront, type StorefrontBinding } from './store-config.js';
import { resolveStoreCommerceBinding, resolveStoreRuntimeContext } from './integration-config.js';

/**
 * Resolve the commerce binding of a store or of a storefront host.
 *
 * Operator bindings (STOREFRONT_BINDINGS_JSON) come first so existing stores
 * keep their exact configuration. A merchant-managed store resolves through
 * its own verified domain, default market and commerce integration, so the
 * API and the workers behave identically for both kinds of store.
 */
export async function resolveStoreBinding(
  pool: Pool,
  storeId: string,
  staticBindings: readonly StorefrontBinding[],
): Promise<StorefrontBinding | null> {
  const staticBinding = staticBindings.find((binding) => binding.storeId === storeId);
  if (staticBinding) return staticBinding;
  const runtime = await resolveStoreRuntimeContext(pool, storeId);
  if (!runtime) return null;
  return resolveStoreCommerceBinding(pool, runtime);
}

export async function resolveStorefrontBindingForHost(
  pool: Pool,
  host: string,
  staticBindings: readonly StorefrontBinding[],
): Promise<StorefrontBinding | null> {
  const staticBinding = resolveStorefront(staticBindings, host);
  if (staticBinding) return staticBinding;
  const resolved = await resolveStorefrontByDomain(pool, host);
  if (!resolved) return null;
  return resolveStoreCommerceBinding(pool, {
    storeId: resolved.storeId,
    host: host.trim().toLowerCase(),
    country: resolved.country,
    language: resolved.language,
    currency: resolved.currency,
  });
}
